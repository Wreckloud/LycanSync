cmake_minimum_required(VERSION 3.28)
project(lycansync_obs_capture_host LANGUAGES C CXX)

if(NOT WIN32 OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
  message(FATAL_ERROR "The OBS capture host currently targets Windows x64 only")
endif()

set(LYCANSYNC_OBS_SDK "" CACHE PATH "Verified OBS 32.2.2 Windows x64 SDK prepared by build.ps1")
if(NOT EXISTS "${LYCANSYNC_OBS_SDK}/include/obs.h"
   OR NOT EXISTS "${LYCANSYNC_OBS_SDK}/lib/obs.lib"
   OR NOT EXISTS "${LYCANSYNC_OBS_SDK}/bin/64bit/obs.dll"
   OR NOT EXISTS "${LYCANSYNC_OBS_SDK}/sdk-version.txt")
  message(FATAL_ERROR "Run native/obs-capture-host/build.ps1 to prepare the pinned OBS SDK")
endif()
file(READ "${LYCANSYNC_OBS_SDK}/sdk-version.txt" obs_sdk_version)
string(STRIP "${obs_sdk_version}" obs_sdk_version)
if(NOT obs_sdk_version STREQUAL "32.2.2")
  message(FATAL_ERROR "The capture host requires OBS 32.2.2 exactly")
endif()

# 官方发布包不附带开发包；只使用同版头文件及真实 DLL 导出生成的导入库。
set(OBS_RELEASE_CANDIDATE 0)
set(OBS_BETA 0)
configure_file("${LYCANSYNC_OBS_SDK}/include/obsconfig.h.in" generated/obsconfig.h @ONLY)
add_library(lycansync_libobs SHARED IMPORTED)
set_target_properties(lycansync_libobs PROPERTIES
  IMPORTED_IMPLIB "${LYCANSYNC_OBS_SDK}/lib/obs.lib"
  IMPORTED_LOCATION "${LYCANSYNC_OBS_SDK}/bin/64bit/obs.dll"
  INTERFACE_INCLUDE_DIRECTORIES "${LYCANSYNC_OBS_SDK}/include;${CMAKE_CURRENT_BINARY_DIR}/generated")

add_executable(lycansync-obs-capture-host src/main.cpp src/window_capture.cpp src/print_window.cpp src/game_capture.cpp
  src/capture_access.cpp src/elevated_game.cpp
  src/screen_audio.cpp src/screen_audio_pcm.cpp src/recording.cpp src/recording_audio.cpp src/bound_game_target.c)
target_compile_features(lycansync-obs-capture-host PRIVATE cxx_std_20)
target_compile_definitions(lycansync-obs-capture-host PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_link_libraries(lycansync-obs-capture-host PRIVATE lycansync_libobs d3d11 dxgi windowsapp ole32
  taskschd shell32 advapi32 bcrypt oleaut32)
target_compile_options(lycansync-obs-capture-host PRIVATE /utf-8 /EHsc)

add_executable(lycansync-elevated-capture WIN32 src/capture_access_main.cpp src/capture_access.cpp src/elevated_game.cpp
  src/game_capture.cpp src/window_capture.cpp src/bound_game_target.c)
target_compile_features(lycansync-elevated-capture PRIVATE cxx_std_20)
target_compile_definitions(lycansync-elevated-capture PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(lycansync-elevated-capture PRIVATE /utf-8 /EHsc)
target_link_libraries(lycansync-elevated-capture PRIVATE lycansync_libobs d3d11 dxgi windowsapp ole32
  taskschd shell32 advapi32 bcrypt oleaut32)

set(LYCANSYNC_VOICE_PROCESSING_LIBRARY "" CACHE FILEPATH "Built RNNoise and Sonora processing static library")
if(NOT EXISTS "${LYCANSYNC_VOICE_PROCESSING_LIBRARY}")
  message(FATAL_ERROR "Build the pinned voice processor with build.ps1")
endif()
add_executable(lycansync-obs-audio-host src/voice_main.cpp src/voice_filter.cpp src/voice_reference.cpp)
target_compile_features(lycansync-obs-audio-host PRIVATE cxx_std_20)
target_compile_definitions(lycansync-obs-audio-host PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(lycansync-obs-audio-host PRIVATE /utf-8)
target_link_libraries(lycansync-obs-audio-host PRIVATE lycansync_libobs "${LYCANSYNC_VOICE_PROCESSING_LIBRARY}"
  ole32 userenv ws2_32 bcrypt ntdll)

# 仅供显式设备测试创建色块窗口，不进入宿主运行包或默认构建。
add_executable(lycansync-obs-test-windows EXCLUDE_FROM_ALL tests/window_fixture.cpp)
target_compile_features(lycansync-obs-test-windows PRIVATE cxx_std_20)
target_compile_definitions(lycansync-obs-test-windows PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(lycansync-obs-test-windows PRIVATE /utf-8)
target_link_libraries(lycansync-obs-test-windows PRIVATE user32 gdi32)
set_target_properties(lycansync-obs-test-windows PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

add_executable(lycansync-obs-test-d3d EXCLUDE_FROM_ALL tests/d3d_fixture.cpp)
target_compile_features(lycansync-obs-test-d3d PRIVATE cxx_std_20)
target_compile_definitions(lycansync-obs-test-d3d PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(lycansync-obs-test-d3d PRIVATE /utf-8)
target_link_libraries(lycansync-obs-test-d3d PRIVATE user32 d3d11 dxgi)
set_target_properties(lycansync-obs-test-d3d PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

# 仅验证桌面裁剪的遮挡竞态，不初始化 OBS、接入正式采集或进入运行包。
add_executable(lycansync-dxgi-window-probe EXCLUDE_FROM_ALL tests/dxgi_window_probe.cpp)
target_compile_features(lycansync-dxgi-window-probe PRIVATE cxx_std_20)
target_compile_definitions(lycansync-dxgi-window-probe PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(lycansync-dxgi-window-probe PRIVATE /utf-8)
target_link_libraries(lycansync-dxgi-window-probe PRIVATE user32 gdi32 d3d11 dxgi dwmapi)
set_target_properties(lycansync-dxgi-window-probe PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

add_subdirectory(game-plugin)

add_executable(lycansync-capture-access-tests EXCLUDE_FROM_ALL tests/capture_access_protocol.cpp)
target_compile_features(lycansync-capture-access-tests PRIVATE cxx_std_20)
target_compile_definitions(lycansync-capture-access-tests PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(lycansync-capture-access-tests PRIVATE /utf-8 /EHsc)
target_link_libraries(lycansync-capture-access-tests PRIVATE advapi32)
set_target_properties(lycansync-capture-access-tests PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

# 显式实测仅创建自己的色块窗，验证实际窗口源的遮挡隔离；不进入运行包。
add_executable(lycansync-window-isolation-test EXCLUDE_FROM_ALL tests/window_isolation.cpp src/window_capture.cpp
  src/bound_game_target.c)
target_compile_features(lycansync-window-isolation-test PRIVATE cxx_std_20)
target_compile_definitions(lycansync-window-isolation-test PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN= NOMINMAX)
target_compile_options(lycansync-window-isolation-test PRIVATE /utf-8)
target_link_libraries(lycansync-window-isolation-test PRIVATE lycansync_libobs d3d11 dxgi user32 gdi32 windowsapp)
set_target_properties(lycansync-window-isolation-test PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")
add_subdirectory(audio-plugin)
add_subdirectory(graphics-module)
add_subdirectory(recording-plugin)

add_executable(lycansync-recording-clip src/recording_clip.cpp)
target_compile_features(lycansync-recording-clip PRIVATE cxx_std_20)
target_compile_definitions(lycansync-recording-clip PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(lycansync-recording-clip PRIVATE /utf-8)
target_include_directories(lycansync-recording-clip PRIVATE "${LYCANSYNC_OBS_DEPS}/include")
target_link_libraries(lycansync-recording-clip PRIVATE
  "${LYCANSYNC_OBS_DEPS}/lib/avcodec.lib" "${LYCANSYNC_OBS_DEPS}/lib/avformat.lib"
  "${LYCANSYNC_OBS_DEPS}/lib/avutil.lib" "${LYCANSYNC_OBS_DEPS}/lib/swscale.lib")

# 显式录像验证只编码合成画面，不接触真实采集来源，不进入安装包。
add_executable(lycansync-recording-framing-test EXCLUDE_FROM_ALL tests/recording_framing.cpp src/recording.cpp src/recording_audio.cpp)
target_compile_features(lycansync-recording-framing-test PRIVATE cxx_std_20)
target_compile_definitions(lycansync-recording-framing-test PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(lycansync-recording-framing-test PRIVATE /utf-8)
target_link_libraries(lycansync-recording-framing-test PRIVATE lycansync_libobs d3d11 dxgi psapi)
target_include_directories(lycansync-recording-framing-test PRIVATE "${LYCANSYNC_OBS_DEPS}/include")
target_link_libraries(lycansync-recording-framing-test PRIVATE
  "${LYCANSYNC_OBS_DEPS}/lib/avformat.lib" "${LYCANSYNC_OBS_DEPS}/lib/avcodec.lib" "${LYCANSYNC_OBS_DEPS}/lib/avutil.lib")
set_target_properties(lycansync-recording-framing-test PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

# 只替换查询边界验证结束判定，不初始化 OBS、创建窗口或加载捕获插件。
add_executable(lycansync-game-failure-tests EXCLUDE_FROM_ALL tests/game_failure.cpp)
target_compile_features(lycansync-game-failure-tests PRIVATE cxx_std_20)
target_compile_options(lycansync-game-failure-tests PRIVATE /utf-8)
target_link_libraries(lycansync-game-failure-tests PRIVATE lycansync_libobs user32)
set_target_properties(lycansync-game-failure-tests PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

# 只替换身份与插件查询，不初始化 OBS、加载采集插件或操作真实窗口。
add_executable(lycansync-window-failure-tests EXCLUDE_FROM_ALL tests/window_failure.cpp)
target_compile_features(lycansync-window-failure-tests PRIVATE cxx_std_20)
target_compile_options(lycansync-window-failure-tests PRIVATE /utf-8)
target_link_libraries(lycansync-window-failure-tests PRIVATE lycansync_libobs user32 windowsapp)
set_target_properties(lycansync-window-failure-tests PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

# 仅执行合成查询结果，不创建 D3D 设备、OBS 来源或真实纹理。
add_executable(lycansync-gpu-frame-wait-tests EXCLUDE_FROM_ALL tests/gpu_frame_wait.cpp)
target_compile_features(lycansync-gpu-frame-wait-tests PRIVATE cxx_std_20)
target_compile_definitions(lycansync-gpu-frame-wait-tests PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(lycansync-gpu-frame-wait-tests PRIVATE /utf-8)
set_target_properties(lycansync-gpu-frame-wait-tests PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

# 只测试合成 PCM 的分块与背压，不链接或初始化 OBS/WASAPI。
add_executable(lycansync-screen-audio-pcm-tests EXCLUDE_FROM_ALL tests/screen_audio_pcm.cpp src/screen_audio_pcm.cpp)
target_compile_features(lycansync-screen-audio-pcm-tests PRIVATE cxx_std_20)
target_compile_options(lycansync-screen-audio-pcm-tests PRIVATE /utf-8)
target_include_directories(lycansync-screen-audio-pcm-tests PRIVATE src)
set_target_properties(lycansync-screen-audio-pcm-tests PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

# 仅验证发送授权与超时，不初始化采集、设备或图形资源。
add_executable(lycansync-voice-transmission-tests EXCLUDE_FROM_ALL tests/voice_transmission.cpp)
target_compile_features(lycansync-voice-transmission-tests PRIVATE cxx_std_20)
target_compile_options(lycansync-voice-transmission-tests PRIVATE /utf-8)
set_target_properties(lycansync-voice-transmission-tests PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

# 加载固定插件核对真实注册表；合成端点与来源替换不打开任何采集设备。
add_executable(lycansync-voice-reference-tests EXCLUDE_FROM_ALL tests/voice_reference.cpp)
target_compile_features(lycansync-voice-reference-tests PRIVATE cxx_std_20)
target_compile_definitions(lycansync-voice-reference-tests PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(lycansync-voice-reference-tests PRIVATE /utf-8)
target_link_libraries(lycansync-voice-reference-tests PRIVATE lycansync_libobs ole32)
set_target_properties(lycansync-voice-reference-tests PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")

# 编译正式清理代码，替换 OBS 调用和等待结果，不初始化设备或真的等待八秒。
function(extract_cleanup_code output file begin end)
  file(READ "${CMAKE_CURRENT_SOURCE_DIR}/${file}" source)
  string(FIND "${source}" "${begin}" first)
  string(FIND "${source}" "${end}" last)
  if(first LESS 0 OR last LESS_EQUAL first)
    message(FATAL_ERROR "Cannot locate cleanup code in ${file}")
  endif()
  math(EXPR length "${last} - ${first}")
  string(SUBSTRING "${source}" ${first} ${length} code)
  set(${output} "${code}" PARENT_SCOPE)
endfunction()
extract_cleanup_code(SCREEN_AUDIO_PIPE src/screen_audio.cpp "bool write_packet(" "}  // namespace")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS src/screen_audio.cpp)
configure_file(tests/screen_audio_pipe.cpp.in generated/screen_audio_pipe.cpp @ONLY)
add_executable(lycansync-screen-audio-pipe-tests EXCLUDE_FROM_ALL "${CMAKE_CURRENT_BINARY_DIR}/generated/screen_audio_pipe.cpp")
target_include_directories(lycansync-screen-audio-pipe-tests PRIVATE src)
target_compile_features(lycansync-screen-audio-pipe-tests PRIVATE cxx_std_20)
target_compile_options(lycansync-screen-audio-pipe-tests PRIVATE /utf-8 /EHsc)
set_target_properties(lycansync-screen-audio-pipe-tests PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")
extract_cleanup_code(VOICE_PIPE src/voice_main.cpp "struct Packet {" "struct Commands {")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS src/voice_main.cpp)
configure_file(tests/voice_pipe.cpp.in generated/voice_pipe.cpp @ONLY)
add_executable(lycansync-voice-pipe-tests EXCLUDE_FROM_ALL "${CMAKE_CURRENT_BINARY_DIR}/generated/voice_pipe.cpp")
target_include_directories(lycansync-voice-pipe-tests PRIVATE src)
target_compile_features(lycansync-voice-pipe-tests PRIVATE cxx_std_20)
target_compile_options(lycansync-voice-pipe-tests PRIVATE /utf-8 /EHsc)
set_target_properties(lycansync-voice-pipe-tests PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")
extract_cleanup_code(RECORDING_DESTRUCTOR src/recording.cpp "RecordingOutput::~RecordingOutput()" "bool RecordingOutput::load_modules()")
extract_cleanup_code(RECORDING_POLL src/recording.cpp "void RecordingOutput::poll()" "uint64_t RecordingOutput::bytes()")
extract_cleanup_code(RECORDING_SHUTDOWN src/recording.cpp "void RecordingOutput::stop()" "void RecordingOutput::release_pipeline()")
extract_cleanup_code(TEXTURE_SLOT_TYPE src/main.cpp "struct TextureSlot {" "\nstruct HostState {")
extract_cleanup_code(RETIRE_GPU_COPIES src/main.cpp "bool retire_pending_gpu_copies(" "void release_busy_slot(")
extract_cleanup_code(WINDOW_SUSPENSION src/main.cpp "void set_window_capture_suspended(" "bool window_delivery_allowed(")
extract_cleanup_code(TEXTURE_DESTRUCTION src/main.cpp "void destroy_textures() {" "\n}  // namespace")
extract_cleanup_code(CAPTURE_CLEANUP src/main.cpp "  const bool recording_stopped = recording.shutdown();" "\nint wmain(")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS src/recording.cpp src/main.cpp)
configure_file(tests/recording_shutdown.cpp.in generated/recording_shutdown.cpp @ONLY)
add_executable(lycansync-recording-shutdown-tests EXCLUDE_FROM_ALL "${CMAKE_CURRENT_BINARY_DIR}/generated/recording_shutdown.cpp")
target_compile_features(lycansync-recording-shutdown-tests PRIVATE cxx_std_20)
target_compile_options(lycansync-recording-shutdown-tests PRIVATE /utf-8)
set_target_properties(lycansync-recording-shutdown-tests PROPERTIES RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/test-tools")
