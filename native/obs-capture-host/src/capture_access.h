#pragma once

#include "window_capture.h"
#include <optional>

// 权限组件只交换所选窗口与共享纹理，不接收文件路径、模块路径或系统命令。
std::optional<int> capture_access_command(int argc, wchar_t **argv);
void register_elevated_game_source();
obs_source_t *create_elevated_game_source(const WindowVideoTarget &target, bool hide_cursor,
    uint32_t fps, uint32_t adapter, const char *&error);
const char *elevated_game_failure(obs_source_t *source, const WindowVideoTarget &target);
