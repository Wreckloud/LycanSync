#include "capture_access.h"
#include "capture_access_protocol.h"
#include "capture_access_windows.h"
#include "game_capture.h"
#include <graphics/graphics.h>
#include <obs-module.h>
#include <objbase.h>
#include <chrono>
#include <atomic>
#include <thread>
#include <mutex>

namespace {
using namespace capture_access;
struct Mapping {
  Handle handle;
  SharedFrame *frame = nullptr;
  explicit Mapping(HANDLE value) : handle(value) {
    if (handle) frame = static_cast<SharedFrame *>(MapViewOfFile(handle.value, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, sizeof(SharedFrame)));
  }
  ~Mapping() { if (frame) UnmapViewOfFile(frame); }
};

bool trusted_server(HANDLE pipe) {
  ULONG pid = 0;
  if (!GetNamedPipeServerProcessId(pipe, &pid) || !same_user_session(pid)) return false;
  Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
  HANDLE raw_token = nullptr;
  if (!process || !OpenProcessToken(process.value, TOKEN_QUERY, &raw_token)) return false;
  Handle token(raw_token); TOKEN_ELEVATION elevation{}; DWORD bytes = 0;
  wchar_t path[32768]{}; DWORD length = std::size(path);
  return GetTokenInformation(token.value, TokenElevation, &elevation, sizeof(elevation), &bytes)
      && elevation.TokenIsElevated && QueryFullProcessImageNameW(process.value, 0, path, &length)
      && std::filesystem::path(path).filename() == L"lycansync-elevated-capture.exe";
}

struct ElevatedSource {
  WindowVideoTarget target;
  Handle pipe;
  std::unique_ptr<Mapping> mapping;
  gs_texture_t *shared = nullptr;
  gs_texture_t *local = nullptr;
  LONG generation = 0;
  std::atomic<uint32_t> width = 0, height = 0;
  bool failed = false;
  explicit ElevatedSource(HANDLE connection) : pipe(connection) {}
  ~ElevatedSource() {
    // 关闭连接即撤销本次采集；高权限宿主检测断开后释放钩子和纹理。
    if (pipe) { CloseHandle(pipe.value); pipe.value = nullptr; }
    obs_enter_graphics(); gs_texture_destroy(shared); gs_texture_destroy(local); obs_leave_graphics();
  }
  void tick() {
    if (failed || !mapping || !window_video_target_valid(target)) return;
    DWORD available = 0;
    if (!PeekNamedPipe(pipe.value, nullptr, 0, nullptr, &available, nullptr)) { failed = true; return; }
    auto &frame = *mapping->frame;
    obs_video_info video{};
    if (obs_get_video_info(&video) && (video.fps_num == 30 || video.fps_num == 60 || video.fps_num == 120))
      InterlockedExchange(&frame.requested_fps, LONG(video.fps_num));
    const auto state = FrameState(InterlockedCompareExchange(&frame.state, 0, 0));
    if (state == FrameState::failed || state == FrameState::target_closed) { failed = true; return; }
    if (state != FrameState::ready) return;
    const auto next_generation = InterlockedCompareExchange(&frame.generation, 0, 0);
    obs_enter_graphics();
    if (next_generation != generation) {
      const auto handle = frame.texture;
      if (frame.width && frame.height && uint64_t(frame.width) * frame.height <= 16'777'216) {
        auto *opened = gs_texture_open_shared(handle);
        if (opened) {
          gs_texture_destroy(shared); gs_texture_destroy(local);
          shared = opened; local = gs_texture_create(frame.width, frame.height, GS_BGRA, 1, nullptr, 0);
          generation = next_generation;
          if (!local) failed = true;
        }
      } else failed = true;
    }
    if (shared && local && gs_texture_acquire_sync(shared, 1, 0) == 0) {
      gs_copy_texture(local, shared);
      width.store(gs_texture_get_width(local)); height.store(gs_texture_get_height(local));
      if (gs_texture_release_sync(shared, 0) != 0) failed = true;
    }
    obs_leave_graphics();
  }
};

struct BrokerRender {
  obs_source_t *source;
  WindowVideoTarget target;
  SharedFrame &frame;
  gs_texture_t *texture = nullptr;
  std::mutex mutex;
  bool failed = false;
  static void render(void *opaque) { static_cast<BrokerRender *>(opaque)->render(); }
  void render() {
    const std::lock_guard lock(mutex);
    if (failed || window_video_suspended(target)) return;
    if (game_video_failure(source, target)) { failed = true; return; }
    const auto width = obs_source_get_width(source), height = obs_source_get_height(source);
    if (!width || !height) return;
    if (uint64_t(width) * height > 16'777'216) { failed = true; return; }
    if (texture && gs_texture_acquire_sync(texture, 0, 0) != 0) return;
    if (!texture || gs_texture_get_width(texture) != width || gs_texture_get_height(texture) != height) {
      gs_texture_destroy(texture);
      texture = gs_texture_create(width, height, GS_BGRA, 1, nullptr, GS_RENDER_TARGET | GS_SHARED_KM_TEX);
      if (!texture || !gs_texture_get_shared_handle(texture) || gs_texture_get_shared_handle(texture) == GS_INVALID_HANDLE) {
        failed = true; return;
      }
      if (gs_texture_acquire_sync(texture, 0, 0) != 0) { failed = true; return; }
      frame.texture = gs_texture_get_shared_handle(texture); frame.width = width; frame.height = height;
      InterlockedIncrement(&frame.generation);
    }
    auto *previous = gs_get_render_target();
    gs_viewport_push(); gs_projection_push(); gs_matrix_push();
    gs_set_render_target(texture, nullptr); gs_set_viewport(0, 0, width, height);
    gs_ortho(0, float(width), 0, float(height), -100, 100); gs_matrix_identity();
    struct vec4 clear{}; gs_clear(GS_CLEAR_COLOR, &clear, 0, 0);
    obs_source_video_render(source);
    gs_set_render_target(previous, nullptr); gs_matrix_pop(); gs_projection_pop(); gs_viewport_pop();
    if (gs_texture_release_sync(texture, 1) != 0) failed = true;
    InterlockedExchange(&frame.state, LONG(failed ? FrameState::failed : FrameState::ready));
  }
};

bool timed_pipe_io(HANDLE pipe, void *buffer, DWORD bytes, DWORD timeout, bool connect = false) {
  Handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  OVERLAPPED operation{}; operation.hEvent = event.value; DWORD transferred = 0;
  const bool completed = connect ? !!ConnectNamedPipe(pipe, &operation) : !!ReadFile(pipe, buffer, bytes, &transferred, &operation);
  if (!completed && connect && GetLastError() == ERROR_PIPE_CONNECTED) return true;
  if (!completed && GetLastError() != ERROR_IO_PENDING) return false;
  if (!completed && WaitForSingleObject(event.value, timeout) != WAIT_OBJECT_0) {
    CancelIoEx(pipe, &operation); GetOverlappedResult(pipe, &operation, &transferred, TRUE); return false;
  }
  if (!GetOverlappedResult(pipe, &operation, &transferred, TRUE)) return false;
  return connect || transferred == bytes;
}

void serve_capture(HANDLE pipe, DWORD client_pid, const Request &request) {
  if (!valid_request(request) || !same_user_session(request.process_id)) return;
  if (!valid_mapping_name(request.mapping, client_pid)) return;
  Mapping mapping(OpenFileMappingW(FILE_MAP_READ | FILE_MAP_WRITE, FALSE, request.mapping));
  if (!mapping.frame) return;
  auto &frame = *mapping.frame;
  WindowVideoTarget target{reinterpret_cast<HWND>(uintptr_t(request.window)), request.lifetime, request.process_id, request.creation};
  if (!bind_window_video_target(target)) { InterlockedExchange(&frame.state, LONG(FrameState::target_closed)); return; }
  if (!obs_startup("en-US", nullptr, nullptr)) { InterlockedExchange(&frame.state, LONG(FrameState::failed)); return; }
  obs_video_info video{}; video.graphics_module = "libobs-d3d11"; video.fps_num = request.fps; video.fps_den = 1;
  video.base_width = video.output_width = 320; video.base_height = video.output_height = 180;
  video.output_format = VIDEO_FORMAT_BGRA; video.colorspace = VIDEO_CS_SRGB; video.range = VIDEO_RANGE_PARTIAL;
  video.scale_type = OBS_SCALE_BICUBIC; video.adapter = request.adapter;
  const auto root = std::filesystem::path(image_path()).parent_path().parent_path().parent_path();
  obs_module_t *module = nullptr; obs_source_t *source = nullptr;
  if (obs_reset_video(&video) == OBS_VIDEO_SUCCESS) {
    const auto plugin = (root / L"obs-plugins/64bit/win-capture.dll").generic_u8string();
    const auto data = (root / L"data/obs-plugins/win-capture").generic_u8string();
    if (obs_open_module(&module, reinterpret_cast<const char *>(plugin.c_str()), reinterpret_cast<const char *>(data.c_str())) == MODULE_SUCCESS && obs_init_module(module)) {
      obs_post_load_modules(); const char *error = nullptr;
      source = create_game_video_source(target, request.hide_cursor != 0, error);
    }
  }
  if (source) {
    BrokerRender render{source, target, frame};
    obs_source_inc_active(source); obs_source_inc_showing(source);
    obs_add_main_rendered_callback(BrokerRender::render, &render);
    DWORD available = 0;
    while (PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr) && !available && window_video_target_valid(target)) {
      { const std::lock_guard lock(render.mutex); if (render.failed) break; }
      const auto next_fps = InterlockedCompareExchange(&frame.requested_fps, 0, 0);
      if ((next_fps == 30 || next_fps == 60 || next_fps == 120) && uint32_t(next_fps) != video.fps_num) {
        obs_remove_main_rendered_callback(BrokerRender::render, &render);
        video.fps_num = next_fps;
        if (obs_reset_video(&video) != OBS_VIDEO_SUCCESS) break;
        obs_add_main_rendered_callback(BrokerRender::render, &render);
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(25));
    }
    obs_remove_main_rendered_callback(BrokerRender::render, &render);
    { const std::lock_guard lock(render.mutex); obs_enter_graphics(); gs_texture_destroy(render.texture); obs_leave_graphics(); }
    obs_source_dec_showing(source); obs_source_dec_active(source); obs_source_release(source);
  }
  InterlockedExchange(&frame.state, LONG(window_video_target_valid(target) ? FrameState::failed : FrameState::target_closed));
  obs_shutdown();
}
}  // namespace

int run_elevated_capture_broker() {
  using namespace capture_access;
  auto security = user_security();
  Handle pipe(CreateNamedPipeW(pipe_name().c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 4096, 4096,
      pipe_timeout_ms, &security.attributes));
  if (!pipe) return 1;
  while (timed_pipe_io(pipe.value, nullptr, 0, idle_timeout_ms, true)) {
    ULONG client_pid = 0; Request request{};
    if (GetNamedPipeClientProcessId(pipe.value, &client_pid) && same_user_session(client_pid)
        && timed_pipe_io(pipe.value, &request, sizeof(request), pipe_timeout_ms)) serve_capture(pipe.value, client_pid, request);
    DisconnectNamedPipe(pipe.value);
  }
  return 0;
}

bool elevated_capture_broker_ready() {
  using namespace capture_access;
  Handle pipe(CreateFileW(pipe_name().c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr));
  return pipe && trusted_server(pipe.value);
}

void register_elevated_game_source() {
  obs_source_info info{}; info.id = "lycansync_elevated_game"; info.type = OBS_SOURCE_TYPE_INPUT;
  info.output_flags = OBS_SOURCE_VIDEO; info.get_name = [](void *) { return "LycanSync elevated game"; };
  info.create = [](obs_data_t *, obs_source_t *) -> void * { return new ElevatedSource(nullptr); };
  info.destroy = [](void *value) { delete static_cast<ElevatedSource *>(value); };
  info.video_tick = [](void *value, float) { static_cast<ElevatedSource *>(value)->tick(); };
  info.get_width = [](void *value) { return static_cast<ElevatedSource *>(value)->width.load(); };
  info.get_height = [](void *value) { return static_cast<ElevatedSource *>(value)->height.load(); };
  info.video_render = [](void *value, gs_effect_t *) {
    const auto &source = *static_cast<ElevatedSource *>(value);
    if (!source.failed && source.local && window_video_target_valid(source.target)) obs_source_draw(source.local, 0, 0, 0, 0, false);
  };
  obs_register_source(&info);
}

obs_source_t *create_elevated_game_source(const WindowVideoTarget &target, bool hide_cursor, uint32_t fps,
    uint32_t adapter, const char *&error) try {
  using namespace capture_access;
  error = "captureAccessUnavailable";
  if (!window_video_target_valid(target)) { error = "captureTargetClosed"; return nullptr; }
  const auto name = pipe_name();
  HANDLE connection = INVALID_HANDLE_VALUE;
  for (int attempt = 0; attempt < 50; ++attempt) {
    connection = CreateFileW(name.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, 0, nullptr);
    if (connection != INVALID_HANDLE_VALUE) break;
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
  }
  Handle pending(connection);
  if (!pending || !trusted_server(connection)) return nullptr;
  GUID guid{}; wchar_t identifier[40]{};
  if (FAILED(CoCreateGuid(&guid)) || !StringFromGUID2(guid, identifier, 40)) return nullptr;
  const auto mapping_name = L"Local\\LycanSync.ElevatedFrames." + std::to_wstring(GetCurrentProcessId()) + L"." + identifier;
  auto security = user_security();
  auto mapping = std::make_unique<Mapping>(CreateFileMappingW(INVALID_HANDLE_VALUE, &security.attributes, PAGE_READWRITE,
      0, sizeof(SharedFrame), mapping_name.c_str()));
  if (!mapping->frame) return nullptr;
  *mapping->frame = SharedFrame{};
  Request request{}; request.window = reinterpret_cast<uintptr_t>(target.window); request.process_id = target.process_id;
  strcpy_s(request.creation, target.process_creation.c_str()); strcpy_s(request.lifetime, target.lifetime_name.c_str());
  wcscpy_s(request.mapping, mapping_name.c_str()); request.fps = fps; request.adapter = adapter; request.hide_cursor = hide_cursor;
  DWORD written = 0;
  if (!WriteFile(connection, &request, sizeof(request), &written, nullptr) || written != sizeof(request)) return nullptr;
  auto *source = obs_source_create_private("lycansync_elevated_game", "LycanSync selected elevated game", nullptr);
  if (!source) return nullptr;
  auto *state = static_cast<ElevatedSource *>(obs_obj_get_data(source));
  state->pipe.value = pending.value; pending.value = nullptr; state->target = target; state->mapping = std::move(mapping);
  error = nullptr; return source;
} catch (const std::exception &) {
  error = "captureAccessUnavailable";
  return nullptr;
}

const char *elevated_game_failure(obs_source_t *source, const WindowVideoTarget &target) {
  if (!window_video_target_valid(target)) return "captureTargetClosed";
  const auto *state = static_cast<ElevatedSource *>(obs_obj_get_data(source));
  return state && !state->failed ? nullptr : "captureAccessCaptureFailed";
}
