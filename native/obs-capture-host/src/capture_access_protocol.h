#pragma once

#include <windows.h>
#include <cstdint>
#include <cstring>
#include <cwchar>
#include <iterator>
#include <string>
#include <string_view>

namespace capture_access {
constexpr uint32_t protocol_version = 1;
constexpr DWORD pipe_timeout_ms = 5000;
constexpr DWORD idle_timeout_ms = 60'000;
enum class FrameState : LONG { starting, ready, target_closed, failed };

struct Request {
  uint32_t version = protocol_version;
  uint32_t process_id = 0;
  uint64_t window = 0;
  char creation[24]{};
  char lifetime[129]{};
  wchar_t mapping[160]{};
  uint32_t fps = 60;
  uint32_t adapter = 0;
  uint32_t hide_cursor = 0;
};

struct SharedFrame {
  volatile LONG state = LONG(FrameState::starting);
  volatile LONG generation = 0;
  volatile LONG requested_fps = 0;
  uint32_t texture = 0;
  uint32_t width = 0;
  uint32_t height = 0;
};

inline bool valid_request(const Request &request) {
  return request.version == protocol_version && request.process_id && request.window
      && memchr(request.creation, 0, sizeof(request.creation)) && request.creation[0]
      && memchr(request.lifetime, 0, sizeof(request.lifetime)) && request.lifetime[0]
      && wmemchr(request.mapping, 0, std::size(request.mapping)) && request.mapping[0]
      && (request.fps == 30 || request.fps == 60 || request.fps == 120)
      && request.adapter < 64 && request.hide_cursor <= 1;
}

inline bool valid_mapping_name(std::wstring_view name, DWORD client_pid) {
  const auto prefix = L"Local\\LycanSync.ElevatedFrames." + std::to_wstring(client_pid) + L".";
  if (!client_pid || !name.starts_with(prefix) || name.size() != prefix.size() + 38) return false;
  const auto guid = name.substr(prefix.size());
  if (guid.front() != L'{' || guid.back() != L'}') return false;
  for (size_t index = 1; index < 37; ++index) {
    if (index == 9 || index == 14 || index == 19 || index == 24) {
      if (guid[index] != L'-') return false;
    } else if (!((guid[index] >= L'0' && guid[index] <= L'9') || (guid[index] >= L'A' && guid[index] <= L'F')
        || (guid[index] >= L'a' && guid[index] <= L'f'))) return false;
  }
  return true;
}
}  // namespace capture_access
