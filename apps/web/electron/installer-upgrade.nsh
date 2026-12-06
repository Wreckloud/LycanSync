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
    RMDir /r "$lycanBackupRoot"
  ${Else}
    MessageBox MB_OK|MB_ICONSTOP "无法恢复程序文件：$lycanReplacementFailure。请完全退出 LycanSync 后重试。请保留 data 和升级备份。" /SD IDOK
  ${EndIf}
FunctionEnd

Function PreserveUnknownReplacementBackup
  ; 无法识别的备份不参与回退或自动删除，只在用户确认后移开。
  !insertmacro LycanCheckEntry ".lycan-repair-backup" directory
  ${If} ${FileExists} "$INSTDIR\.lycan-repair-backup"
    MessageBox MB_OK|MB_ICONSTOP "此目录已有一份保留的修复备份。请先把 .lycan-repair-backup 移到安全位置，再重试。请保留 data。" /SD IDOK
    Abort
  ${EndIf}
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "上次升级未完成。是否修复安装？修复会重新安装程序，保留账号设置、录像和旧备份。" /SD IDNO IDYES +2
  Abort
  ClearErrors
  Rename "$lycanBackupRoot" "$INSTDIR\.lycan-repair-backup"
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONSTOP "无法移开旧升级备份。请关闭打开该目录的程序，确认目录可写后重试。" /SD IDOK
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
    FileOpen $1 "$lycanBackupRoot\state" r
    FileRead $1 $0
    FileClose $1
    ${If} ${Errors}
      StrCpy $0 ""
    ${EndIf}
    ${If} $0 == "committed"
      SetOutPath "$INSTDIR"
      RMDir /r "$lycanBackupRoot"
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
      MessageBox MB_OK|MB_ICONSTOP "上次升级的备份仍无法处理。请关闭 LycanSync 并确认安装目录可写后重试。请保留 data 和升级备份。" /SD IDOK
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
    SetOutPath "$INSTDIR"
    RMDir /r "$lycanBackupRoot"
    ${If} ${FileExists} "$lycanBackupRoot"
      MessageBox MB_OK|MB_ICONEXCLAMATION "新版已安装，但旧版备份未能清理。请保留 data 文件夹，并在下次升级前处理 .lycan-update-backup。" /SD IDOK
    ${EndIf}
    SetDetailsPrint lastused
  ${EndIf}
FunctionEnd

Function .onInstFailed
  Call RestoreApplicationReplacement
FunctionEnd

Function .onGUIEnd
  Call RestoreApplicationReplacement
FunctionEnd
