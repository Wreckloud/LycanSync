const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } = require('node:fs');
const { join, parse, resolve } = require('node:path');
const { test } = require('node:test');
const { prepareInstallerFiles, upgradeInstallerScript, upgradeInstallerPayload } = require('./build-nsis.cjs');

const root = resolve(__dirname, '../../..');
mkdirSync(join(root, 'release/diagnostics'), { recursive: true });
const templates = resolve(require.resolve('app-builder-lib/package.json'), '../templates/nsis');
const utilities = readFileSync(join(templates, 'include/installUtil.nsh'), 'utf8');

test('真实 NSIS 隔离安装：继承唯一旧安装范围，升级、回退及卸载均保留 data', { skip: process.platform !== 'win32' }, () => {
  const directory = mkdtempSync(join(root, 'release/diagnostics/installer-regression-'));
  const nsisDirectory = join(root, 'release/build-cache/nsis-3.0.4.1');
  assert.ok(existsSync(nsisDirectory), '请先完成桌面打包以准备固定 NSIS 缓存，再运行隔离安装回归。');
  const toolset = join(nsisDirectory, readdirSync(nsisDirectory).find(name => name.startsWith('nsis-3.0.4.1-')));
  const compiler = join(toolset, 'Bin/makensis.exe');
  const empty = join(directory, 'empty'); mkdirSync(empty);
  prepareInstallerFiles(empty, directory);
  function run(executable, args, options = {}) {
    const result = spawnSync(executable, args, { windowsHide: true, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, NSISDIR: toolset }, ...options });
    if (result.error) throw result.error;
    return result;
  }
  // 执行实际宏及固定构建器的接入条件，不写注册表或触碰真实安装。
  const installerSource = readFileSync(join(__dirname, 'installer.nsh'), 'utf8');
  const modeMacro = installerSource.match(/^  !macro customInstallMode\r?\n[\s\S]*?^  !macroend/m)?.[0];
  const modeUi = readFileSync(join(templates, 'multiUserUi.nsh'), 'utf8');
  const modeHook = modeUi.match(/!ifmacrodef customInstallmode\r?\n\s*!insertmacro customInstallMode\r?\n\s*!endif/)?.[0];
  assert.ok(modeMacro && modeHook, '固定 NSIS 安装范围接入点已变化');
  const modeExecutable = join(directory, 'install-mode.exe');
  const modeResults = join(directory, 'install-mode.txt');
  const modeSource = join(directory, 'install-mode.nsi');
  writeFileSync(modeSource, `Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "${modeExecutable}"
!include LogicLib.nsh
Var hasPerUserInstallation
Var hasPerMachineInstallation
Var isForceCurrentInstall
Var isForceMachineInstall
${modeMacro}
Section
  FileOpen $0 "${modeResults}" w
${[[0, 0], [1, 0], [0, 1], [1, 1]].map(([user, machine]) => `
  StrCpy $hasPerUserInstallation "${user}"
  StrCpy $hasPerMachineInstallation "${machine}"
  StrCpy $isForceCurrentInstall "0"
  StrCpy $isForceMachineInstall "0"
  ${modeHook}
  FileWrite $0 "$isForceCurrentInstall,$isForceMachineInstall$\\r$\\n"
`).join('')}
  FileClose $0
SectionEnd
`);
  const modeBuild = run(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', modeSource]);
  assert.equal(modeBuild.status, 0, modeBuild.stdout + modeBuild.stderr);
  assert.equal(run(modeExecutable, []).status, 0);
  assert.equal(readFileSync(modeResults, 'utf8').replaceAll('\r\n', '\n'), '1,0\n1,0\n0,1\n0,0\n');

  // 执行正式静默分支，仅把真正提权替换为记录；不触发 UAC 或写系统安装记录。
  const patchedScript = upgradeInstallerScript(readFileSync(join(templates, 'installer.nsi'), 'utf8'));
  const elevationBranch = patchedScript.slice(patchedScript.indexOf('    # If we\'re running a silent upgrade'),
    patchedScript.indexOf('    !include "${BUILD_RESOURCES_DIR}\\installer-section.nsh"'))
    .replaceAll('${UAC_IsAdmin}', '${Errors}');
  assert.ok(elevationBranch.includes('!insertmacro UAC_RunElevated'));
  const payload = upgradeInstallerPayload(readFileSync(join(templates, 'include/installer.nsh'), 'utf8'));
  const cacheCopy = payload.match(/^\s*!insertmacro copyFile "\$EXEPATH"[^\r\n]*\r?\n\s*\$\{IfNot\} \$\{Errors\}[\s\S]*?\$\{EndIf\}/m)?.[0];
  const copyMacro = utilities.match(/^!macro copyFile FROM TO\r?\n[\s\S]*?^!macroend/m)?.[0];
  assert.ok(cacheCopy && copyMacro);
  const resources = join(root, 'release/build-cache/nsis-resources-3.4.1');
  const plugins = join(resources, readdirSync(resources).find(name => name.startsWith('nsis-resources-3.4.1-')), 'plugins/x86-unicode');
  const testDrive = join(directory, 'default-drive');
  const programFiles = join(testDrive, 'Program Files');
  const preferredPath = join(programFiles, 'LycanSync');
  const systemDefault = join(directory, 'windows-default');
  const directoryExecutable = join(directory, 'install-directory.exe');
  const directoryResults = join(directory, 'install-directory.txt');
  const directoryScript = join(directory, 'install-directory.nsi');
  const directoryCheck = installerSource.match(/^    Function LycanDirectoryPagePre\r?\n[\s\S]*?^    FunctionEnd/m)?.[0];
  const getDParameter = readFileSync(join(templates, 'multiUser.nsh'), 'utf8')
    .match(/^!macro GetDParameter outVar\r?\n[\s\S]*?^!macroend/m)?.[0];
  assert.ok(directoryCheck && getDParameter, '固定 NSIS 安装目录接入点已变化');
  const scopedDirectoryCheck = directoryCheck.replace('${isUpdated}', '$9 == "1"')
    .replaceAll('"D:\\Program Files"', `"${programFiles}"`)
    .replaceAll('"D:\\"', `"${testDrive}"`)
    .replace(/GetDriveTypeW\(w "[^"]+"\)/, () => `GetDriveTypeW(w "${parse(directory).root}")`);
  writeFileSync(directoryScript, [
    'Unicode true', 'RequestExecutionLevel user', 'SilentInstall silent', `OutFile "${directoryExecutable}"`,
    '!include LogicLib.nsh', '!include FileFunc.nsh', `!addplugindir "${plugins}"`,
    `!include "${join(templates, 'include/StdUtils.nsh')}"`, '!define APP_FILENAME "LycanSync"',
    'Var perUserInstallationFolder', 'Var perMachineInstallationFolder', getDParameter, scopedDirectoryCheck,
    'Section', `  StrCpy $INSTDIR "${systemDefault}"`, '  !insertmacro GetDParameter $R0',
    '  ${If} $R0 != ""', '    StrCpy $INSTDIR $R0', '  ${EndIf}',
    '  ${GetParameters} $R0', '  ${GetOptions} $R0 "/user=" $perUserInstallationFolder',
    '  ${GetOptions} $R0 "/machine=" $perMachineInstallationFolder',
    '  Call LycanDirectoryPagePre', `  FileOpen $0 "${directoryResults}" w`,
    '  FileWriteUTF16LE $0 "$INSTDIR"', '  FileClose $0', 'SectionEnd',
  ].join('\r\n'));
  const directoryBuild = run(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', directoryScript]);
  assert.equal(directoryBuild.status, 0, directoryBuild.stdout + directoryBuild.stderr);
  function assertInstallDir(expected, args = []) {
    const result = run(directoryExecutable, args);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(directoryResults, 'utf16le'), expected);
  }
  assertInstallDir(systemDefault);
  mkdirSync(testDrive);
  assertInstallDir(preferredPath);
  assert.ok(!existsSync(programFiles), '预填路径时不能创建目录');
  mkdirSync(programFiles);
  assertInstallDir(preferredPath);
  assertInstallDir(systemDefault, ['/user=existing']);
  assertInstallDir(systemDefault, ['/machine=existing']);
  const override = join(directory, '自选安装目录');
  assertInstallDir(override, [`/D=${override}`]);
  mkdirSync(systemDefault);
  symlinkSync(systemDefault, preferredPath, 'junction');
  assertInstallDir(systemDefault);

  const scopeExecutable = join(directory, 'silent-scope.exe');
  const scopeResults = join(directory, 'silent-scope.txt');
  const scopeSource = join(directory, 'silent-scope.nsi');
  writeFileSync(scopeSource, `Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "${scopeExecutable}"
!include LogicLib.nsh
!include FileFunc.nsh
!addplugindir "${plugins}"
!include "${join(templates, 'include/StdUtils.nsh')}"
!define APP_INSTALLER_STORE_FILE "@lycan-syncweb-updater\\installer.exe"
Var installMode
Var hasPerMachineInstallation
!macro UAC_RunElevated
  FileWrite $9 "elevated"
  FileClose $9
  StrCpy $0 0
  SetErrorLevel 0
!macroend
!macro setInstallModePerAllUsers
  FileWrite $9 "all-users"
!macroend
${copyMacro}
Section
  StrCpy $INSTDIR "${directory}"
  ${cacheCopy}
  \${GetParameters} $R0
  \${GetOptions} $R0 "/scope=" $installMode
  \${GetOptions} $R0 "/machine=" $hasPerMachineInstallation
  FileOpen $9 "${scopeResults}" w
  ClearErrors
${elevationBranch}
  FileWrite $9 "current-user"
  FileClose $9
SectionEnd
`);
  const scopeBuild = run(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', scopeSource]);
  assert.equal(scopeBuild.status, 0, scopeBuild.stdout + scopeBuild.stderr);
  for (const [scope, machine, expected] of [
    ['CurrentUser', '0', 'current-user'], ['CurrentUser', '1', 'current-user'], ['all', '1', 'elevated'],
  ]) {
    const cacheDirectory = join(directory, 'data/updater/@lycan-syncweb-updater');
    mkdirSync(cacheDirectory, { recursive: true });
    writeFileSync(join(cacheDirectory, 'current.blockmap'), 'stale-blockmap');
    assert.equal(run(scopeExecutable, [`/scope=${scope}`, `/machine=${machine}`]).status, 0);
    assert.equal(readFileSync(scopeResults, 'utf8'), expected);
    assert.deepEqual(readFileSync(join(directory, 'data/updater/@lycan-syncweb-updater/installer.exe')),
      readFileSync(scopeExecutable), '已安装版本必须可作为更新器下一轮差量下载的基底');
    assert.ok(!existsSync(join(cacheDirectory, 'current.blockmap')), '手动安装不能沿用其他版本的块表');
  }

  const protectedDirectoryReached = join(directory, 'protected-directory-reached.txt');
  const fixtureExe = `LycanSync-${parse(directory).base}.exe`;
  const restarted = join(directory, 'restarted.txt');
  function compileFixtureApp(name, section) {
    const executable = join(directory, `${name}.exe`);
    const source = join(directory, `${name}.nsi`);
    writeFileSync(source, ['Unicode true', 'RequestExecutionLevel user', 'SilentInstall silent',
      `OutFile "${executable}"`, '!include FileFunc.nsh', 'Section', section, 'SectionEnd'].join('\n'));
    const result = run(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', source]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return executable;
  }
  const waitingApp = compileFixtureApp('waiting', 'Sleep 90000');
  const updatedApp = compileFixtureApp('updated', `\${GetParameters} $1\nFileOpen $0 "${restarted}" w\nFileWrite $0 "$1"\nFileClose $0`);
  function compile(mode) {
    const executable = join(directory, `${mode}.exe`);
    let replacement = join(__dirname, 'installer-upgrade.nsh');
    if (mode === 'repair') {
      const source = readFileSync(replacement, 'utf8');
      const prompt = /^ +MessageBox MB_YESNO\|MB_ICONQUESTION\|MB_DEFBUTTON2 .* \/SD IDNO IDYES \+2\r?$/m;
      assert.match(source, prompt);
      replacement = join(directory, 'confirmed-repair.nsh');
      writeFileSync(replacement, source.replace(prompt, '  Goto +2'));
    }
    const script = `Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "${executable}"
!define BUILD_UNINSTALLER
!define BUILD_RESOURCES_DIR "${directory}"
!define APP_EXECUTABLE_FILENAME "${mode === 'running' ? fixtureExe : 'LycanSync.exe'}"
!define INSTALL_REGISTRY_KEY "Software\\LycanSyncInstallerRegressionNeverRegistered"
!define UNINSTALL_REGISTRY_KEY "Software\\LycanSyncInstallerRegressionNeverRegistered"
!include "${join(__dirname, 'installer.nsh')}"
!include "${join(directory, 'installer-util.nsh')}"
!include "${replacement}"
Function EnsureVisualCppRuntime
FunctionEnd
${mode === 'running' ? `!undef BUILD_UNINSTALLER
!addincludedir "${join(templates, 'include')}"
!include "${join(directory, 'installer-process-check.nsh')}"
!define isUpdated '1 == 1'
LangString appRunning 1033 "running"
LangString appClosing 1033 "closing"
LangString appCannotBeClosed 1033 "busy"` : ''}
Section
${mode === 'protected' ? `  StrCpy $INSTDIR "$PROGRAMFILES64\\LycanSync"
  Call EnsureUserInstallLocation
  FileOpen $0 "${protectedDirectoryReached}" w
  FileClose $0
  Return` : ''}
  SetOutPath $INSTDIR
${mode === 'running' ? '  !insertmacro CHECK_APP_RUNNING' : ''}
${mode === 'uninstall' ? '  !insertmacro customRemoveFiles' : `  !insertmacro uninstallOldVersion SHELL_CONTEXT
  !insertmacro handleUninstallResult SHELL_CONTEXT
  FileOpen $0 "$INSTDIR\\LycanSync.exe" w
  FileWrite $0 "new-application"
  FileClose $0
  FileOpen $0 "$INSTDIR\\version" w
  FileWrite $0 "new-version"
  FileClose $0
  CreateDirectory "$INSTDIR\\resources"
  FileOpen $0 "$INSTDIR\\resources\\new-package.txt" w
  FileWrite $0 "new-package"
  FileClose $0
${mode === 'running' ? `  File /oname=${fixtureExe} "${updatedApp}"` : ''}
${mode === 'abort' ? '  Abort' : mode === 'quit' ? '  SetErrorLevel 2\n  Quit' : '  Call FinishApplicationReplacement'}
${mode === 'running' ? `  ExecWait '"$INSTDIR\\${fixtureExe}" --updated' $0
  SetErrorLevel $0` : ''}`}
SectionEnd
`;
    const source = join(directory, `${mode}.nsi`); writeFileSync(source, script);
    const result = run(compiler, ['/V2', '/INPUTCHARSET', 'UTF8', source]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return executable;
  }
  run(compile('protected'), []);
  assert.ok(!existsSync(protectedDirectoryReached), '系统目录必须在文件操作前拒绝');
  const upgrade = compile('upgrade'); const abort = compile('abort'); const quit = compile('quit'); const uninstall = compile('uninstall');
  function fixture(name, installer) {
    const path = join(directory, name); mkdirSync(join(path, 'resources'), { recursive: true });
    mkdirSync(join(path, 'locales'));
    mkdirSync(join(path, 'data/updater/pending'), { recursive: true });
    writeFileSync(join(path, 'LycanSync.exe'), 'old-application');
    writeFileSync(join(path, 'ffmpeg.dll'), 'old-library');
    writeFileSync(join(path, 'Uninstall LycanSync.exe'), 'legacy-uninstaller-must-not-run');
    writeFileSync(join(path, 'resources/old-package.txt'), 'old-package');
    writeFileSync(join(path, 'data/session.bin'), 'synthetic-credential');
    writeFileSync(join(path, 'data/Local State'), 'synthetic-key');
    writeFileSync(join(path, 'user-note.txt'), 'not-owned');
    cpSync(installer, join(path, 'data/updater/pending/installer.exe'));
    return path;
  }
  const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  function dataHashes(path) {
    return Object.fromEntries(['data/session.bin', 'data/Local State', 'data/updater/pending/installer.exe', 'user-note.txt']
      .map(name => [name, digest(join(path, name))]));
  }
  // 使用唯一进程名和独立目录；检测宏即使走系统备用分支也不会匹配真实客户端。
  const updateInstaller = compile('running');
  const env = { ...process.env, PSExecutionPolicyPreference: 'RemoteSigned' };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  for (const relative of [fixtureExe, 'resources/old-helper.exe']) {
    const running = fixture("friend's " + parse(relative).name, updateInstaller);
    const preserved = dataHashes(running);
    const sibling = running + '-other';
    mkdirSync(sibling);
    const oldPath = join(running, relative);
    const otherPath = join(sibling, parse(relative).base);
    cpSync(waitingApp, oldPath);
    cpSync(waitingApp, otherPath);
    const options = { windowsHide: true, stdio: 'ignore' };
    const oldApp = spawn(oldPath, [], options);
    const otherApp = spawn(otherPath, [], options);
    try {
      writeFileSync(restarted, '');
      // NSIS 要求 /D= 作为命令行尾部的原始文本，即使带空格也不能由 Node 添加引号。
      const result = run(join(running, 'data/updater/pending/installer.exe'), ['--updated', `/D=${running}`],
        { env, windowsVerbatimArguments: true });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.equal(readFileSync(restarted, 'utf8'), '--updated');
      assert.throws(() => process.kill(oldApp.pid, 0), { code: 'ESRCH' });
      assert.ok(process.kill(otherApp.pid, 0), '相同前缀目录里的同名程序必须继续运行');
      assert.ok(!existsSync(join(running, '.lycan-update-backup')));
      assert.deepEqual(dataHashes(running), preserved);
    } finally {
      oldApp.kill();
      otherApp.kill();
    }
  }
  function runWhileLocked(path, executable, installation) {
    assert.ok(path.startsWith(directory + '\\'));
    const quote = value => value.replaceAll("'", "''");
    const command = `$stream = [IO.File]::Open('${quote(path)}', 'Open', 'Read', 'Read'); try { $p = Start-Process -FilePath '${quote(executable)}' -ArgumentList '/D=${quote(installation)}' -WindowStyle Hidden -Wait -PassThru; exit $p.ExitCode } finally { $stream.Dispose() }`;
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]);
  }
  const success = fixture('success', upgrade); const original = dataHashes(success);
  assert.equal(run(join(success, 'data/updater/pending/installer.exe'), [`/D=${success}`]).status, 0);
  assert.equal(readFileSync(join(success, 'LycanSync.exe'), 'utf8'), 'new-application');
  assert.ok(!existsSync(join(success, 'resources/old-package.txt')));
  assert.ok(!existsSync(join(success, '.lycan-update-backup')));
  assert.deepEqual(dataHashes(success), original);
  assert.equal(run(uninstall, [`/D=${success}`]).status, 0);
  assert.ok(!existsSync(join(success, 'LycanSync.exe')));
  assert.ok(!existsSync(join(success, 'resources')));
  assert.deepEqual(dataHashes(success), original);

  const interrupted = fixture('interrupted', abort); const interruptedData = dataHashes(interrupted);
  assert.notEqual(run(join(interrupted, 'data/updater/pending/installer.exe'), [`/D=${interrupted}`]).status, 0);
  assert.equal(readFileSync(join(interrupted, 'LycanSync.exe'), 'utf8'), 'old-application');
  assert.ok(existsSync(join(interrupted, 'resources/old-package.txt')));
  assert.ok(existsSync(join(interrupted, 'locales')));
  assert.ok(!existsSync(join(interrupted, 'version')));
  assert.deepEqual(dataHashes(interrupted), interruptedData);

  const terminated = fixture('terminated', quit); const terminatedData = dataHashes(terminated);
  assert.notEqual(run(join(terminated, 'data/updater/pending/installer.exe'), [`/D=${terminated}`]).status, 0);
  assert.deepEqual(dataHashes(terminated), terminatedData);

  const repair = compile('repair');
  const unknown = fixture('repair-unknown', upgrade); const unknownData = dataHashes(unknown);
  const unknownBackup = join(unknown, '.lycan-update-backup');
  mkdirSync(unknownBackup);
  writeFileSync(join(unknownBackup, 'old-file'), 'untouched');
  assert.notEqual(run(quit, [`/D=${unknown}`]).status, 0);
  assert.equal(readFileSync(join(unknown, '.lycan-repair-backup', 'old-file'), 'utf8'), 'untouched');
  assert.equal(readFileSync(join(unknownBackup, 'state'), 'utf8'), 'staged');
  assert.equal(run(upgrade, [`/D=${unknown}`]).status, 0);
  if (existsSync(unknownBackup)) assert.deepEqual(readdirSync(unknownBackup), []);
  assert.equal(readFileSync(join(unknown, 'LycanSync.exe'), 'utf8'), 'new-application');
  assert.equal(readFileSync(join(unknown, '.lycan-repair-backup', 'old-file'), 'utf8'), 'untouched');
  assert.deepEqual(dataHashes(unknown), unknownData);
  // 上一次清理只留下空目录时，既有修复备份不会拦住下一次静默升级。
  mkdirSync(unknownBackup, { recursive: true });
  assert.equal(run(upgrade, [`/D=${unknown}`]).status, 0);
  assert.equal(readFileSync(join(unknown, '.lycan-repair-backup', 'old-file'), 'utf8'), 'untouched');
  assert.equal(readFileSync(join(unknown, 'LycanSync.exe'), 'utf8'), 'new-application');
  assert.deepEqual(dataHashes(unknown), unknownData);

  // 旧备份里有未知文件时，静默更新和拒绝替换都不能动两份备份。
  const saved = join(unknown, '.lycan-repair-backup');
  mkdirSync(unknownBackup, { recursive: true });
  writeFileSync(join(unknownBackup, 'ffmpeg.dll'), 'recent');
  assert.notEqual(run(upgrade, [`/D=${unknown}`]).status, 0);
  assert.equal(readFileSync(join(saved, 'old-file'), 'utf8'), 'untouched');
  assert.equal(readFileSync(join(unknownBackup, 'ffmpeg.dll'), 'utf8'), 'recent');
  assert.equal(run(repair, [`/D=${unknown}`]).status, 0);
  assert.deepEqual(readdirSync(saved), ['ffmpeg.dll']);
  assert.equal(readFileSync(join(saved, 'ffmpeg.dll'), 'utf8'), 'recent');
  // 旧备份只含程序文件时，连续修复无需用户操作，始终只留最近一份。
  for (const version of ['second', 'third']) {
    mkdirSync(unknownBackup, { recursive: true });
    writeFileSync(join(unknownBackup, 'ffmpeg.dll'), version);
    assert.equal(run(upgrade, [`/D=${unknown}`]).status, 0);
    assert.equal(readFileSync(join(saved, 'ffmpeg.dll'), 'utf8'), version);
    assert.deepEqual(readdirSync(unknown).filter(name => name.startsWith('.lycan-')), ['.lycan-repair-backup']);
    assert.deepEqual(dataHashes(unknown), unknownData);
  }

  const partial = fixture('partial-restore', quit); const partialData = dataHashes(partial);
  assert.notEqual(run(join(partial, 'data/updater/pending/installer.exe'), [`/D=${partial}`]).status, 0);
  assert.notEqual(runWhileLocked(join(partial, 'LycanSync.exe'), upgrade, partial).status, 0);
  assert.equal(readFileSync(join(partial, '.lycan-update-backup/LycanSync.exe'), 'utf8'), 'old-application');
  assert.equal(readFileSync(join(partial, '.lycan-update-backup/ffmpeg.dll'), 'utf8'), 'old-library');
  assert.equal(run(upgrade, [`/D=${partial}`]).status, 0);
  assert.deepEqual(dataHashes(partial), partialData);
  assert.equal(readFileSync(join(terminated, '.lycan-update-backup/state'), 'utf8'), 'staged');
  assert.equal(readFileSync(join(terminated, '.lycan-update-backup/LycanSync.exe'), 'utf8'), 'old-application');
  assert.equal(run(upgrade, [`/D=${terminated}`]).status, 0);
  assert.equal(readFileSync(join(terminated, 'LycanSync.exe'), 'utf8'), 'new-application');
  assert.ok(!existsSync(join(terminated, '.lycan-update-backup')));
  assert.deepEqual(dataHashes(terminated), terminatedData);

  const cleanupBlocked = fixture('rollback-cleanup-blocked', quit);
  const cleanupBlockedData = dataHashes(cleanupBlocked);
  assert.notEqual(run(quit, [`/D=${cleanupBlocked}`]).status, 0);
  const cleanupBackup = join(cleanupBlocked, '.lycan-update-backup');
  const cleanupState = join(cleanupBackup, 'state');
  const rollbackEntries = readdirSync(cleanupBackup).sort();
  assert.notEqual(runWhileLocked(cleanupState, upgrade, cleanupBlocked).status, 0);
  assert.equal(readFileSync(cleanupState, 'utf8'), 'staged');
  assert.equal(readFileSync(join(cleanupBlocked, 'ffmpeg.dll'), 'utf8'), 'old-library');
  assert.deepEqual(readdirSync(cleanupBackup).sort(), rollbackEntries,
    '回退状态无法更新时，必须保留所有备份文件供下次恢复');
  assert.equal(run(upgrade, [`/D=${cleanupBlocked}`]).status, 0);
  assert.deepEqual(dataHashes(cleanupBlocked), cleanupBlockedData);

  // 复现旧版清理时 DLL 被占用、state 却先被删除，下一轮误触发第二次修复的问题。
  const committed = fixture('committed-cleanup', upgrade);
  const committedData = dataHashes(committed);
  const stale = join(committed, '.lycan-update-backup');
  const preserved = join(committed, '.lycan-repair-backup');
  mkdirSync(stale);
  mkdirSync(preserved);
  writeFileSync(join(preserved, 'old-file'), 'untouched');
  writeFileSync(join(stale, 'state'), 'committed');
  writeFileSync(join(stale, 'ffmpeg.dll'), 'obsolete');
  assert.notEqual(runWhileLocked(join(stale, 'ffmpeg.dll'), upgrade, committed).status, 0);
  assert.equal(readFileSync(join(stale, 'state'), 'utf8'), 'committed');
  assert.equal(readFileSync(join(committed, 'LycanSync.exe'), 'utf8'), 'old-application');
  assert.equal(run(upgrade, [`/D=${committed}`]).status, 0);
  assert.ok(!existsSync(stale));
  assert.equal(readFileSync(join(preserved, 'old-file'), 'utf8'), 'untouched');
  assert.deepEqual(dataHashes(committed), committedData);

  const nested = join(preserved, 'resources');
  mkdirSync(nested);
  symlinkSync(join(committed, 'data'), join(nested, 'linked-data'), 'junction');
  mkdirSync(stale);
  writeFileSync(join(stale, 'new-file'), 'untouched');
  assert.notEqual(run(repair, [`/D=${committed}`]).status, 0);
  assert.deepEqual(dataHashes(committed), committedData);
  assert.equal(readFileSync(join(stale, 'new-file'), 'utf8'), 'untouched');

  const locked = fixture('locked', upgrade); const lockedData = dataHashes(locked);
  assert.notEqual(runWhileLocked(join(locked, 'ffmpeg.dll'), join(locked, 'data/updater/pending/installer.exe'), locked).status, 0);
  assert.equal(readFileSync(join(locked, 'LycanSync.exe'), 'utf8'), 'old-application');
  assert.equal(readFileSync(join(locked, 'ffmpeg.dll'), 'utf8'), 'old-library');
  assert.deepEqual(dataHashes(locked), lockedData);
  assert.ok(!existsSync(join(locked, '.lycan-update-backup')));

  for (const backupState of ['committed', 'staged']) {
    const linked = fixture(`linked-backup-${backupState}`, upgrade); const linkedData = dataHashes(linked);
    const foreign = join(directory, `foreign-backup-${backupState}`); mkdirSync(foreign);
    writeFileSync(join(foreign, 'state'), backupState);
    writeFileSync(join(foreign, 'unowned.txt'), 'must-not-delete');
    symlinkSync(foreign, join(linked, '.lycan-update-backup'), 'junction');
    assert.notEqual(run(upgrade, [`/D=${linked}`]).status, 0, '备份目录链接必须在读取状态或递归清理前拒绝');
    assert.equal(readFileSync(join(foreign, 'state'), 'utf8'), backupState);
    assert.equal(readFileSync(join(foreign, 'unowned.txt'), 'utf8'), 'must-not-delete');
    assert.equal(readFileSync(join(linked, 'LycanSync.exe'), 'utf8'), 'old-application');
    assert.deepEqual(dataHashes(linked), linkedData);
  }
});
