#pragma once

#include <windows.h>
#include <sddl.h>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <vector>

namespace capture_access {
std::wstring runtime_fingerprint();
struct Handle {
  HANDLE value = nullptr;
  explicit Handle(HANDLE handle = nullptr) : value(handle) {}
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle(const Handle &) = delete;
  Handle &operator=(const Handle &) = delete;
  explicit operator bool() const { return value && value != INVALID_HANDLE_VALUE; }
};

inline std::wstring image_path() {
  wchar_t path[32768]{};
  if (!GetModuleFileNameW(nullptr, path, std::size(path))) throw std::runtime_error("captureAccessPathUnavailable");
  return path;
}

inline std::wstring process_sid(HANDLE process) {
  HANDLE token = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token)) throw std::runtime_error("captureAccessIdentityUnavailable");
  Handle owner(token);
  DWORD bytes = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &bytes);
  std::vector<BYTE> buffer(bytes);
  if (!bytes || !GetTokenInformation(token, TokenUser, buffer.data(), bytes, &bytes)) throw std::runtime_error("captureAccessIdentityUnavailable");
  LPWSTR text = nullptr;
  if (!ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER *>(buffer.data())->User.Sid, &text)) throw std::runtime_error("captureAccessIdentityUnavailable");
  std::wstring result(text);
  LocalFree(text);
  return result;
}

inline bool elevated() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
  Handle owner(token);
  TOKEN_ELEVATION value{}; DWORD bytes = 0;
  return GetTokenInformation(token, TokenElevation, &value, sizeof(value), &bytes) && value.TokenIsElevated;
}

inline bool can_authorize() {
  if (elevated()) return true;
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
  Handle owner(token); TOKEN_ELEVATION_TYPE type{}; DWORD bytes = 0;
  return GetTokenInformation(token, TokenElevationType, &type, sizeof(type), &bytes)
      && type == TokenElevationTypeLimited;
}

inline DWORD session_id(DWORD pid) {
  DWORD session = 0;
  if (!ProcessIdToSessionId(pid, &session)) throw std::runtime_error("captureAccessSessionUnavailable");
  return session;
}

inline std::wstring pipe_name() {
  return L"\\\\.\\pipe\\LycanSync.Capture." + process_sid(GetCurrentProcess()) + L"."
      + std::to_wstring(session_id(GetCurrentProcessId())) + L"." + runtime_fingerprint();
}

inline bool same_user_session(DWORD pid) {
  Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
  if (!process) return false;
  try {
    return process_sid(process.value) == process_sid(GetCurrentProcess())
        && session_id(pid) == session_id(GetCurrentProcessId());
  } catch (...) { return false; }
}

struct Security {
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), nullptr, FALSE};
  explicit Security(const std::wstring &sddl) {
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr))
      throw std::runtime_error("captureAccessSecurityUnavailable");
    attributes.lpSecurityDescriptor = descriptor;
  }
  ~Security() { if (descriptor) LocalFree(descriptor); }
};

inline Security user_security() {
  // 中完整性客户端可以交换帧；高权限入口仍逐次验证用户和登录会话。
  return Security(L"D:P(A;;GA;;;SY)(A;;GA;;;" + process_sid(GetCurrentProcess()) + L")S:(ML;;NW;;;ME)");
}

inline bool no_reparse_tree(const std::filesystem::path &path) {
  for (auto part = path; !part.empty(); part = part.parent_path()) {
    const auto attributes = GetFileAttributesW(part.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) return false;
    if (part == part.parent_path()) break;
  }
  return true;
}
}  // namespace capture_access
