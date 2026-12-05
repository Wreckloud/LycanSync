#include "capture_access.h"
#include "capture_access_windows.h"
#include <taskschd.h>
#include <shlobj.h>
#include <shellapi.h>
#include <aclapi.h>
#include <bcrypt.h>
#include <wrl/client.h>
#include <fstream>
#include <iostream>
#include <sstream>
#include <iomanip>
#include <algorithm>

int run_elevated_capture_broker();
bool elevated_capture_broker_ready();

namespace capture_access {
namespace {
using Microsoft::WRL::ComPtr;
namespace fs = std::filesystem;
struct Bstr {
  BSTR value;
  explicit Bstr(const std::wstring &text) : value(SysAllocString(text.c_str())) {}
  ~Bstr() { SysFreeString(value); }
  operator BSTR() const { return value; }
};
void check(HRESULT result) {
  if (FAILED(result)) {
    std::cerr << "capture access operation failed: 0x" << std::hex << static_cast<unsigned long>(result) << std::dec << '\n';
    throw std::runtime_error("captureAccessTaskFailed");
  }
}
void stop_task(IRegisteredTask *task) {
  const auto result = task->Stop(0);
  if (result != SCHED_E_TASK_NOT_RUNNING) check(result);
}

bool has_reparse_entries(const fs::path &directory) {
  for (const auto &entry : fs::recursive_directory_iterator(directory)) {
    const auto attributes = GetFileAttributesW(entry.path().c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) return true;
  }
  return false;
}

fs::path runtime_root() { return fs::path(image_path()).parent_path().parent_path().parent_path(); }
fs::path broker_path() { return fs::path(image_path()).parent_path() / L"lycansync-elevated-capture.exe"; }
std::wstring runtime_id() {
  std::ifstream input(runtime_root() / L"build-manifest.json", std::ios::binary);
  if (!input) throw std::runtime_error("captureAccessRuntimeUnavailable");
  std::string contents((std::istreambuf_iterator<char>(input)), {});
  if (contents.empty() || contents.size() > 8 * 1024 * 1024) throw std::runtime_error("captureAccessRuntimeUnavailable");
  BCRYPT_ALG_HANDLE algorithm = nullptr;
  if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0)
    throw std::runtime_error("captureAccessHashFailed");
  BYTE digest[32]{};
  const auto result = BCryptHash(algorithm, nullptr, 0, reinterpret_cast<PUCHAR>(contents.data()),
      static_cast<ULONG>(contents.size()), digest, sizeof(digest));
  BCryptCloseAlgorithmProvider(algorithm, 0);
  if (result < 0) throw std::runtime_error("captureAccessHashFailed");
  std::wostringstream output;
  for (BYTE value : digest) output << std::hex << std::setw(2) << std::setfill(L'0') << unsigned(value);
  return output.str();
}

fs::path protected_root() {
  PWSTR path = nullptr;
  check(SHGetKnownFolderPath(FOLDERID_ProgramFiles, KF_FLAG_DEFAULT, nullptr, &path));
  fs::path result = fs::path(path) / L"LycanSync Capture";
  CoTaskMemFree(path);
  return result;
}
fs::path installed_runtime() { return protected_root() / process_sid(GetCurrentProcess()) / runtime_id(); }
std::wstring task_name() { return L"LycanSync-Capture-" + process_sid(GetCurrentProcess()); }

struct Scheduler {
  ComPtr<ITaskService> service;
  ComPtr<ITaskFolder> root;
  Scheduler() {
    check(CoCreateInstance(CLSID_TaskScheduler, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&service)));
    VARIANT empty{};
    check(service->Connect(empty, empty, empty, empty));
    check(service->GetFolder(Bstr(L"\\"), &root));
  }
  ComPtr<IRegisteredTask> task() {
    ComPtr<IRegisteredTask> result;
    const auto status = root->GetTask(Bstr(task_name()), &result);
    if (status == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)) return {};
    check(status);
    return result;
  }
};

bool registered(Scheduler &scheduler) {
  auto task = scheduler.task();
  if (!task) return false;
  ComPtr<ITaskDefinition> definition; ComPtr<IActionCollection> actions; ComPtr<IAction> action; ComPtr<IExecAction> executable;
  check(task->get_Definition(&definition)); check(definition->get_Actions(&actions));
  LONG count = 0; check(actions->get_Count(&count));
  if (count != 1) return false;
  check(actions->get_Item(1, &action)); check(action.As(&executable));
  BSTR path = nullptr, args = nullptr;
  check(executable->get_Path(&path)); check(executable->get_Arguments(&args));
  const auto expected = installed_runtime() / L"bin/64bit/lycansync-elevated-capture.exe";
  bool matches = path && args && !_wcsicmp(path, expected.c_str())
      && std::wstring_view(args) == L"--capture-access broker" && fs::exists(expected) && no_reparse_tree(expected);
  SysFreeString(path); SysFreeString(args);
  ComPtr<IPrincipal> principal; check(definition->get_Principal(&principal));
  TASK_RUNLEVEL_TYPE level{}; TASK_LOGON_TYPE logon{}; BSTR user = nullptr;
  check(principal->get_RunLevel(&level)); check(principal->get_LogonType(&logon)); check(principal->get_UserId(&user));
  matches = matches && user && process_sid(GetCurrentProcess()) == user
      && level == TASK_RUNLEVEL_HIGHEST && logon == TASK_LOGON_INTERACTIVE_TOKEN;
  SysFreeString(user);
  VARIANT_BOOL enabled = VARIANT_FALSE; check(task->get_Enabled(&enabled));
  return matches && enabled == VARIANT_TRUE;
}

void protect_directory(const fs::path &path) {
  // 先固定所有者及继承 ACL，再放入可执行文件；普通用户只有读取和执行权限。
  Security security(L"O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;GRGX;;;BU)");
  if (!CreateDirectoryW(path.c_str(), &security.attributes) && GetLastError() != ERROR_ALREADY_EXISTS)
    throw std::runtime_error("captureAccessInstallFailed");
  if (!no_reparse_tree(path)) throw std::runtime_error("captureAccessUnsafeInstallPath");
  PSID owner = nullptr; BOOL defaulted = FALSE, present = FALSE; PACL dacl = nullptr;
  GetSecurityDescriptorOwner(security.descriptor, &owner, &defaulted);
  GetSecurityDescriptorDacl(security.descriptor, &present, &dacl, &defaulted);
  if (SetNamedSecurityInfoW(const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT,
      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
      owner, nullptr, dacl, nullptr) != ERROR_SUCCESS) throw std::runtime_error("captureAccessInstallFailed");
}

void copy_runtime() {
  const auto source = runtime_root(); const auto destination = installed_runtime();
  protect_directory(protected_root()); protect_directory(destination.parent_path());
  if (fs::exists(destination) && fs::equivalent(source, destination)) return;
  // 不复用可能残缺的版本；已存在的受保护版本须由同版清单确认。
  if (fs::exists(destination)) {
    if (!no_reparse_tree(destination) || has_reparse_entries(destination)) throw std::runtime_error("captureAccessUnsafeInstallPath");
    fs::remove_all(destination);
  }
  protect_directory(destination);
  for (const auto *directory : {L"bin", L"data", L"obs-plugins", L"licenses"}) {
    const auto input = source / directory;
    if (!no_reparse_tree(input)) throw std::runtime_error("captureAccessUnsafeInstallPath");
    for (const auto &entry : fs::recursive_directory_iterator(input))
      if (entry.is_symlink() || (GetFileAttributesW(entry.path().c_str()) & FILE_ATTRIBUTE_REPARSE_POINT))
        throw std::runtime_error("captureAccessUnsafeInstallPath");
    fs::copy(input, destination / directory, fs::copy_options::recursive);
  }
  fs::copy_file(source / L"build-manifest.json", destination / L"build-manifest.json");
}

void install(Scheduler &scheduler) {
  if (auto previous = scheduler.task()) stop_task(previous.Get());
  copy_runtime();
  ComPtr<ITaskDefinition> definition; check(scheduler.service->NewTask(0, &definition));
  ComPtr<IPrincipal> principal; check(definition->get_Principal(&principal));
  const auto sid = process_sid(GetCurrentProcess());
  check(principal->put_UserId(Bstr(sid))); check(principal->put_LogonType(TASK_LOGON_INTERACTIVE_TOKEN));
  check(principal->put_RunLevel(TASK_RUNLEVEL_HIGHEST));
  ComPtr<ITaskSettings> settings; check(definition->get_Settings(&settings));
  check(settings->put_DisallowStartIfOnBatteries(VARIANT_FALSE)); check(settings->put_StopIfGoingOnBatteries(VARIANT_FALSE));
  check(settings->put_ExecutionTimeLimit(Bstr(L"PT0S"))); check(settings->put_MultipleInstances(TASK_INSTANCES_IGNORE_NEW));
  check(settings->put_AllowDemandStart(VARIANT_TRUE));
  ComPtr<IActionCollection> actions; ComPtr<IAction> action; ComPtr<IExecAction> executable;
  check(definition->get_Actions(&actions)); check(actions->Create(TASK_ACTION_EXEC, &action)); check(action.As(&executable));
  const auto host = installed_runtime() / L"bin/64bit/lycansync-elevated-capture.exe";
  check(executable->put_Path(Bstr(host.wstring()))); check(executable->put_Arguments(Bstr(L"--capture-access broker")));
  check(executable->put_WorkingDirectory(Bstr(host.parent_path().wstring())));
  VARIANT user{}; user.vt = VT_BSTR; user.bstrVal = SysAllocString(sid.c_str());
  VARIANT empty{}, security{}; security.vt = VT_BSTR;
  security.bstrVal = SysAllocString((L"O:BAG:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGX;;;" + sid + L")").c_str());
  ComPtr<IRegisteredTask> task;
  const auto result = scheduler.root->RegisterTaskDefinition(Bstr(task_name()), definition.Get(), TASK_CREATE_OR_UPDATE,
      user, empty, TASK_LOGON_INTERACTIVE_TOKEN, security, &task);
  VariantClear(&user); VariantClear(&security); check(result);
  const auto active = installed_runtime();
  for (const auto &entry : fs::directory_iterator(active.parent_path())) {
    const auto name = entry.path().filename().wstring();
    if (entry.path() == active || !entry.is_directory() || name.size() != 64
        || !std::all_of(name.begin(), name.end(), [](wchar_t ch) { return (ch >= L'0' && ch <= L'9') || (ch >= L'a' && ch <= L'f'); })) continue;
    if (!no_reparse_tree(entry.path()) || has_reparse_entries(entry.path()))
      throw std::runtime_error("captureAccessUnsafeInstallPath");
    std::error_code failure;
    fs::remove_all(entry.path(), failure);
    if (failure) std::cerr << "capture access old runtime cleanup failed: " << failure.value() << '\n';
  }
}

int authorize(const std::wstring &operation) {
  const auto args = L"--capture-access " + operation + L" " + process_sid(GetCurrentProcess());
  SHELLEXECUTEINFOW launch{sizeof(launch)};
  launch.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
  launch.lpVerb = L"runas";
  const auto path = broker_path().wstring(); const auto directory = fs::path(path).parent_path().wstring();
  launch.lpFile = path.c_str(); launch.lpParameters = args.c_str(); launch.lpDirectory = directory.c_str(); launch.nShow = SW_HIDE;
  if (!ShellExecuteExW(&launch)) return GetLastError() == ERROR_CANCELLED ? 1223 : 1;
  Handle process(launch.hProcess);
  WaitForSingleObject(process.value, INFINITE);
  DWORD code = 1; GetExitCodeProcess(process.value, &code); return static_cast<int>(code);
}
}  // namespace

std::wstring runtime_fingerprint() {
  const static auto fingerprint = runtime_id();
  return fingerprint;
}
}  // namespace capture_access

std::optional<int> capture_access_command(int argc, wchar_t **argv) {
  if (argc < 2 || std::wstring_view(argv[1]) != L"--capture-access") return {};
  using namespace capture_access;
  if (argc < 3 || argc > 4) return 2;
  const auto operation = std::wstring_view(argv[2]);
  const auto initialized = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if (FAILED(initialized)) return 1;
  int code = 1;
  try {
    if (argc == 4 && process_sid(GetCurrentProcess()) != argv[3]) throw std::runtime_error("captureAccessDifferentUser");
    if (operation == L"broker") {
      if (!elevated() || fs::path(image_path()).filename() != L"lycansync-elevated-capture.exe")
        throw std::runtime_error("captureAccessElevationRequired");
      if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_APPLICATION_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32))
        throw std::runtime_error("captureAccessRuntimeUnavailable");
      code = run_elevated_capture_broker();
    } else if (operation == L"enable" || operation == L"disable") {
      if (argc != 3) throw std::runtime_error("captureAccessArgumentsInvalid");
      code = authorize(operation == L"enable" ? L"install" : L"remove");
    } else {
      Scheduler scheduler;
      if (operation == L"status") {
        std::cout << "{\"enabled\":" << (registered(scheduler) ? "true" : "false")
                  << ",\"available\":" << (can_authorize() ? "true" : "false") << "}\n";
        code = 0;
      } else if (operation == L"install" || operation == L"remove") {
        if (argc != 4 || !elevated()) throw std::runtime_error("captureAccessElevationRequired");
        if (operation == L"install") install(scheduler);
        else {
          if (auto task = scheduler.task()) { stop_task(task.Get()); check(scheduler.root->DeleteTask(Bstr(task_name()), 0)); }
          const auto directory = protected_root() / process_sid(GetCurrentProcess());
          if (fs::exists(directory)) {
            if (!no_reparse_tree(directory) || has_reparse_entries(directory)) throw std::runtime_error("captureAccessUnsafeInstallPath");
            fs::remove_all(directory);
          }
        }
        code = 0;
      } else if (operation == L"prepare" || operation == L"prepare-interactive") {
        if (elevated_capture_broker_ready()) code = 0;
        else if (registered(scheduler)) {
          VARIANT empty{}; ComPtr<IRunningTask> running;
          check(scheduler.task()->Run(empty, &running)); code = 0;
        } else if (operation == L"prepare" && can_authorize()) code = 3;
        else if (operation == L"prepare-interactive" && can_authorize()) {
          // 临时授权只启动受限采集入口，不注册任务或修改系统 UAC 设置。
          SHELLEXECUTEINFOW launch{sizeof(launch)};
          launch.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC; launch.lpVerb = L"runas";
          const auto path = broker_path().wstring(); const auto directory = fs::path(path).parent_path().wstring();
          const auto arguments = L"--capture-access broker " + process_sid(GetCurrentProcess());
          launch.lpFile = path.c_str(); launch.lpParameters = arguments.c_str();
          launch.lpDirectory = directory.c_str(); launch.nShow = SW_HIDE;
          if (!ShellExecuteExW(&launch)) code = GetLastError() == ERROR_CANCELLED ? 1223 : 1;
          else { Handle process(launch.hProcess); code = 0; }
        }
        if (code == 0) {
          bool ready = false;
          for (int attempt = 0; attempt < 100 && !(ready = elevated_capture_broker_ready()); ++attempt) Sleep(100);
          if (!ready) throw std::runtime_error("captureAccessStartupFailed");
        }
      } else if (operation == L"uninstall") {
        code = scheduler.task() ? authorize(L"remove") : 0;
      } else code = 2;
    }
  } catch (const std::exception &failure) { code = 1; std::cerr << failure.what() << '\n'; }
  CoUninitialize();
  return code;
}
