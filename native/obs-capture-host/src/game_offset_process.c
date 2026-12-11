#include <windows.h>
#include <util/bmem.h>
#include <util/dstr.h>
#include <util/platform.h>

bool lycansync_read_graphics_offsets(const char *path, struct dstr *output)
{
  const DWORD timeout_ms = 5000;
  // 官方助手只输出一小段 INI。进程退出后再读，异常输出塞满管道也会按时回收。
  char data[4096];
  SECURITY_ATTRIBUTES inherit = {sizeof(inherit), NULL, TRUE};
  HANDLE job = NULL, reader = NULL, writer = NULL, discard = INVALID_HANDLE_VALUE;
  PROCESS_INFORMATION child = {0};
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  STARTUPINFOEXW startup = {0};
  wchar_t *executable = NULL;
  DWORD size = 0, read = 0, exit_code = 0;
  bool success = false;

  if (!path || !os_utf8_to_wcs_ptr(path, 0, &executable))
    goto done;
  job = CreateJobObjectW(NULL, NULL);
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) ||
      !CreatePipe(&reader, &writer, &inherit, sizeof(data)))
    goto done;
  discard = CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                       &inherit, OPEN_EXISTING, 0, NULL);
  if (discard == INVALID_HANDLE_VALUE)
    goto done;

  startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = discard;
  startup.StartupInfo.hStdOutput = writer;
  startup.StartupInfo.hStdError = discard;
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(NULL, 2, 0, &bytes);
  if (!bytes)
    goto done;
  startup.lpAttributeList = bmalloc(bytes);
  if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 2, 0, &bytes))
    goto done;
  HANDLE inherited[] = {writer, discard};
  // 创建时即把助手放进宿主拥有的作业，宿主被强制退出时也能回收助手。
  const bool launched = UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                          &job, sizeof(job), NULL, NULL) &&
                        UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                          inherited, sizeof(inherited), NULL, NULL) &&
                        CreateProcessW(executable, NULL, NULL, NULL, TRUE, CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                          NULL, NULL, &startup.StartupInfo, &child);
  DeleteProcThreadAttributeList(startup.lpAttributeList);
  if (!launched)
    goto done;
  CloseHandle(writer);
  writer = NULL;
  if (WaitForSingleObject(child.hProcess, timeout_ms) != WAIT_OBJECT_0 ||
      !GetExitCodeProcess(child.hProcess, &exit_code) || exit_code != 0 ||
      !PeekNamedPipe(reader, NULL, 0, NULL, &size, NULL) || !size || size > sizeof(data) ||
      !ReadFile(reader, data, size, &read, NULL) || read != size)
    goto done;

  dstr_ncopy(output, data, read);
  success = true;

done:
  if (job) CloseHandle(job);
  if (child.hThread) CloseHandle(child.hThread);
  if (child.hProcess) CloseHandle(child.hProcess);
  if (reader) CloseHandle(reader);
  if (writer) CloseHandle(writer);
  if (discard != INVALID_HANDLE_VALUE) CloseHandle(discard);
  bfree(startup.lpAttributeList);
  bfree(executable);
  return success;
}
