; 只替换程序清单；不执行历史卸载器，不移动 data 或从中运行的安装包。

!macro LycanRejectProtectedDirectory ROOT
  GetFullPathName $1 "${ROOT}"
  StrCpy $1 "$1\"
  StrLen $2 $1
  StrCpy $3 $0 $2
  ${If} $3 == $1
    MessageBox MB_OK|MB_ICONSTOP "LycanSync 将数据保存在安装目录内，不能安装到 Program Files 或 Windows 等系统目录。请选择当前用户可写的目录，例如 D:\Programs\LycanSync。已有 data 请保留，不要删除。" /SD IDOK
    Abort
  ${EndIf}
!macroend

Function EnsureUserInstallLocation
  ; 首次安装的目标可能尚不存在，NSIS 的 GetFullPathName 会返回空路径。
  System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR", i ${NSIS_MAX_STRLEN}, w .r0, p 0) i .r4'
  ${If} $4 = 0
  ${OrIf} $4 >= ${NSIS_MAX_STRLEN}
    MessageBox MB_OK|MB_ICONSTOP "无法确认安装路径。请选择有效的安装目录。" /SD IDOK
    Abort
  ${EndIf}
  StrCpy $0 "$0\"
  !insertmacro LycanRejectProtectedDirectory "$PROGRAMFILES64"
  !insertmacro LycanRejectProtectedDirectory "$PROGRAMFILES32"
  !insertmacro LycanRejectProtectedDirectory "$WINDIR"
FunctionEnd

Var lycanReplacementPrepared
Var lycanReplacementPending
Var lycanReplacementFailure
Var lycanBackupRoot

Function WriteReplacementState
  ClearErrors
  ; 在同一目录写完新状态再替换，写入失败时旧状态仍可用于下一次恢复。
  GetTempFileName $2 "$lycanBackupRoot"
  ${IfNot} ${Errors}
    FileOpen $1 "$2" w
    ${IfNot} ${Errors}
      FileWrite $1 "$0"
      FileClose $1
      ${IfNot} ${Errors}
        System::Call 'kernel32::MoveFileExW(w r2, w "$lycanBackupRoot\state", i 1) i .r3'
        ${If} $3 != 0
          Return
        ${EndIf}
      ${EndIf}
    ${EndIf}
    Delete "$2"
  ${EndIf}
  MessageBox MB_OK|MB_ICONSTOP "无法保存升级恢复信息，升级已停止。请保留 data 和 .lycan-update-backup 文件夹。" /SD IDOK
  Abort
FunctionEnd

!macro LycanStageEntry NAME KIND
  ${If} $lycanReplacementFailure == ""
  ${AndIf} ${FileExists} "$INSTDIR\${NAME}"
    ClearErrors
    Rename "$INSTDIR\${NAME}" "$lycanBackupRoot\${NAME}"
    ${If} ${Errors}
      StrCpy $lycanReplacementFailure "${NAME}"
    ${EndIf}
  ${EndIf}
!macroend

!macro LycanRestoreEntry NAME KIND
  ${If} ${FileExists} "$lycanBackupRoot\${NAME}"
    ClearErrors
    !insertmacro LycanDeleteEntry "${NAME}" ${KIND}
    ${If} ${Errors}
      StrCpy $lycanReplacementFailure "${NAME}"
    ${Else}
      ; 保留原暂存到全部恢复成功，重复恢复不能误删上次已还原的文件。
      CopyFiles /SILENT "$lycanBackupRoot\${NAME}" "$INSTDIR"
      ${If} ${Errors}
        StrCpy $lycanReplacementFailure "${NAME}"
      ${EndIf}
    ${EndIf}
  ${ElseIf} $lycanReplacementPrepared == "1"
    ClearErrors
    !insertmacro LycanDeleteEntry "${NAME}" ${KIND}
    ${If} ${Errors}
      StrCpy $lycanReplacementFailure "${NAME}"
    ${EndIf}
  ${EndIf}
!macroend

; 当前 NSIS 的 RMDir /r 会跟随目录链接。逐层检查 $0，遇到链接或占用就留下目录。
Function RemoveBackupDirectory
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r3'
  IntOp $3 $3 & 0x410
  ${If} $3 != 16
    Return
  ${EndIf}
  FindFirst $1 $2 "$0\*"
  ${DoWhile} $2 != ""
    ${If} $2 != "."
    ${AndIf} $2 != ".."
      ; 截断后的路径可能指向同名的其他文件，或再次指向父目录。
      StrLen $3 "$0\$2"
      IntOp $3 $3 + 1
      ${If} $3 >= ${NSIS_MAX_STRLEN}
        ${Break}
      ${EndIf}
      System::Call 'kernel32::GetFileAttributesW(w "$0\$2") i .r3'
      IntOp $3 $3 & 0x410
      ${If} $3 == 16
        Push $0
        Push $1
        StrCpy $0 "$0\$2"
        Call RemoveBackupDirectory
        Pop $1
        Pop $0
      ${ElseIf} $3 == 0
        Delete "$0\$2"
      ${EndIf}
    ${EndIf}
    FindNext $1 $2
  ${Loop}
  FindClose $1
  RMDir "$0"
FunctionEnd

!macro LycanCleanBackupEntry NAME KIND
  StrCpy $0 "$lycanBackupRoot\${NAME}"
  ${If} ${FileExists} "$0"
    !if "${KIND}" == "directory"
      Call RemoveBackupDirectory
    !else
      Delete "$0"
    !endif
    ${If} ${FileExists} "$0"
      Return
    ${EndIf}
  ${EndIf}
!macroend

Function CleanCommittedBackup
  SetOutPath "$INSTDIR"
  ClearErrors
  ; 只清理程序清单。文件仍被占用时保留 committed，下次只需继续清理。
  !insertmacro LycanApplicationEntries LycanCleanBackupEntry
  Delete "$lycanBackupRoot\state"
  ; 文件刚释放时 Windows 仍可能短暂占用目录。只重试移除空目录，不递归删除。
  RMDir "$lycanBackupRoot"
  ${If} ${FileExists} "$lycanBackupRoot"
    Sleep 100
    RMDir "$lycanBackupRoot"
  ${EndIf}
FunctionEnd

Function RestoreApplicationReplacement
  ${If} $lycanReplacementPending != "1"
    Return
  ${EndIf}
  StrCpy $lycanReplacementFailure ""
  !insertmacro LycanApplicationEntries LycanRestoreEntry
  SetOutPath "$INSTDIR"
  ${If} $lycanReplacementFailure == ""
    StrCpy $lycanReplacementPending "0"
    ; 回退已完成，清理失败后也只能重试清理，不能再用部分备份回退。
    StrCpy $0 "committed"
    Call WriteReplacementState
    Call CleanCommittedBackup
  ${Else}
    MessageBox MB_OK|MB_ICONSTOP "无法恢复程序文件：$lycanReplacementFailure。请完全退出 LycanSync 后重试。请保留 data 和升级备份。" /SD IDOK
  ${EndIf}
FunctionEnd

!macro LycanMatchProgramFile NAME KIND
  !if "${KIND}" == "file"
    ${If} $2 == "${NAME}"
      StrCpy $3 "known"
    ${EndIf}
  !endif
!macroend

!macro LycanRemoveRepairFile NAME KIND
  !if "${KIND}" == "file"
    Delete "$INSTDIR\.lycan-repair-backup\${NAME}"
  !endif
!macroend

Function RemovePreviousRepairBackup
  ; 只有清单内的普通程序文件可以直接替换。旧备份里的目录可能混有用户文件。
  FindFirst $1 $2 "$INSTDIR\.lycan-repair-backup\*"
  ${DoWhile} $2 != ""
    ${If} $2 != "."
    ${AndIf} $2 != ".."
      System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\.lycan-repair-backup\$2") i .r3'
      IntOp $3 $3 & 0x410
      ${If} $3 == 0
        !insertmacro LycanApplicationEntries LycanMatchProgramFile
      ${EndIf}
      ${If} $3 != "known"
        FindClose $1
        MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "继续更新会删除旧备份里的所有文件。账号、设置和录像会保留。是否继续？" /SD IDNO IDYES +2
        Abort
        StrCpy $0 "$INSTDIR\.lycan-repair-backup"
        Call RemoveBackupDirectory
        Return
      ${EndIf}
    ${EndIf}
    FindNext $1 $2
  ${Loop}
  FindClose $1
  ; 未经确认只删清单文件，即使枚举中断或目录内容发生变化也不递归删除。
  !insertmacro LycanApplicationEntries LycanRemoveRepairFile
  RMDir "$INSTDIR\.lycan-repair-backup"
FunctionEnd

Function PreserveUnknownReplacementBackup
  !insertmacro LycanCheckEntry ".lycan-repair-backup" directory
  ${If} ${FileExists} "$INSTDIR\.lycan-repair-backup"
    Call RemovePreviousRepairBackup
  ${EndIf}
  ClearErrors
  Rename "$lycanBackupRoot" "$INSTDIR\.lycan-repair-backup"
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONSTOP "更新已停止，无法保留上次更新的文件。请完全退出 LycanSync 后重试。" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Function PrepareApplicationReplacement
  Call EnsureUserInstallLocation
  ${If} $lycanReplacementPrepared == "1"
    ClearErrors
    StrCpy $R0 0
    Return
  ${EndIf}
  ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $0 == ""
    ReadRegStr $0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
    ${If} $0 != ""
      !insertmacro GetInQuotes $0 "$0"
      Push $0
      Call GetFileParent
      Pop $0
    ${EndIf}
  ${EndIf}
  ${If} $0 != ""
    GetFullPathName $0 "$0"
    GetFullPathName $1 "$INSTDIR"
    ${If} $0 != $1
      MessageBox MB_OK|MB_ICONSTOP "已有安装，请选择原安装目录升级。迁移目录前请先备份 data。" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  Push $INSTDIR
  Call GetFileParent
  Pop $1
  ${If} $1 == ""
    Abort
  ${EndIf}
  GetFullPathName $2 "$INSTDIR"
  GetFullPathName $3 "$INSTDIR\.."
  ${If} $2 == $3
    Abort
  ${EndIf}
  Call EnsureVisualCppRuntime
  !insertmacro LycanApplicationEntries LycanCheckEntry
  StrCpy $lycanBackupRoot "$INSTDIR\.lycan-update-backup"
  ; 备份也必须是本安装的普通目录，不能沿链接读取或清理其他位置。
  !insertmacro LycanCheckEntry ".lycan-update-backup" directory
  ${If} ${FileExists} "$lycanBackupRoot"
    ClearErrors
    StrCpy $0 ""
    ${If} ${FileExists} "$lycanBackupRoot\state"
      !insertmacro LycanCheckEntry ".lycan-update-backup\state" file
      FileOpen $1 "$lycanBackupRoot\state" r
      ${If} ${Errors}
        MessageBox MB_OK|MB_ICONSTOP "无法读取上次更新的记录，更新已停止。请完全退出 LycanSync 后重试。" /SD IDOK
        Abort
      ${EndIf}
      FileRead $1 $0
      FileClose $1
    ${EndIf}
    ${If} $0 == "committed"
      Call CleanCommittedBackup
    ${ElseIf} $0 == "preparing"
    ${OrIf} $0 == "staged"
      StrCpy $lycanReplacementPending "1"
      StrCpy $lycanReplacementPrepared "0"
      ${If} $0 == "staged"
        StrCpy $lycanReplacementPrepared "1"
      ${EndIf}
      Call RestoreApplicationReplacement
    ${Else}
      ; 清理可能只剩空壳。只尝试移除空目录，有内容时仍走保留备份的修复流程。
      SetOutPath "$INSTDIR"
      RMDir "$lycanBackupRoot"
      ${If} ${FileExists} "$lycanBackupRoot"
        Call PreserveUnknownReplacementBackup
      ${EndIf}
    ${EndIf}
    ${If} ${FileExists} "$lycanBackupRoot"
      MessageBox MB_OK|MB_ICONSTOP "更新已停止，无法清理上次更新的文件。请完全退出 LycanSync 后重试。" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  ClearErrors
  CreateDirectory "$lycanBackupRoot"
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONSTOP "无法准备升级文件，旧程序尚未替换。请检查目录权限和磁盘空间。" /SD IDOK
    Abort
  ${EndIf}
  SetErrorLevel 2
  StrCpy $0 "preparing"
  Call WriteReplacementState
  StrCpy $lycanReplacementPrepared "0"
  StrCpy $lycanReplacementPending "1"
  StrCpy $lycanReplacementFailure ""
  !insertmacro LycanApplicationEntries LycanStageEntry
  ${If} $lycanReplacementFailure != ""
    DetailPrint "程序文件仍被占用：$lycanReplacementFailure"
    Call RestoreApplicationReplacement
    MessageBox MB_OK|MB_ICONSTOP "程序文件仍被占用或无法移动，升级已停止。请完全退出 LycanSync 后重试，不要删除 data 文件夹。" /SD IDOK
    Abort
  ${EndIf}
  StrCpy $0 "staged"
  Call WriteReplacementState
  StrCpy $lycanReplacementPrepared "1"
  ClearErrors
  StrCpy $R0 0
FunctionEnd

Function FinishApplicationReplacement
  StrCpy $0 "committed"
  Call WriteReplacementState
  StrCpy $lycanReplacementPending "0"
  SetErrorLevel 0
  ${If} $lycanReplacementPrepared == "1"
    SetDetailsPrint textonly
    DetailPrint "正在清理旧程序暂存…"
    Call CleanCommittedBackup
    ; 新版已可用，残留暂存留到下次安装时自动重试。
    ClearErrors
    SetDetailsPrint lastused
  ${EndIf}
FunctionEnd

Function .onInstFailed
  Call RestoreApplicationReplacement
FunctionEnd

Function .onGUIEnd
  Call RestoreApplicationReplacement
FunctionEnd
