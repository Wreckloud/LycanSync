!include LogicLib.nsh
!include WordFunc.nsh
!include nsDialogs.nsh
!include "${BUILD_RESOURCES_DIR}\installer-files.nsh"

!ifndef BUILD_UNINSTALLER
  Var lycanDesktopShortcut
  Var lycanDesktopShortcutCheckbox
  Var lycanInstallStartedAt

  !macro customInstallMode
    ; 首装默认当前用户；唯一旧安装继承范围，两种范围并存时显示选择。
    ${If} $hasPerUserInstallation == "1"
    ${AndIf} $hasPerMachineInstallation == "0"
      StrCpy $isForceCurrentInstall "1"
    ${ElseIf} $hasPerUserInstallation == "0"
    ${AndIf} $hasPerMachineInstallation == "1"
      StrCpy $isForceMachineInstall "1"
    ${ElseIf} $hasPerUserInstallation == "0"
    ${AndIf} $hasPerMachineInstallation == "0"
      StrCpy $isForceCurrentInstall "1"
    ${EndIf}
  !macroend

  !macro customInit
    System::Call 'kernel32::GetTickCount() i .r0'
    StrCpy $lycanInstallStartedAt $0
    StrCpy $lycanDesktopShortcut "1"
    ; 手动与静默升级都保留用户取消或删除的快捷方式。
    SetRegView 64
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" ShortcutName
    ${If} $0 != ""
    ${AndIf} $1 != ""
    ${AndIf} ${FileExists} "$0\${APP_EXECUTABLE_FILENAME}"
      ${IfNot} ${FileExists} "$DESKTOP\$1.lnk"
        StrCpy $lycanDesktopShortcut "0"
      ${EndIf}
    ${EndIf}
  !macroend

  !macro LycanDirectoryPage
    !define MUI_DIRECTORYPAGE_TEXT_TOP "可直接使用默认位置。更新或修复请沿用原安装目录，账号设置和本地录像会保留。"
    !define MUI_DIRECTORYPAGE_TEXT_DESTINATION "安装位置"
    !define MUI_PAGE_CUSTOMFUNCTION_PRE LycanDirectoryPagePre
    !insertmacro MUI_PAGE_DIRECTORY

    Function LycanDirectoryPagePre
      ${If} ${isUpdated}
        Abort
      ${EndIf}
      !insertmacro GetDParameter $2
      ${If} $perUserInstallationFolder != ""
      ${OrIf} $perMachineInstallationFolder != ""
      ${OrIf} $2 != ""
        Return
      ${EndIf}

      System::Call 'kernel32::GetDriveTypeW(w "D:\") i .r0'
      StrCpy $1 "D:\Program Files"
      ${If} $0 != 3 ; DRIVE_FIXED
      ${OrIf} $1 == $PROGRAMFILES64
      ${OrIf} $1 == $PROGRAMFILES32
        Return
      ${EndIf}

      StrCpy $2 "D:\"
      StrCpy $4 ""
      ; 从盘根逐层排除链接，再检查最近的现有目录，不提前创建路径。
      ${Do}
        System::Call 'kernel32::GetFileAttributesW(w r2) i .r3 ?e'
        Pop $0
        ${If} $3 == -1
          ${If} $0 != 2
          ${AndIf} $0 != 3
            Return
          ${EndIf}
          ${Break}
        ${EndIf}
        IntOp $3 $3 & 0x410 ; FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT
        ${If} $3 != 16
          Return
        ${EndIf}
        StrCpy $4 $2
        ${If} $2 == "D:\"
          StrCpy $2 $1
        ${ElseIf} $2 == $1
          StrCpy $2 "$1\${APP_FILENAME}"
        ${Else}
          ${Break}
        ${EndIf}
      ${Loop}
      ${If} $4 == ""
        Return
      ${EndIf}
      ; FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY，OPEN_EXISTING，FILE_FLAG_BACKUP_SEMANTICS。
      System::Call 'kernel32::CreateFileW(w r4, i 6, i 7, p 0, i 3, i 0x02000000, p 0) p .r3'
      ${If} $3 != -1
        System::Call 'kernel32::CloseHandle(p r3)'
        StrCpy $INSTDIR "$1\${APP_FILENAME}"
      ${EndIf}
    FunctionEnd
  !macroend
!endif


!macro LycanCheckEntry NAME KIND
  ${If} ${FileExists} "$INSTDIR\${NAME}"
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR\${NAME}") i .r2'
    IntOp $2 $2 & 0x400
    ${If} $2 != 0
      MessageBox MB_OK|MB_ICONSTOP "安装路径包含文件系统链接，已停止操作。请保留 data 文件夹，并检查安装目录。" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
!macroend

!macro LycanDeleteEntry NAME KIND
  ${If} ${FileExists} "$INSTDIR\${NAME}"
  !if "${KIND}" == "directory"
    RMDir /r "$INSTDIR\${NAME}"
  !else
    Delete "$INSTDIR\${NAME}"
  !endif
  ${EndIf}
!macroend

!macro customWelcomePage
  !define MUI_PAGE_CUSTOMFUNCTION_PRE LycanWelcomePagePre
  !define MUI_WELCOMEPAGE_TEXT "单击“下一步”确认安装位置。$\r$\n$\r$\n已有 LycanSync？选择原来的位置即可更新或修复，账号设置和本地录像会保留。"
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW LycanWelcomeOptionsShow
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE LycanWelcomeOptionsLeave
  !insertmacro MUI_PAGE_WELCOME

  Function LycanWelcomePagePre
    ${If} ${isUpdated}
      Abort
    ${EndIf}
  FunctionEnd

  Function LycanWelcomeOptionsShow
    ${NSD_CreateCheckbox} 120u 110u 195u 14u "创建桌面快捷方式"
    Pop $lycanDesktopShortcutCheckbox
    ; 欢迎页正文标签较高，将选项置于其上，避免标签盖住复选框。
    System::Call 'user32::SetWindowPos(p $lycanDesktopShortcutCheckbox, p 0, i 0, i 0, i 0, i 0, i 19)'
    SetCtlColors $lycanDesktopShortcutCheckbox "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
    ${NSD_SetState} $lycanDesktopShortcutCheckbox $lycanDesktopShortcut
  FunctionEnd

  Function LycanWelcomeOptionsLeave
    ${NSD_GetState} $lycanDesktopShortcutCheckbox $lycanDesktopShortcut
  FunctionEnd
!macroend

!macro customFinishPage
  !define MUI_FINISHPAGE_RUN
  !define MUI_FINISHPAGE_RUN_FUNCTION LycanRunApplication
  !define MUI_PAGE_CUSTOMFUNCTION_PRE LycanFinishPagePre
  !insertmacro MUI_PAGE_FINISH

  Function LycanRunApplication
    StrCpy $1 ""
    ${If} ${isUpdated}
      StrCpy $1 "--updated"
    ${EndIf}
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
  FunctionEnd
  Function LycanFinishPagePre
    ${If} ${isUpdated}
      Call LycanRunApplication
      SetErrorLevel 0
      Quit
    ${EndIf}
  FunctionEnd
!macroend

!ifndef BUILD_UNINSTALLER
!include "${BUILD_RESOURCES_DIR}\installer-runtime.nsh"
Function EnsureVisualCppRuntime
  SetRegView 64
  ReadRegDWORD $0 HKLM "SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64" "Installed"
  ReadRegStr $1 HKLM "SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64" "Version"
  StrCpy $1 $1 "" 1
  ${VersionCompare} $1 "${LYCAN_BUNDLED_VC_RUNTIME_VERSION}" $2
  ${If} $0 == 1
  ${AndIf} $2 != 2
    Return
  ${EndIf}
  MessageBox MB_OKCANCEL|MB_ICONINFORMATION "这台电脑需要安装或更新 Microsoft Visual C++ 运行库。接下来 Windows 会请求管理员权限，批准微软安装程序后即可继续。" /SD IDOK IDOK +2
  Abort
  SetDetailsPrint textonly
  DetailPrint "正在安装 Microsoft Visual C++ 运行库…"
  SetDetailsPrint lastused
  InitPluginsDir
  File /oname=$PLUGINSDIR\vc_redist.x64.exe "${BUILD_RESOURCES_DIR}\vc_redist.x64.exe"
  ClearErrors
  ExecShellWait "runas" "$PLUGINSDIR\vc_redist.x64.exe" "/install /passive /norestart" SW_SHOWNORMAL
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONSTOP "运行库安装未完成，请允许微软安装程序运行后重试。" /SD IDOK
    Abort
  ${EndIf}
  ReadRegDWORD $0 HKLM "SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64" "Installed"
  ReadRegStr $1 HKLM "SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64" "Version"
  StrCpy $1 $1 "" 1
  ${VersionCompare} $1 "${LYCAN_BUNDLED_VC_RUNTIME_VERSION}" $2
  ${If} $0 != 1
  ${OrIf} $2 == 2
    MessageBox MB_OK|MB_ICONSTOP "未检测到所需运行库，安装未完成。请查看微软安装程序的提示后重试。" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

Function CleanInstallationPayloads
  SetDetailsPrint textonly
  DetailPrint "正在清理安装临时文件…"
  SetOutPath "$INSTDIR"
  ClearErrors
  ${If} ${FileExists} "$PLUGINSDIR\vc_redist.x64.exe"
    Delete "$PLUGINSDIR\vc_redist.x64.exe"
  ${EndIf}
  !ifdef COMPRESSION_METHOD
    ${If} ${FileExists} "$PLUGINSDIR\app-64.${COMPRESSION_METHOD}"
      Delete "$PLUGINSDIR\app-64.${COMPRESSION_METHOD}"
    ${EndIf}
  !endif
  ClearErrors
  SetDetailsPrint lastused
FunctionEnd
!endif

!macro customInstall
  WriteRegStr HKCU "Software\Classes\lycansync" "" "URL:LycanSync"
  WriteRegStr HKCU "Software\Classes\lycansync" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\lycansync\shell\open\command" "" '$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\" $\"%1$\"'
  Call FinishApplicationReplacement
  Call CleanInstallationPayloads
  ${If} ${isUpdated}
    System::Call 'kernel32::GetTickCount() i .r0'
    IntOp $0 $0 - $lycanInstallStartedAt
    CreateDirectory "$INSTDIR\data\updater"
    WriteINIStr "$INSTDIR\data\updater\last-install.ini" "update" "version" "${VERSION}"
    WriteINIStr "$INSTDIR\data\updater\last-install.ini" "update" "durationMs" "$0"
    ; 计时写入不影响已经完成的程序安装。
    ClearErrors
  ${EndIf}
!macroend

!macro customRemoveFiles
  ${If} ${FileExists} "$INSTDIR\resources\obs-capture\bin\64bit\lycansync-obs-capture-host.exe"
    ExecWait '"$INSTDIR\resources\obs-capture\bin\64bit\lycansync-obs-capture-host.exe" --capture-access uninstall' $0
    ${If} $0 != 0
      MessageBox MB_OK|MB_ICONSTOP "管理员游戏兼容授权未能移除，卸载已停止。请在设置中关闭该功能后重试。" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  ; 永远不递归清理安装根目录；data 内的凭据、配置和正在运行的更新包不属于程序文件。
  !insertmacro LycanApplicationEntries LycanCheckEntry
  ClearErrors
  !insertmacro LycanApplicationEntries LycanDeleteEntry
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONSTOP "部分程序文件仍被占用，卸载未完成。请完全退出 LycanSync 后重试；账号和设置所在的 data 文件夹已保留。" /SD IDOK
    Abort
  ${EndIf}
  ReadRegStr $0 HKCU "Software\Classes\lycansync\shell\open\command" ""
  ${If} $0 == '$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\" $\"%1$\"'
    DeleteRegKey HKCU "Software\Classes\lycansync"
  ${EndIf}
  SetOutPath $TEMP
  RMDir "$INSTDIR"
!macroend
