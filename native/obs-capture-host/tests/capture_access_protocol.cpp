#include "../src/capture_access_protocol.h"
#include "../src/capture_access_windows.h"
#include <cstdio>
#include <algorithm>

int main() {
  using namespace capture_access;
  Request request{};
  request.process_id = 1; request.window = 2;
  strcpy_s(request.creation, "3"); strcpy_s(request.lifetime, "Local\\LycanSync.WindowLifetime.1.2.3.2");
  wcscpy_s(request.mapping, L"Local\\LycanSync.ElevatedFrames.42.{01234567-89AB-CDEF-0123-456789ABCDEF}");
  if (!valid_request(request) || !valid_mapping_name(request.mapping, 42)) return 1;
  if (valid_mapping_name(request.mapping, 43) || valid_mapping_name(L"Global\\malicious", 42)
      || valid_mapping_name(L"Local\\LycanSync.ElevatedFrames.42...\\malicious", 42)) return 2;
  for (const auto fps : {0u, 29u, 144u, UINT32_MAX}) {
    auto invalid = request; invalid.fps = fps; if (valid_request(invalid)) return 3;
  }
  auto invalid = request; invalid.version++; if (valid_request(invalid)) return 4;
  invalid = request; invalid.adapter = 64; if (valid_request(invalid)) return 5;
  invalid = request; invalid.hide_cursor = 2; if (valid_request(invalid)) return 6;
  invalid = request; std::fill(std::begin(invalid.lifetime), std::end(invalid.lifetime), 'x');
  if (valid_request(invalid)) return 7;
  invalid = request; std::fill(std::begin(invalid.mapping), std::end(invalid.mapping), L'x');
  if (valid_request(invalid)) return 8;
  if (!same_user_session(GetCurrentProcessId()) || same_user_session(0)) return 9;
  std::puts("capture access protocol and local identity checks passed; no capture or system registration performed");
  return 0;
}
