#include "capture_access.h"
#include <shellapi.h>

// 计划任务及临时 UAC 使用无控制台入口，不打断游戏前台。
int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
  int argc = 0;
  auto **argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!argv) return 1;
  const auto result = capture_access_command(argc, argv);
  LocalFree(argv);
  return result.value_or(2);
}
