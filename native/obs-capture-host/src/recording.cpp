#include "recording.h"
#include "recording_audio.h"

#include <obs-module.h>
#include <callback/calldata.h>
#include <callback/signal.h>
#include <callback/proc.h>
#include <filesystem>
#include <chrono>
#include <array>
#include <algorithm>
#include <windows.h>
#include <d3d11.h>
#include <dxgi.h>
#include <wrl/client.h>
#include <graphics/graphics.h>

RecordingOutput::RecordingOutput(std::string plugin_directory, std::string data_directory, Emit emit,
    std::function<bool()> window_suspended)
    : plugin_directory_(std::move(plugin_directory)), data_directory_(std::move(data_directory)), emit_(std::move(emit)),
      window_suspended_(std::move(window_suspended)) {}

RecordingOutput::~RecordingOutput() {
  shutdown();
  release();
}

bool RecordingOutput::load_modules() {
  if (modules_loaded_) return true;
  for (const auto *name : {"obs-ffmpeg", "obs-nvenc", "obs-qsv11"}) {
    obs_module_t *module = obs_get_module(name);
    const auto path = plugin_directory_ + "/" + name + ".dll";
    const auto data = data_directory_ + "/" + name;
    if ((!module && obs_open_module(&module, path.c_str(), data.c_str()) != MODULE_SUCCESS) || !obs_init_module(module)) {
      if (std::string_view(name) == "obs-ffmpeg") return false;
      // 显卡编码模块缺少对应硬件时可能拒绝加载，不启用软件编码兜底。
      continue;
    }
  }
  obs_post_load_modules();
  modules_loaded_ = true;
  return true;
}

bool RecordingOutput::add_suspension_hint(bool visible) {
  obs_module_t *module = obs_get_module("obs-text");
  if (!module) {
    const auto path = plugin_directory_ + "/obs-text.dll";
    const auto data = data_directory_ + "/obs-text";
    if (obs_open_module(&module, path.c_str(), data.c_str()) != MODULE_SUCCESS || !obs_init_module(module)) return false;
  }
  // 静态文字由 OBS 缓存为纹理，最小化期间不逐帧生成图片或回读窗口。
  auto *settings = obs_data_create();
  auto *font = obs_data_create();
  obs_data_set_string(font, "face", "Microsoft YaHei UI");
  obs_data_set_int(font, "size", std::max(18u, width_ / 40));
  obs_data_set_obj(settings, "font", font);
  obs_data_release(font);
  obs_data_set_string(settings, "text", "共享窗口已最小化\n恢复窗口后继续共享");
  obs_data_set_string(settings, "align", "center");
  obs_data_set_string(settings, "valign", "center");
  obs_data_set_bool(settings, "extents", true);
  obs_data_set_int(settings, "extents_cx", width_);
  obs_data_set_int(settings, "extents_cy", height_);
  obs_data_set_int(settings, "bk_color", 0x201811);
  obs_data_set_int(settings, "bk_opacity", 100);
  auto *hint = obs_source_create_private("text_gdiplus_v3", "LycanSync minimized window", settings);
  obs_data_release(settings);
  if (!hint) return false;
  suspension_hint_ = obs_scene_add(scene_, hint);
  obs_source_release(hint);
  if (!suspension_hint_) return false;
  obs_sceneitem_set_visible(suspension_hint_, visible);
  return true;
}

bool RecordingOutput::prepare_pipeline(const std::string &id, bool voices, obs_source_t *source, uint32_t height, uint32_t fps) {
  pipeline_error_ = "recordingBusy";
  if (video_) return false;
  if ((height != 720 && height != 1080 && height != 1440) || (fps != 30 && fps != 60 && fps != 120)) return false;
  const auto fail = [&](const char *code) { pipeline_error_ = code; release_pipeline(); return false; };
  if (!load_modules()) return fail("recordingModuleUnavailable");
  std::array<const char *, 3> candidates{"obs_nvenc_h264_tex", "obs_qsv11_v2", "h264_texture_amf"};
  obs_enter_graphics();
  auto *device = static_cast<ID3D11Device *>(gs_get_device_obj());
  Microsoft::WRL::ComPtr<IDXGIDevice> dxgi_device;
  Microsoft::WRL::ComPtr<IDXGIAdapter> adapter;
  DXGI_ADAPTER_DESC description{};
  if (device && SUCCEEDED(device->QueryInterface(IID_PPV_ARGS(&dxgi_device)))
      && SUCCEEDED(dxgi_device->GetAdapter(&adapter)) && SUCCEEDED(adapter->GetDesc(&description))) {
    // 优先当前画布所在显卡，避免双显卡电脑默认跨设备编码。
    if (description.VendorId == 0x8086) std::swap(candidates[0], candidates[1]);
    else if (description.VendorId == 0x1002) std::swap(candidates[0], candidates[2]);
  }
  obs_leave_graphics();
  const char *encoder_id = nullptr;
  for (const auto *candidate : candidates) {
    const auto *codec = obs_get_encoder_codec(candidate);
    if (codec && std::string_view(codec) == "h264") { encoder_id = candidate; break; }
  }
  if (!encoder_id) return fail("recordingHardwareEncoderUnavailable");
  obs_video_info video_info{};
  if (!source || !obs_get_video_info(&video_info)) return fail("recordingShareUnavailable");
  const bool suspended = window_suspended_ && window_suspended_();
  auto source_width = obs_source_get_width(source);
  auto source_height = obs_source_get_height(source);
  const bool awaiting_dimensions = !source_width || !source_height;
  if (awaiting_dimensions) {
    if (!suspended) return fail("recordingShareUnavailable");
    // 游戏尚未给出尺寸，以录像配置建立固定画布；恢复后原窗口等比放入同一段。
    source_width = height * 16 / 9;
    source_height = height;
  }
  const auto scale = std::min({1.0, static_cast<double>(height * 16 / 9) / source_width,
      static_cast<double>(height) / source_height});
  // libobs 输出宽度按四像素、高度按两像素对齐；固定本段尺寸，不录入共享画布的空白区域。
  width_ = static_cast<uint32_t>(source_width * scale) & ~3u;
  height_ = static_cast<uint32_t>(source_height * scale) & ~1u;
  if (!width_ || !height_) return fail("recordingShareUnavailable");
  scene_ = obs_canvas_scene_create(obs_get_main_canvas(), "LycanSync recording framing");
  capture_item_ = scene_ ? obs_scene_add(scene_, source) : nullptr;
  if (!capture_item_) return fail("recordingOutputUnavailable");
  obs_transform_info transform{};
  transform.pos = {width_ / 2.0f, height_ / 2.0f};
  transform.scale = {1.0f, 1.0f};
  transform.alignment = OBS_ALIGN_CENTER;
  transform.bounds_type = awaiting_dimensions ? OBS_BOUNDS_SCALE_INNER : OBS_BOUNDS_MAX_ONLY;
  transform.bounds_alignment = OBS_ALIGN_CENTER;
  transform.bounds = {static_cast<float>(width_), static_cast<float>(height_)};
  obs_sceneitem_set_info2(capture_item_, &transform);
  if (window_suspended_ && !add_suspension_hint(suspended)) return fail("recordingModuleUnavailable");
  // 复用同一个已授权来源，仅录像期间增加合成输出；不启动第二路捕获或回读 CPU 像素。
  view_ = obs_view_create();
  if (!view_) return fail("recordingOutputUnavailable");
  obs_view_set_source(view_, 0, obs_scene_get_source(scene_));
  video_info.base_width = video_info.output_width = width_;
  video_info.base_height = video_info.output_height = height_;
  // 辅助视图仍由主画布时钟驱动；只改视图帧率会让编码时间戳超前，音视频交织队列持续积压。
  // 保留主时钟，在编码器上按整数倍降帧（当前支持 30 / 60 / 120 FPS）。
  frame_rate_ = std::min(video_info.fps_num, fps);
  const auto frame_rate_divisor = video_info.fps_num / frame_rate_;
  video_info.output_format = VIDEO_FORMAT_NV12;
  video_info.gpu_conversion = true;
  video_info.colorspace = VIDEO_CS_709;
  auto *recording_video = obs_view_add2(view_, &video_info);
  if (!recording_video) return fail("recordingOutputUnavailable");
  obs_data_t *settings = obs_encoder_defaults(encoder_id);
  if (std::string_view(encoder_id) == "obs_nvenc_h264_tex") {
    obs_data_set_string(settings, "rate_control", "CQP");
    obs_data_set_int(settings, "cqp", 23);
    obs_data_set_string(settings, "preset", "p4");
    obs_data_set_string(settings, "multipass", "disabled");
    obs_data_set_bool(settings, "lookahead", false);
  } else if (std::string_view(encoder_id) == "obs_qsv11_v2") {
    obs_data_set_string(settings, "rate_control", "ICQ");
    obs_data_set_int(settings, "icq_quality", 23);
  } else {
    obs_data_set_string(settings, "rate_control", "CQP");
    obs_data_set_int(settings, "qp_i", 23);
    obs_data_set_int(settings, "qp_p", 23);
    obs_data_set_int(settings, "qp_b", 23);
  }
  obs_data_set_int(settings, "keyint_sec", 2);
  video_ = obs_video_encoder_create(encoder_id, "LycanSync recording video", settings, nullptr);
  obs_data_release(settings);
  if (!video_) return fail("recordingEncoderStartFailed");
  obs_encoder_set_video(video_, recording_video);
  if (!obs_encoder_set_frame_rate_divisor(video_, frame_rate_divisor)) return fail("recordingEncoderStartFailed");
  {
    settings = obs_encoder_defaults("ffmpeg_aac");
    obs_data_set_int(settings, "bitrate", 192);
    audio_ = obs_audio_encoder_create("ffmpeg_aac", "LycanSync recording audio", settings, 0, nullptr);
    obs_data_release(settings);
    if (!audio_) return fail("recordingAudioEncoderUnavailable");
    obs_encoder_set_audio(audio_, obs_get_audio());
  }
  if (voices) {
    voice_ = std::make_unique<RecordingAudioInput>([this] { voice_failed_ = true; });
    if (!voice_->start(id)) return fail("recordingVoiceUnavailable");
  }
  return true;
}

bool RecordingOutput::start(std::string id, std::string path, bool voices, obs_source_t *source, const std::string &pipeline_id, uint32_t height, uint32_t fps) {
  if (output_) { emit_("recordingFailed", id, "recordingAlreadyRunning"); return false; }
  id_ = std::move(id);
  started_ = false;
  const auto fail = [&](const char *code) {
    release();
    emit_("recordingFailed", id_, code);
    return false;
  };
  if (!std::filesystem::u8path(path).is_absolute() || std::filesystem::u8path(path).extension() != L".mkv") return fail("recordingPathInvalid");
  if (!prepare_pipeline(pipeline_id, voices, source, height, fps)) return fail(pipeline_error_.c_str());
  auto *settings = obs_data_create();
  obs_data_set_string(settings, "path", path.c_str());
  output_ = obs_output_create("ffmpeg_muxer", "LycanSync recording", settings, nullptr);
  obs_data_release(settings);
  if (!output_) return fail("recordingOutputUnavailable");
  obs_output_set_video_encoder(output_, video_);
  if (audio_) obs_output_set_audio_encoder(output_, audio_, 0);
  auto *signals = obs_output_get_signal_handler(output_);
  signal_handler_connect(signals, "start", started, this);
  signal_handler_connect(signals, "stop", stopped, this);
  { const std::lock_guard<std::mutex> lock(mutex_); completed_ = false; }
  running_ = true;
  if (!obs_output_start(output_)) {
    running_ = false;
    { const std::lock_guard<std::mutex> lock(mutex_); completed_ = true; }
    return fail("recordingEncoderStartFailed");
  }
  if (voice_failed_) stop();
  return true;
}

void RecordingOutput::started(void *context, calldata_t *) {
  auto &self = *static_cast<RecordingOutput *>(context);
  self.started_ = true;
}

void RecordingOutput::stopped(void *context, calldata_t *event) {
  auto &self = *static_cast<RecordingOutput *>(context);
  const auto code = calldata_int(event, "code");
  {
    const std::lock_guard<std::mutex> lock(self.mutex_);
    self.stop_code_ = static_cast<int>(code);
    self.completed_ = true;
    self.stopped_.notify_all();
  }
}

bool RecordingOutput::active() const { return running_.load(); }
void RecordingOutput::poll() {
  if (suspension_hint_) {
    const bool suspended = window_suspended_();
    if (obs_sceneitem_visible(suspension_hint_) != suspended) obs_sceneitem_set_visible(suspension_hint_, suspended);
  }
  if (voice_failed_) stop();
  if (started_.exchange(false)) emit_("recordingStarted", id_, "");
  int code; bool completed;
  { const std::lock_guard<std::mutex> lock(mutex_); completed = completed_; code = stop_code_; }
  if (output_ && running_ && completed) {
    running_ = false;
    emit_("recordingStopped", id_, voice_failed_ ? "recordingVoiceUnavailable" : code == OBS_OUTPUT_SUCCESS ? "" :
        code == OBS_OUTPUT_NO_SPACE ? "recordingDiskFull" : "recordingWriteFailed");
    release();
  }
}
uint64_t RecordingOutput::bytes() const { return output_ ? obs_output_get_total_bytes(output_) : 0; }
uint64_t RecordingOutput::frames() const { return output_ ? obs_output_get_total_frames(output_) : 0; }
uint32_t RecordingOutput::width() const { return width_; }
uint32_t RecordingOutput::height() const { return height_; }
uint32_t RecordingOutput::frame_rate() const { return frame_rate_; }
std::string RecordingOutput::encoding_diagnostics() const {
  if (!video_) return "";
  const std::string_view id = obs_encoder_get_id(video_);
  const auto encoder = id == "obs_nvenc_h264_tex" ? "nvenc" : id == "obs_qsv11_v2" ? "qsv" : id == "h264_texture_amf" ? "amf" : "unknown";
  auto *settings = obs_encoder_get_settings(video_);
  const std::string_view rate = obs_data_get_string(settings, "rate_control");
  const auto mode = rate == "CQP" ? "CQP" : rate == "ICQ" ? "ICQ" : "unknown";
  std::string result = ",\"encoder\":\"" + std::string(encoder) + "\",\"configuredRateControl\":\"" + mode + "\"";
  if (id == "obs_nvenc_h264_tex") result += std::string(",\"configuredLookahead\":") + (obs_data_get_bool(settings, "lookahead") ? "true" : "false");
  obs_data_release(settings);
  return result;
}
void RecordingOutput::stop() {
  // 控制线程只请求一次停止，收到输出完成信号前仍保持录制状态。
  if (!output_ || !running_ || stop_requested_) return;
  stop_requested_ = true;
  if (voice_) voice_->request_stop();
  obs_output_stop(output_);
}
bool RecordingOutput::shutdown() {
  if (!output_) return true;
  stop();
  std::unique_lock<std::mutex> lock(mutex_);
  const bool completed = stopped_.wait_for(lock, std::chrono::seconds(8), [&] { return completed_; });
  lock.unlock();
  if (completed) poll();
  else {
    // 超时后先释放输出与录像管线，让共享来源仍能继续销毁；不伪报正常保存。
    release();
  }
  return completed;
}
void RecordingOutput::release() {
  if (output_) {
    auto *signals = obs_output_get_signal_handler(output_);
    signal_handler_disconnect(signals, "start", started, this);
    signal_handler_disconnect(signals, "stop", stopped, this);
    if (obs_output_active(output_)) obs_output_force_stop(output_);
    obs_output_release(output_);
    output_ = nullptr;
  }
  release_pipeline();
}
void RecordingOutput::release_pipeline() {
  started_ = false;
  voice_.reset();
  voice_failed_ = false;
  stop_requested_ = false;
  if (video_) { obs_encoder_release(video_); video_ = nullptr; }
  if (audio_) { obs_encoder_release(audio_); audio_ = nullptr; }
  // 编码器先脱离输出，再移除视图；共享来源仍由采集场景持有，不能随录像销毁。
  if (view_) { obs_view_remove(view_); obs_view_destroy(view_); view_ = nullptr; }
  capture_item_ = nullptr;
  suspension_hint_ = nullptr;
  if (scene_) { obs_source_remove(obs_scene_get_source(scene_)); obs_scene_release(scene_); scene_ = nullptr; }
}

bool RecordingOutput::replace_capture_source(obs_source_t *source) {
  if (!capture_item_) return true;
  auto *replacement = obs_scene_add(scene_, source);
  if (!replacement) return false;
  obs_transform_info transform{};
  obs_sceneitem_get_info2(capture_item_, &transform);
  obs_sceneitem_set_info2(replacement, &transform);
  // 保留录像画布和最小化提示的堆叠顺序。
  obs_sceneitem_set_order(replacement, OBS_ORDER_MOVE_BOTTOM);
  obs_sceneitem_remove(capture_item_);
  capture_item_ = replacement;
  return true;
}
