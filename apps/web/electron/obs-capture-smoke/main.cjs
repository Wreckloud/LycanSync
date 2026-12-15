const { app, BrowserWindow, ipcMain, net, protocol, sharedTexture, screen, session } = require('electron');
const { readFileSync, existsSync } = require('node:fs');
const { Module } = require('node:module');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { runInNewContext } = require('node:vm');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { cpus } = require('node:os');
const { ObsCaptureHostManager } = require('../obs-capture-host.cjs');
const { MediaHelperManager } = require('../media-helper.cjs');
const { createMediaBackgroundPolicy } = require('../media-background.cjs');

if (process.env.LYCANSYNC_RUN_OBS_CAPTURE_TEST !== '1') throw new Error('captureDeviceTestNotEnabled');

const projectRoot = resolve(__dirname, '../../../..');
const isolatedBuild = process.env.LYCANSYNC_CAPTURE_TEST_NATIVE_BUILD;
const prepared = isolatedBuild ? resolve(isolatedBuild, 'runtime') : resolve(projectRoot, 'release/build-cache/obs-32.2.2/prepared');
const helperPath = resolve(prepared, 'bin/64bit/lycansync-obs-capture-host.exe');
const monitorName = process.argv.at(-1);
const annotationStrokeSelector = JSON.stringify('#strokes > path[data-stroke-id]');
const resourceCheck = process.env.LYCANSYNC_CAPTURE_RESOURCE_CHECK === '1';
const qualityCheck = process.env.LYCANSYNC_CAPTURE_QUALITY_CHECK === '1';
const windowCheck = process.env.LYCANSYNC_CAPTURE_WINDOW_CHECK === '1';
const windowAnnotationCheck = process.env.LYCANSYNC_CAPTURE_WINDOW_ANNOTATION_CHECK === '1';
const kritaAnnotationCheck = process.env.LYCANSYNC_CAPTURE_KRITA_ANNOTATION_CHECK === '1';
const gameCheck = process.env.LYCANSYNC_CAPTURE_GAME_CHECK === '1';
const repeatCheck = process.env.LYCANSYNC_CAPTURE_REPEAT_CHECK === '1';
if (repeatCheck && !windowCheck && !gameCheck) throw new Error('repeatCheckRequiresTestWindow');
const applicationCheck = process.env.LYCANSYNC_CAPTURE_APPLICATION_CHECK === '1';
const windowFallbackCheck = process.env.LYCANSYNC_CAPTURE_WINDOW_FALLBACK_CHECK === '1';
if (windowFallbackCheck && !applicationCheck) throw new Error('windowFallbackCheckRequiresApplicationCheck');
if (windowAnnotationCheck && !windowCheck && !applicationCheck) throw new Error('windowAnnotationCheckRequiresTestWindow');
if (kritaAnnotationCheck && (!windowAnnotationCheck || !applicationCheck)) throw new Error('kritaAnnotationCheckRequiresWindowAnnotation');
const applicationRepeats = Number(process.env.LYCANSYNC_CAPTURE_APPLICATION_REPEATS ?? 1);
if (![1, 2, 3].includes(applicationRepeats)) throw new Error('invalidApplicationTestRepeats');
const startupCheck = process.env.LYCANSYNC_CAPTURE_STARTUP_CHECK === '1';
const annotationCheck = process.env.LYCANSYNC_CAPTURE_ANNOTATION_CHECK === '1';
if ([resourceCheck, qualityCheck, windowCheck, applicationCheck, gameCheck, startupCheck, annotationCheck].filter(Boolean).length > 1) throw new Error('captureTestModesConflict');
if (annotationCheck || windowAnnotationCheck) protocol.registerSchemesAsPrivileged([{ scheme: 'lycan', privileges: { standard: true, secure: true } }]);
const rustPath = resolve(projectRoot, 'native/media-helper/target/release/lycansync-media.exe');
const cases = [];
const failures = [];
const diagnostics = [];
const captureEvidence = [];
const firstFallbackFrames = new Map();
const resumedCaptureMethods = new Map();
let window;
let production;
let manager;
let targetHelper;
let targetFixture;
let browserFixture;
let finishing = false;
let testPhase = 'initialization';
let windowSample;
let gpuDiagnostics;

async function readResources(state) {
  // 只读取本测试持有的子进程；工作集分开记录，不能当作整机物理内存。
  const readProcess = async (owned) => {
    const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command',
      `$captureProcess = Get-Process -Id ${owned.child.pid} -ErrorAction Stop; `
      + '[pscustomobject]@{cpuSeconds=$captureProcess.TotalProcessorTime.TotalSeconds; '
      + 'workingSetMiB=$captureProcess.WorkingSet64/1MB; privateMiB=$captureProcess.PrivateMemorySize64/1MB} | ConvertTo-Json -Compress'],
    { windowsHide: true, timeout: 5000 });
    return JSON.parse(stdout);
  };
  const identityState = targetHelper?.videoCapture?.state;
  const [helper, identityHelper] = await Promise.all([readProcess(state), identityState ? readProcess(identityState) : null]);
  return { at: performance.now(), helper, identityHelper, electron: app.getAppMetrics() };
}

function resourceSummary(before, after) {
  const seconds = (after.at - before.at) / 1000;
  assert(seconds > 0 && Number.isFinite(before.helper.cpuSeconds)
    && Number.isFinite(after.helper.cpuSeconds) && after.helper.cpuSeconds >= before.helper.cpuSeconds, 'invalidResourceInterval');
  assert(Boolean(before.identityHelper) === Boolean(after.identityHelper), 'identityHelperChangedDuringSample');
  const identityHelper = before.identityHelper ? {
    cpuPercentOfMachine: +((after.identityHelper.cpuSeconds - before.identityHelper.cpuSeconds) / seconds / cpus().length * 100).toFixed(2),
    workingSetMiB: [before.identityHelper.workingSetMiB, after.identityHelper.workingSetMiB].map(Math.round),
    privateMiB: [before.identityHelper.privateMiB, after.identityHelper.privateMiB].map(Math.round),
  } : null;
  if (identityHelper) assert(Number.isFinite(identityHelper.cpuPercentOfMachine)
    && identityHelper.cpuPercentOfMachine >= 0, 'invalidIdentityResourceInterval');
  const previous = new Map(before.electron.map(entry => [entry.pid, entry]));
  assert(previous.size === before.electron.length && previous.size === after.electron.length, 'resourceProcessChanged');
  let electronCpuSeconds = 0;
  for (const entry of after.electron) {
    const initial = previous.get(entry.pid);
    assert(initial && initial.creationTime === entry.creationTime, 'resourceProcessChanged');
    previous.delete(entry.pid);
    const start = initial.cpu.cumulativeCPUUsage, end = entry.cpu.cumulativeCPUUsage;
    assert(Number.isFinite(start) && Number.isFinite(end) && end >= start, 'resourceProcessChanged');
    electronCpuSeconds += end - start;
  }
  const electronWorkingSet = (sample) => Math.round(sample.electron.reduce((sum, entry) => sum + entry.memory.workingSetSize, 0) / 1024);
  return { intervalMs: Math.round(seconds * 1000), logicalProcessors: cpus().length, identityHelper,
    cpuPercentOfMachine: {
      electron: +(electronCpuSeconds / seconds / cpus().length * 100).toFixed(2),
      helper: +((after.helper.cpuSeconds - before.helper.cpuSeconds) / seconds / cpus().length * 100).toFixed(2),
    }, electronWorkingSetMiB: [electronWorkingSet(before), electronWorkingSet(after)],
    helperWorkingSetMiB: [before.helper.workingSetMiB, after.helper.workingSetMiB].map(Math.round),
    helperPrivateMiB: [before.helper.privateMiB, after.helper.privateMiB].map(Math.round) };
}

function sourceRange(source, start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  if (first < 0 || last < first) throw new Error('productionTestBoundaryChanged');
  return source.slice(first, last);
}
function sleep(ms) { return new Promise((resolveWait) => setTimeout(resolveWait, ms)); }
async function until(check, timeoutMs = 6000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(75);
  }
  throw new Error('testConditionTimeout');
}
function renderer(expression) {
  return Promise.race([window.webContents.executeJavaScript(`window.obsCaptureTest.${expression}`),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error(`rendererOperationTimeout:${expression.split('(')[0]}`)), 12000); timer.unref(); })]);
}
function assert(condition, message) { if (!condition) throw new Error(message); }

function createTestAnnotationOverlay() {
  const { createAnnotationOverlay } = require('../annotation-overlay.cjs');
  const { createOverlayPage } = require('../voice-overlay.cjs');
  const overlaySession = session.fromPartition('voice-overlay');
  overlaySession.protocol.handle('lycan', createOverlayPage({ rendererRoot: resolve(__dirname, '../../dist'), fetch: url => net.fetch(url) }));
  const annotation = { failure: undefined, overlay: createAnnotationOverlay({ BrowserWindow, screen, session,
    getVideo: () => production.nativeVideo.current,
    readWindowPlacement: (sessionId, overlayWindowId) => targetHelper.readAnnotationWindow(sessionId, overlayWindowId),
    onFailure: reason => { annotation.failure = reason; } }) };
  ipcMain.handle('annotation-overlay:ready', event => annotation.overlay.ready(event));
  return annotation;
}

async function waitForAnnotationBounds(capture) {
  const bounds = await until(async () => {
    const measured = await targetHelper.readAnnotationWindow(capture.sessionId);
    return measured && capture.annotationFrameSize?.width === measured.bounds.width
      && capture.annotationFrameSize.height === measured.bounds.height && measured.bounds;
  });
  return screen.screenToDipRect(null, bounds);
}

async function showTestAnnotation(overlay, capture, bounds) {
  overlay.update(capture.sessionId, [{ id: 'first', points: [[250, 500], [750, 500]], color: '#fff0a3' }]);
  const layer = await until(() => BrowserWindow.getAllWindows().find(candidate => candidate !== window && candidate.isVisible()));
  const overlayBounds = layer.getContentBounds();
  assert(['x', 'y', 'width', 'height'].every(key => overlayBounds[key] === bounds[key]), 'windowAnnotationBoundsMismatch');
  await until(() => layer.webContents.executeJavaScript(`document.querySelectorAll(${annotationStrokeSelector}).length === 1`));
  return layer;
}

async function checkApplicationFixtureMapping(capture, windowId, colors) {
  assert(/^[1-9]\d{0,19}$/.test(windowId), 'applicationAnnotationFixtureMissing');
  const measured = await targetHelper.readAnnotationWindow(capture.sessionId);
  assert(measured, 'applicationAnnotationClientUnavailable');
  const markers = await window.webContents.executeJavaScript(`(() => {
    const video = document.querySelector('video');
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth; canvas.height = video.videoHeight;
    const context = canvas.getContext('2d');
    context.drawImage(video, 0, 0);
    const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const minimumRun = Math.max(12, Math.floor(canvas.width * .012));
    return ${JSON.stringify(colors)}.map(color => {
      let left = canvas.width, top = canvas.height, right = -1, bottom = -1;
      for (let y = Math.floor(canvas.height / 8); y < canvas.height; y++) {
        let run = 0;
        for (let x = 0; x <= canvas.width; x++) {
          const i = (y * canvas.width + x) * 4;
          if (x < canvas.width && color.every((channel, index) => Math.abs(rgba[i + index] - channel) <= 25)) {
            run++;
            continue;
          }
          if (run >= minimumRun) {
            left = Math.min(left, x - run); top = Math.min(top, y);
            right = Math.max(right, x - 1); bottom = Math.max(bottom, y);
          }
          run = 0;
        }
      }
      return right - left > 10 && bottom - top > 10 && {
        left: left / canvas.width, right: (right + 1) / canvas.width,
        top: top / canvas.height, bottom: (bottom + 1) / canvas.height,
      };
    });
  })()`);
  assert(markers.every(Boolean), 'applicationAnnotationFrameMarkersMissing');
  const { x, y, width, height } = measured.bounds;
  const coordinates = markers.map(marker => [x + Math.round(marker.left * width), y + Math.round(marker.top * height),
    x + Math.round(marker.right * width), y + Math.round(marker.bottom * height)]);
  if (kritaAnnotationCheck) process.stdout.write(`${JSON.stringify({ phase: 'kritaAnnotationMarkers', coordinates })}\n`);
  // 只读取专用测试窗口的色卡边界像素，返回匹配结果，不保存桌面画面。
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', `
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class AnnotationFixturePixels {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr window);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr window, IntPtr dc);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("gdi32.dll")] public static extern uint GetPixel(IntPtr dc, int x, int y);
  private static bool Matches(IntPtr hwnd, IntPtr dc, int x, int y, int red, int green, int blue) {
    if (GetAncestor(WindowFromPoint(new Point { X = x, Y = y }), 2) != hwnd) return false;
    var rgb = GetPixel(dc, x, y);
    return rgb != UInt32.MaxValue && Math.Abs((int)(rgb & 255) - red) <= 24
      && Math.Abs((int)((rgb >> 8) & 255) - green) <= 24 && Math.Abs((int)((rgb >> 16) & 255) - blue) <= 24;
  }
  public static bool Aligns(long hwnd, int left, int top, int right, int bottom, int red, int green, int blue) {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return false;
    var target = new IntPtr(hwnd);
    var dc = GetDC(IntPtr.Zero);
    if (dc == IntPtr.Zero) return false;
    try {
      return Matches(target, dc, left + 2, top + 2, red, green, blue)
        && Matches(target, dc, right - 3, bottom - 3, red, green, blue);
    } finally { ReleaseDC(IntPtr.Zero, dc); }
  }
}
'@
${coordinates.map((bounds, index) => `[AnnotationFixturePixels]::Aligns(${windowId}, ${[...bounds, ...colors[index]].join(', ')})`).join(' -and ')}
`], { timeout: 5000, windowsHide: true });
  assert(stdout.trim() === 'True', 'applicationAnnotationDesktopPixelsMismatch');
}

async function stopPrintWindowWorker(state) {
  // 只结束本轮 OBS 创建的 PrintWindow 子进程，保留被共享应用和采集会话。
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', `
$worker = @(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${state.child.pid}' | Where-Object {
  $_.Name -eq 'lycansync-obs-capture-host.exe' -and $_.CommandLine -match '\\s--print-window\\s'
})
if ($worker.Count -ne 1) { throw 'windowFallbackWorkerMissing' }
Stop-Process -Id $worker[0].ProcessId -ErrorAction Stop
'workerStopped'
`], { windowsHide: true, timeout: 5000 });
  assert(stdout.trim() === 'workerStopped', 'windowFallbackWorkerNotStopped');
}

async function finish(result) {
  if (finishing) return;
  finishing = true;
  try { if (window && !window.isDestroyed()) await renderer('stop()'); }
  catch (error) { result.cleanupError = String(error.message).slice(0, 180); }
  try { if (manager?.state) {
    await manager.dispose();
  } }
  catch (error) { result.cleanupError = String(error.message).slice(0, 180); }
  try { if (targetHelper) await targetHelper.shutdown(); }
  catch (error) { result.cleanupError = String(error.message).slice(0, 180); }
  if (production?.activityMonitor?.stop) {
    production.activityMonitor.stop();
    try { await until(() => production.activityMonitor.diagnosticProcesses().length === 0, 5000); }
    catch { result.cleanupError = 'testActivityHelperExitUnconfirmed'; }
  }
  if (targetFixture && targetFixture.exitCode === null && targetFixture.signalCode === null) {
    targetFixture.stdin.end('quit\n');
    try { await until(() => targetFixture.exitCode !== null || targetFixture.signalCode !== null, 5000); }
    catch { targetFixture.kill(); result.cleanupError = 'testWindowExitUnconfirmed'; }
  }
  result.helperClosed = !manager?.state;
  try { if (browserFixture) await browserFixture.close(); }
  catch { result.cleanupError = 'testBrowserExitUnconfirmed'; }
  process.stdout.write(`${JSON.stringify({ type: 'obsCaptureSmokeResult', testPhase, windowSample, gpuDiagnostics, ...result, cases, failures, diagnostics, captureEvidence })}\n`);
  window?.destroy();
  app.exit(result.ok && result.helperClosed && !result.cleanupError ? 0 : 1);
}

app.whenReady().then(async () => {
  process.stdout.write('{"phase":"electronReady"}\n');
  const bridgePath = resolve(projectRoot, 'native/media-bridge/target/x86_64-pc-windows-msvc/release/lycansync_shared_texture_bridge.dll');
  const nativeModule = new Module(bridgePath);
  process.dlopen(nativeModule, bridgePath);
  const bridge = nativeModule.exports;
  const testSession = session.fromPartition('obs-capture-smoke');
  testSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  testSession.setPermissionCheckHandler(() => false);
  testSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (_details, callback) => callback({ cancel: true }));
  const display = screen.getPrimaryDisplay();
  window = new BrowserWindow({ show: false, width: 470, height: 290,
    x: display.workArea.x + (windowCheck ? Math.max(32, display.workArea.width - 502) : 32), y: display.workArea.y + 32,
    alwaysOnTop: true,
    webPreferences: { session: testSession, preload: resolve(__dirname, '../preload.cjs'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('console-message', (event) => {
    if (event.level === 'error') diagnostics.push(String(event.message).slice(0, 250));
  });
  production = { closing: false, process, performance, writeMediaDiagnostic: async () => {},
    setMediaBackgroundActive: createMediaBackgroundPolicy(),
    // 此用例不启动录像；保留生产入口对空闲录像状态的查询和变更包裹。
    recording: { active: undefined, snapshot: () => ({ phase: 'idle', holdingResources: false }),
      withVideoChange: operation => operation() },
    console: { error: (...args) => diagnostics.push(args.map(String).join(' ').slice(0, 250)) },
    ipcMain, mainWindow: window,
    nativeScreenAudio: { sessionId: undefined, droppedChunks: 0 },
    nativeMicrophone: { diagnostics: async () => ({ microphoneCapture: null, microphoneCaptureDroppedChunks: 0 }) },
    nativeVideoSourcesById: new Map([['monitor:1:0', { kind: 'monitor', title: monitorName }]]),
    trustedSender: (event) => event.sender === window.webContents,
    recordVideoFailure: (stage, error, _frame, details = {}) => {
      const failure = { stage, code: String(error.message ?? error).slice(0, 160), ...details };
      failures.push(failure);
      process.stdout.write(`${JSON.stringify({ phase: 'captureFailure', ...failure })}\n`);
    },
  };
  let openTextureHosts = 0;
  const textureBridge = { openSpawnedMediaHelper: (...args) => {
    const host = bridge.openSpawnedMediaHelper(...args);
    openTextureHosts++;
    return { duplicateSharedTexture: handle => host.duplicateSharedTexture(handle),
      release: () => { host.release(); openTextureHosts--; } };
  } };
  const main = readFileSync(resolve(__dirname, '../main.cjs'), 'utf8');
  // 运行生产入口本身，不复制另一套纹理交付和清理逻辑；不执行应用启动代码。
  runInNewContext([
    sourceRange(main, 'function handleMediaHelperFailure(', 'const activityMonitor ='),
    sourceRange(main, "ipcMain.handle('media:native-video:start',", "ipcMain.handle('recording:settings',"),
    sourceRange(main, "ipcMain.on('media:native-video:receiver-error',", "ipcMain.handle('media:diagnostics',"),
    sourceRange(main, "ipcMain.handle('media:diagnostics',", "ipcMain.on('window:maximize',"),
  ].join('\n'), production);
  manager = new ObsCaptureHostManager({ executablePath: helperPath,
    modulePath: resolve(prepared, 'obs-plugins/64bit/win-capture.dll'),
    dataPath: resolve(prepared, 'data/obs-plugins/win-capture'),
    configPath: resolve(app.getPath('userData'), 'obs-capture', '32.2.2'),
    onFrame: (state, frame) => {
      if (windowFallbackCheck && state.captureMethod === 'wgc-window' && !firstFallbackFrames.has(frame.sessionId)) {
        firstFallbackFrames.set(frame.sessionId, frame.contentSize);
      }
      production.nativeVideo.receiveFrame(state, frame);
    },
    onFailure: (state, error) => {
      diagnostics.push(`obsFailure:${error.message}`);
      const video = production.nativeVideo.current;
      if (video && video.sessionId === state.videoSessionId && !video.stopping) {
        production.recordVideoFailure('obsCaptureHost', error);
        production.nativeVideo.notifyFailure(video, error.message === 'captureTargetClosed' ? error.message : 'obsCaptureHostFailed');
      }
    },
    onClosed: state => production.nativeVideo.releaseHost(state),
    onSuspended: (state, event) => {
      if (windowFallbackCheck && !event.suspended) resumedCaptureMethods.set(event.sessionId, state.captureMethod);
      production.nativeVideo.suspend(state, event);
    },
    onCaptureDiagnostic: (_state, entry) => captureEvidence.push({ ...entry, atMs: Math.round(performance.now()) }),
    onDiagnostic: (message) => { if (diagnostics.length < 30) diagnostics.push(message.slice(0, 250)); },
  });
  let sourceId = 'monitor:1:0';
  {
    production.obsCaptureHost = manager;
    targetHelper = new MediaHelperManager({ executablePath: rustPath,
      onHelperFailure: production.handleMediaHelperFailure,
      onDiagnostic: (message) => { if (diagnostics.length < 30) diagnostics.push(String(message).slice(0, 250)); },
    });
    production.mediaHelper = targetHelper;
    production.nativeVideo = require('../native-video-session.cjs').createNativeVideoSession({
      host: manager, mediaHelper: targetHelper, getSources: () => production.nativeVideoSourcesById,
      isCaptureGame: executable => production.activityMonitor.isCaptureGame(executable),
      getBridge: () => textureBridge, getWindow: () => window, sharedTexture,
      getRecording: () => production.recording, screenAudio: production.nativeScreenAudio,
      getGameFollow: () => production.leagueCaptureFollow, isClosing: () => production.closing,
      setMediaBackgroundActive: production.setMediaBackgroundActive,
      writeDiagnostic: production.writeMediaDiagnostic, recordFailure: production.recordVideoFailure,
    });
    const snapshot = await targetHelper.listVideoSources();
    const monitor = snapshot.sources.find((source) => source.kind === 'monitor' && source.title === monitorName);
    assert(monitor, 'primaryMonitorMissing');
    sourceId = monitor.sourceId;
    production.nativeVideoSourcesById = new Map(snapshot.sources.map((source) => [source.sourceId, source]));
  }
  // 合成 D3D 程序不在真实游戏目录中；只在游戏夹具用例提供分类结果，仍走正式自动分流。
  production.activityMonitor = { isCaptureGame: async () => gameCheck };
  await window.loadFile(resolve(projectRoot, 'release/build-cache/obs-32.2.2/smoke-page/renderer.html'));
  process.stdout.write('{"phase":"pageLoaded"}\n');
  if (!kritaAnnotationCheck) {
    if (windowAnnotationCheck) window.show();
    else window.showInactive();
  }
  const gpuInfo = await app.getGPUInfo('complete');
  gpuDiagnostics = { devices: gpuInfo.gpuDevice?.map(device => ({ vendorId: device.vendorId, deviceId: device.deviceId, active: device.active })),
    renderer: gpuInfo.auxAttributes?.glRenderer, features: app.getGPUFeatureStatus() };
  testPhase = 'renderer-ready';
  await until(() => window.webContents.executeJavaScript('Boolean(window.obsCaptureTest)'));
  const bounds = window.getContentBounds();
  const point = { x: Math.round((bounds.x + 48 - display.bounds.x) / display.bounds.width * 1920),
    y: Math.round((bounds.y + 48 - display.bounds.y) / display.bounds.height * 1080) };
  const probe = () => renderer(`probe(${point.x},${point.y})`);
  if (annotationCheck) {
    const { createAnnotationOverlay } = require('../annotation-overlay.cjs');
    const { createOverlayPage } = require('../voice-overlay.cjs');
    const overlaySession = session.fromPartition('voice-overlay');
    overlaySession.protocol.handle('lycan', createOverlayPage({ rendererRoot: resolve(__dirname, '../../dist'), fetch: url => net.fetch(url) }));
    let overlayError;
    const overlay = createAnnotationOverlay({ BrowserWindow, screen, session, getVideo: () => production.nativeVideo.current,
      onFailure: reason => { overlayError = reason; } });
    ipcMain.handle('annotation-overlay:ready', event => overlay.ready(event));
    await renderer(`start(${JSON.stringify(sourceId)})`);
    const capture = production.nativeVideo.current;
    try {
      assert(capture.monitorBounds, 'annotationMonitorBoundsMissing');
      testPhase = 'annotation-baseline';
      let sampledPixel;
      const markerMatches = async (coarseRgb) => {
        const { pixel } = await probe();
        sampledPixel = pixel;
        return pixel && coarseRgb(pixel);
      };
      await until(() => markerMatches(([r, g, b]) => r > 150 && g < 80 && b > 100));
      const x = Math.round(point.x / 1920 * 1000), y = Math.round(point.y / 1080 * 1000);
      testPhase = 'annotation-create-overlay';
      overlay.update(capture.sessionId, [
        { id: 'first', points: [[x - 15, y], [x + 15, y]], color: '#fff0a3' },
        { id: 'second', points: [[x - 15, y + 2], [x + 15, y + 2]], color: '#fff0a3' },
      ]);
      const layer = await until(() => BrowserWindow.getAllWindows().find(candidate => candidate !== window && candidate.isVisible()));
      await until(() => layer.webContents.executeJavaScript(`document.querySelectorAll(${annotationStrokeSelector}).length === 2`));
      testPhase = 'annotation-recordable';
      assert(!layer.isContentProtected(), 'annotationContentProtection');
      await until(() => markerMatches(([r, g, b]) => r > 170 && g > 140 && b < 205), 2100)
        .catch(() => { throw new Error(`annotationRecordedPixel:${sampledPixel}`); });
      overlay.update(capture.sessionId, []);
      await renderer('markerCyan()');
      await until(() => markerMatches(([r, g, b]) => r < 80 && g > 130 && b > 130), 2100)
        .catch(() => { throw new Error(`annotationClearedPixel:${sampledPixel}`); });
      assert(!overlayError, overlayError);
      cases.push({ mode: 'annotation-recordable', pixelsChecked: true });
    } finally { overlay.stop(capture.sessionId); }
    await finish({ ok: true });
    return;
  }
  if (startupCheck) {
    const markerVisible = async () => {
      const windowHandle = window.getNativeWindowHandle().readBigUInt64LE().toString();
      const bounds = window.getContentBounds();
      const markerPoint = screen.dipToScreenPoint({ x: bounds.x + 48, y: bounds.y + 48 });
      const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', `
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class MarkerVisibility {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flags);
}
'@
$markerPoint = New-Object MarkerVisibility+Point
$markerPoint.X = ${markerPoint.x}; $markerPoint.Y = ${markerPoint.y}
$markerWindow = [IntPtr]::new([long]${windowHandle})
[MarkerVisibility]::GetAncestor([MarkerVisibility]::WindowFromPoint($markerPoint),2) -eq $markerWindow
`], { windowsHide: true, timeout: 5000 });
      assert(['True', 'False'].includes(stdout.trim()), 'testMarkerVisibilityUnavailable');
      return stdout.trim() === 'True';
    };
    const waitForMarker = async (color) => {
      let lastProbe;
      try {
        await until(async () => {
          const bounds = window.getContentBounds();
          const x = Math.round((bounds.x + 48 - display.bounds.x) / display.bounds.width * 1920);
          const y = Math.round((bounds.y + 48 - display.bounds.y) / display.bounds.height * 1080);
          lastProbe = await renderer(`probe(${x},${y})`);
          const pixel = lastProbe.pixel;
          return pixel && (color === 'magenta'
            ? pixel[0] > 150 && pixel[1] < 70 && pixel[2] > 100
            : pixel[0] < 80 && pixel[1] > 130 && pixel[2] > 130);
        });
      } catch (error) {
        // 只记录固定计数与测试点，区分遮挡和交付失败，不保存画面或其他窗口身份。
        const visible = await markerVisible();
        process.stdout.write(`${JSON.stringify({ phase: 'markerCheckFailed', color, visible,
          pixel: lastProbe?.pixel, presented: lastProbe?.presented, receivedFrames: lastProbe?.input?.receivedFrames,
          submittedFrames: lastProbe?.input?.submittedFrames, writeFailures: lastProbe?.input?.writeFailures })}\n`);
        if (!visible) throw new Error('testMarkerOccluded', { cause: error });
        throw new Error(`startupMarkerMissing:${color}`, { cause: error });
      }
    };
    for (const [height, fps] of [[1080, 60], [1440, 120]]) {
      for (const mode of ['cold', 'prewarmed', 'restart']) {
        assert(await markerVisible(), 'testMarkerOccluded');
        if (mode !== 'restart') await manager.shutdown();
        if (mode === 'prewarmed') { await manager.prepare(false); await manager.prepare(true); }
        const previous = manager.state;
        const evidenceStart = captureEvidence.length;
        process.stdout.write(`${JSON.stringify({ phase: 'startupCase', mode, height, fps })}\n`);
        const started = await renderer(`start(${JSON.stringify(sourceId)},${JSON.stringify({ width: height * 16 / 9, height })},${fps})`);
        const state = manager.state;
        await waitForMarker('magenta');
        await renderer('markerCyan()');
        await waitForMarker('cyan');
        const before = await manager.getDiagnostics(state.videoSessionId);
        const beforeAt = performance.now();
        await sleep(2200);
        const after = await manager.getDiagnostics(state.videoSessionId);
        assert(after.obsRender.configuration > 0 && Number.isFinite(after.obsRender.activeFps)
          && Number.isFinite(after.obsRender.averageRenderMs), 'obsRenderStatisticsMissing');
        const elapsedMs = performance.now() - beforeAt;
        const page = await probe();
        const stopAt = performance.now();
        await renderer('stop()');
        const evidence = captureEvidence.slice(evidenceStart);
        assert(manager.state === state && !state.videoSessionId && !production.nativeVideo.current, 'startupStopNotConfirmed');
        assert(mode !== 'restart' || state === previous, 'restartDidNotReuseHost');
        assert(evidence.some(entry => entry.stage === 'obsCaptureConfigured' && entry.captureMethod === 'dxgi'
          && entry.adapterMatched === true), 'dxgiAdapterMatchMissing');
        assert(evidence.some(entry => entry.stage === 'obsRenderObserved')
          && evidence.some(entry => entry.stage === 'obsSourceReady' && entry.sourceWidth > 0 && entry.sourceHeight > 0), 'sourceEvidenceMissing');
        assert(evidence.some(entry => entry.stage === 'obsCaptureStopped' && entry.stopMode === 'graceful'), 'startupStopWasForced');
        cases.push({ mode, requestedHeight: height, requestedFps: fps, outputWidth: page.width, outputHeight: page.height,
          firstFrameMs: started.firstFrameMs, stopMs: Math.round(performance.now() - stopAt),
          hostFps: Math.round((after.bridgeFrames - before.bridgeFrames) * 1000 / elapsedMs),
          freshPixelsChecked: true, evidence, obsRender: after.obsRender, encoderMeasured: false });
        process.stdout.write(`${JSON.stringify({ phase: 'caseComplete', ...cases.at(-1) })}\n`);
      }
    }
    assert(failures.length === 0, 'startupCaptureFailed');
    await finish({ ok: true });
    return;
  }
  if (applicationCheck) {
    const existingWindowId = process.env.LYCANSYNC_CAPTURE_APPLICATION_WINDOW_ID;
    if (windowAnnotationCheck && existingWindowId && !kritaAnnotationCheck) throw new Error('windowAnnotationCheckRequiresSyntheticWindow');
    const browserPages = [];
    const kritaAnimation = process.env.LYCANSYNC_CAPTURE_KRITA_ANIMATION === '1';
    if (kritaAnnotationCheck && (kritaAnimation || !existingWindowId || applicationRepeats !== 1)) throw new Error('kritaFixtureWindowRequired');
    if (kritaAnimation && (!existingWindowId || applicationRepeats !== 1)) throw new Error('kritaFixtureWindowRequired');
    if (existingWindowId && !/^[1-9]\d{0,19}$/.test(existingWindowId)) throw new Error('invalidApplicationTestWindow');
    if (!existingWindowId) {
      // 自建 Chromium/WebGL 来源，避免依赖手动打开的浏览器或用户账号。
      const { chromium } = require('playwright');
      browserFixture = await chromium.launch({ channel: 'chrome', headless: false,
        args: ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'] });
      const page = await browserFixture.newPage({ viewport: { width: 560, height: 430 } });
      await page.goto(pathToFileURL(resolve(__dirname, 'browser-source.html')).href);
      const [popup] = await Promise.all([page.waitForEvent('popup'), page.getByRole('button').click()]);
      for (const fixture of [page, popup]) {
        await fixture.waitForFunction(() => window.fixtureInfo?.webgl && window.fixtureInfo.frames > 1);
        if (windowAnnotationCheck) {
          const child = await fixture.evaluate(() => {
            for (const [left, top, color] of [['20%', '22%', '#ff9000'], ['77%', '70%', '#9040ff']]) {
              const marker = document.createElement('div');
              Object.assign(marker.style, { position: 'fixed', pointerEvents: 'none', width: '24px', height: '24px',
                left, top, background: color, zIndex: 10 });
              document.body.append(marker);
            }
            return window.fixtureInfo.child;
          });
          const cdp = await fixture.context().newCDPSession(fixture);
          try {
            const { windowId } = await cdp.send('Browser.getWindowForTarget');
            await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: child ? 650 : 40, top: 70 } });
          } finally { await cdp.detach(); }
        }
        browserPages.push(fixture);
      }
    }
    const snapshot = await targetHelper.listVideoSources();
    // 浏览器只匹配专用测试标题；已有应用只接受本次明确给出的窗口句柄，不打印其标题。
    const sources = snapshot.sources.filter((source) => source.kind === 'window'
      && (existingWindowId ? source.windowId === existingWindowId : source.title.startsWith('LycanSync OBS Browser Fixture')));
    assert(sources.length === (existingWindowId ? 1 : 2), 'applicationTestSourcesMissing');
    production.nativeVideoSourcesById = new Map(snapshot.sources.map((source) => [source.sourceId, source]));
    if (existingWindowId) {
      const { createActivityHelper } = require('../activity-helper.cjs');
      const target = await targetHelper.inspectVideoSource(sources[0].sourceId);
      if (kritaAnimation) {
        assert(/[/\\]krita\.exe$/i.test(target.executable) && sources[0].title.includes('LycanSync-BlueGreen.kra'), 'kritaFixtureMismatch');
      }
      if (kritaAnnotationCheck) {
        assert(/[/\\]krita\.exe$/i.test(target.executable) && sources[0].title.includes('LycanSync-Krita-Annotation-Fixture.png'),
          'kritaAnnotationFixtureMismatch');
      }
      production.activityMonitor = createActivityHelper({ enabled: true,
        executablePath: () => resolve(projectRoot, 'native/activity-helper/target/release/lycansync-activity.exe'), onActivity: () => {} });
      await production.activityMonitor.configure([{ executable: target.executable, name: '本机采集验证' }]);
      assert(target.requiresWindowCapture || !await production.activityMonitor.isCaptureGame(target.executable), 'applicationMisclassifiedAsGame');
    }
    const annotation = windowAnnotationCheck ? createTestAnnotationOverlay() : undefined;
    if (annotation) {
      window.setAlwaysOnTop(false);
      window.setPosition(display.workArea.x + Math.max(0, display.workArea.width - 480),
        display.workArea.y + Math.max(0, display.workArea.height - 300));
    }
    for (const source of Array.from({ length: existingWindowId ? applicationRepeats : 1 }, () => sources).flat()) {
      testPhase = 'application-start';
      const started = await renderer(`start(${JSON.stringify(source.sourceId)})`);
      testPhase = 'application-playback';
      const state = manager.state;
      if (kritaAnimation) {
        assert(state.captureMethod === 'print-window', 'kritaAutomaticMethodMismatch');
        const fixturePath = resolve(projectRoot, 'release/build-cache/obs-32.2.2/cmake-build/test-tools/lycansync-obs-test-windows.exe');
        targetFixture = spawn(fixturePath, ['--cover-only'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        const lines = require('node:readline').createInterface({ input: targetFixture.stdout })[Symbol.asyncIterator]();
        async function response() {
          let timer;
          try {
            const next = await Promise.race([lines.next(), new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('kritaCoverTimeout')), 3000);
            })]);
            return JSON.parse(next.value);
          } finally { clearTimeout(timer); }
        }
        assert((await response()).event === 'ready', 'kritaCoverUnavailable');
        async function cover(command) {
          targetFixture.stdin.write(command + ':' + existingWindowId + '\n');
          assert((await response()).covered === true, 'kritaCoverIncomplete');
        }
        const animationSamples = [];
        for (const covered of [false, true]) {
          if (covered) await cover('place-cover');
          let previous, changes = 0;
          for (let index = 0; index < 16; index++) {
            await sleep(220);
            const { pixel, errors } = await renderer('probe(960,540)');
            const color = [[16, 200, 80], [32, 64, 220]].findIndex(rgb =>
              rgb.every((value, channel) => Math.abs(value - pixel?.[channel]) <= 30));
            assert(color >= 0 && errors.length === 0, 'kritaCanvasPixelsMismatch');
            if (previous !== undefined && color !== previous) changes++;
            previous = color;
            if (covered) await cover('verify-cover');
          }
          assert(changes >= 2, 'kritaAnimationStalled');
          animationSamples.push({ covered, samples: 16, changes });
        }
        const stopped = await renderer('stop()');
        assert(stopped.readyState === 'ended' && !state.videoSessionId, 'kritaStopUnconfirmed');
        cases.push({ mode: 'krita-animation', animationSamples, actualMethod: state.captureMethod, occlusionChecked: true,
          hostRetained: manager.state === state && !state.closed });
        break;
      }
      const palette = new Set();
      const before = await renderer('probe(960,540)');
      const beforeAt = performance.now();
      for (let index = 0; index < 10; index++) {
        await sleep(400);
        const sample = await renderer('probe(960,540)');
        assert(sample.readyState === 'live' && sample.width > 0 && sample.height > 0
          && sample.input.writeFailures === 0 && sample.errors.length === 0, 'applicationPlaybackFailed');
        if (!existingWindowId && sample.pixel) {
          const [red, green, blue] = sample.pixel;
          if (red < 100 && green > 120 && blue < 120) palette.add('parent-green');
          if (red < 100 && green < 120 && blue > 150) palette.add('parent-blue');
          if (red > 150 && green < 100 && blue > 120) palette.add('child-magenta');
          if (red < 100 && green > 120 && blue > 160) palette.add('child-cyan');
        }
      }
      const after = await renderer('probe(960,540)');
      const intervalMs = performance.now() - beforeAt;
      const browserKind = palette.has('parent-green') && palette.has('parent-blue') ? 'browser-main'
        : palette.has('child-magenta') && palette.has('child-cyan') ? 'browser-popup' : undefined;
      assert(existingWindowId || (browserKind && palette.size === 2), 'browserWindowPixelsMismatch');
      assert(after.input.submittedFrames > before.input.submittedFrames + 10
        && (kritaAnnotationCheck || after.presented > before.presented + 10), 'applicationFramesStalled');
      if (existingWindowId && applicationRepeats === 1 && !kritaAnnotationCheck) {
        // 只移动测试接收窗，让色块覆盖已授权来源中心；不激活或操作被采集应用。
        const readCenter = async () => {
          const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', `
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ApplicationCaptureCenter {
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr window, ref Point point);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flags);
}
'@
$captureWindow = [IntPtr]::new([long]${existingWindowId})
$captureRect = New-Object ApplicationCaptureCenter+Rect
if(-not [ApplicationCaptureCenter]::GetClientRect($captureWindow,[ref]$captureRect)){throw 'applicationClientRectUnavailable'}
$captureCenter = New-Object ApplicationCaptureCenter+Point
$captureCenter.X = ($captureRect.Right-$captureRect.Left)/2
$captureCenter.Y = ($captureRect.Bottom-$captureRect.Top)/2
if(-not [ApplicationCaptureCenter]::ClientToScreen($captureWindow,[ref]$captureCenter)){throw 'applicationClientCenterUnavailable'}
$coverWindow = [ApplicationCaptureCenter]::GetAncestor([ApplicationCaptureCenter]::WindowFromPoint($captureCenter),2)
[pscustomobject]@{X=$captureCenter.X;Y=$captureCenter.Y;Covered=($coverWindow -eq [IntPtr]::new([long]${window.getNativeWindowHandle().readBigUInt64LE()}))} | ConvertTo-Json -Compress
`], { windowsHide: true, timeout: 5000 });
          return JSON.parse(stdout);
        };
        const center = await readCenter();
        assert(Number.isInteger(center.X) && Number.isInteger(center.Y), 'applicationClientCenterInvalid');
        const point = screen.screenToDipPoint({ x: center.X, y: center.Y });
        const previousBounds = window.getContentBounds();
        let coveredPresented;
        try {
          window.setContentBounds({ ...previousBounds, x: point.x - 48, y: point.y - 48 });
          await until(async () => (await readCenter()).Covered, 1500);
          for (const color of ['Magenta', 'Cyan']) {
            testPhase = `application-occlusion-${color.toLowerCase()}`;
            await renderer(`marker${color}()`);
            const beforeMarker = (await renderer('probe(960,540)')).presented;
            for (let index = 0; index < 20; index++) {
              await sleep(75);
              const sample = await renderer('probe(960,540)');
              assert(sample.pixel && sample.errors.length === 0, 'applicationOcclusionSampleUnavailable');
              const [red, green, blue] = sample.pixel;
              assert(!(color === 'Magenta' ? red > 220 && green < 50 && blue > 170
                : red < 50 && green > 190 && blue > 210), 'applicationOcclusionPixelsLeaked');
              coveredPresented = sample.presented;
            }
            assert(coveredPresented > beforeMarker + 10, 'applicationOcclusionPlaybackStalled');
            const covered = await readCenter();
            assert(covered.X === center.X && covered.Y === center.Y, 'applicationTargetMovedDuringOcclusion');
            assert(covered.Covered, 'applicationMarkerOccludedDuringCheck');
          }
        } finally { window.setContentBounds(previousBounds); }
        await until(async () => (await renderer('probe(960,540)')).presented > coveredPresented + 10);
      }
      const sourceDiagnostics = await renderer('diagnostics()');
      assert(sourceDiagnostics.sourceKind === 'window' && sourceDiagnostics.captureBackend === 'obsLibobs', 'applicationDiagnosticsMismatch');
      const build = Number(require('node:os').release().split('.')[2]);
      const expectsPrint = existingWindowId ? kritaAnnotationCheck || process.env.LYCANSYNC_EXPECT_PRINT_WINDOW === '1' : build >= 19041 && build < 20348;
      const expectedMethod = expectsPrint ? 'print-window' : 'wgc-window';
      assert(state.captureMethod === expectedMethod, 'applicationAutomaticMethodMissing');
      if (annotation) {
        testPhase = 'application-annotation-position';
        assert(state.captureMethod === 'print-window', 'applicationAnnotationRequiresPrintWindow');
        const [page, other] = browserKind === 'browser-main' ? browserPages : [...browserPages].reverse();
        if (!kritaAnnotationCheck) {
          assert(page, 'applicationAnnotationFixtureMissing');
          await page.bringToFront();
        }
        const capture = production.nativeVideo.current;
        assert(capture.annotationFrameSize, 'applicationAnnotationFrameSizeUnavailable');
        if (kritaAnnotationCheck) {
          const placement = await targetHelper.readAnnotationWindow(capture.sessionId);
          process.stdout.write(`${JSON.stringify({ phase: 'kritaAnnotationPlacement', size: capture.annotationFrameSize, placement })}\n`);
        }
        const bounds = await waitForAnnotationBounds(capture);
        testPhase = 'application-annotation-pixels';
        const colors = [[255, 144, 0], [144, 64, 255]];
        if (kritaAnnotationCheck) colors.push([237, 73, 91], [57, 184, 119], [54, 174, 224]);
        await checkApplicationFixtureMapping(capture, source.windowId, colors);
        try {
          testPhase = 'application-annotation-show';
          const layer = await showTestAnnotation(annotation.overlay, capture, bounds);
          if (other) {
            // 同一窗口退到后台时撤下笔迹，采集仍能继续读到同一测试来源。
            testPhase = 'application-annotation-hide';
            await other.bringToFront();
            await until(() => !layer.isVisible() && renderer('probe(960,540)').then(sample => sample.presented > after.presented));
          }
          assert(!annotation.failure, annotation.failure);
        } finally { annotation.overlay.stop(capture.sessionId); }
        cases.push({ mode: kritaAnnotationCheck ? 'krita-annotation' : browserKind, actualMethod: state.captureMethod,
          freshPixelsChecked: true, exactCaptureSize: true, referenceMarkers: colors.length,
          ...(other && { hiddenInBackground: true }), hostRetained: manager.state === state && !state.closed });
        if (kritaAnnotationCheck) {
          testPhase = 'krita-no-border-fallback';
          await stopPrintWindowWorker(state);
          await until(() => failures.length > 0);
          await until(() => !production.nativeVideo.current);
          assert(state.captureMethod === 'print-window' && !captureEvidence.some(event => event.captureMethod === 'wgc-window'),
            'kritaUnexpectedBorderFallback');
        } else {
          await renderer('stop()');
        }
        continue;
      }
      let contentCorrelation;
      if (existingWindowId && expectsPrint) {
        // 真实应用没有固定色卡；将输出与独立单次窗口预览的亮度分布比较，拒绝黑图及颠倒的纹理。
        const target = await targetHelper.inspectVideoSource(source.sourceId);
        const { captureSourceThumbnail } = require('../native-window-thumbnails.cjs');
        const reference = await captureSourceThumbnail(rustPath, target).promise;
        function luminanceGrid(pixels, width, height, red, blue) {
          const sums = new Float64Array(32*24), counts = new Uint32Array(32*24);
          for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            const bin = Math.floor(y*24/height)*32 + Math.floor(x*32/width);
            const i = (y*width+x)*4;
            sums[bin] += (pixels[i+red]*3 + pixels[i+1]*6 + pixels[i+blue])/10;
            counts[bin]++;
          }
          return Array.from(sums, (sum, i) => sum/counts[i]);
        }
        const input = luminanceGrid(reference.bitmap, reference.width, reference.height, 2, 0);
        const output = await window.webContents.executeJavaScript(`(() => {
          const v = document.querySelector('video'), c = document.createElement('canvas');
          c.width = v.videoWidth; c.height = v.videoHeight;
          const ctx = c.getContext('2d'); ctx.drawImage(v, 0, 0);
          const rgba = ctx.getImageData(0, 0, c.width, c.height).data;
          return (${luminanceGrid.toString()})(rgba, c.width, c.height, 0, 2);
        })()`);
        const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
        const a = mean(input), b = mean(output);
        let xx = 0, yy = 0, xy = 0;
        for (let i = 0; i < input.length; i++) {
          const x = input[i] - a, y = output[i] - b;
          xx += x*x; yy += y*y; xy += x*y;
        }
        contentCorrelation = xy / Math.sqrt(xx*yy);
        assert(contentCorrelation > 0.65, 'applicationImageMismatch:' + contentCorrelation);
      }
      if (windowFallbackCheck) {
        testPhase = 'application-window-fallback';
        assert(state.captureMethod === 'print-window', 'windowFallbackRequiresPrintWindow');
        const originalVideo = production.nativeVideo.current;
        const trackId = () => window.webContents.executeJavaScript("document.querySelector('video').srcObject.getVideoTracks()[0].id");
        const originalTrackId = await trackId();
        const sample = await renderer('probe(960,540)');
        let restoreWindow;
        let minimized;
        if (browserKind === 'browser-main') {
          const fixture = browserPages[0];
          const cdp = await fixture.context().newCDPSession(fixture);
          const { windowId } = await cdp.send('Browser.getWindowForTarget');
          await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
          restoreWindow = async () => {
            try { await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }); }
            finally { await cdp.detach(); }
          };
          minimized = await until(async () => {
            const probe = await renderer('probe(960,540)');
            return probe.muted && probe;
          });
        }
        await stopPrintWindowWorker(state);
        if (restoreWindow) {
          // 超过 WGC 首帧超时，仍最小化时必须保留原会话并保持暂停。
          await sleep(6250);
          const paused = await renderer('probe(960,540)');
          assert(paused.muted && paused.input.submittedFrames === minimized.input.submittedFrames
            && !firstFallbackFrames.has(originalVideo.sessionId), 'windowFallbackDeliveredWhileMinimized');
          await restoreWindow();
        }
        await until(() => state.captureMethod === 'wgc-window');
        const resumed = await until(async () => {
          const next = await renderer('probe(960,540)');
          const [red, green, blue] = next.pixel ?? [];
          const matches = browserKind === 'browser-main' ? red < 100 && (green > 120 || blue > 150)
            : browserKind === 'browser-popup' ? blue > 120 && (red > 150 || green > 120)
              : next.pixel?.slice(0, 3).some(value => value > 100);
          return !next.muted && next.presented > sample.presented + 10 && matches && next;
        });
        assert(resumed.errors.length === 0 && manager.state === state && production.nativeVideo.current === originalVideo
          && state.videoSessionId === originalVideo.sessionId
          && await trackId() === originalTrackId,
        'windowFallbackReplacedSession');
        if (restoreWindow) {
          const first = firstFallbackFrames.get(originalVideo.sessionId);
          assert(resumedCaptureMethods.get(originalVideo.sessionId) === 'wgc-window', 'windowFallbackResumedBeforeSourceReady');
          assert(first?.width === sample.width && first.height === sample.height,
            `windowFallbackRestoredWithWrongFrameSize:${JSON.stringify(first)}`);
        }
      }
      const stopped = await renderer('stop()');
      await until(() => !manager.state?.videoSessionId && !production.nativeVideo.current && !targetHelper.videoCapture);
      assert(stopped.readyState === 'ended' && manager.state === state && !state.videoSessionId && !state.closed, 'applicationStopUnconfirmed');
      cases.push({ mode: browserKind ?? 'existing-application', actualMethod: state.captureMethod, firstFrameMs: started.firstFrameMs,
        submittedFps: Math.round((after.input.submittedFrames - before.input.submittedFrames) * 1000 / intervalMs),
        presentedFps: Math.round((after.presented - before.presented) * 1000 / intervalMs),
        freshPixelsChecked: Boolean(browserKind), contentCorrelation, occlusionChecked: Boolean(existingWindowId) && applicationRepeats === 1,
        ...(windowFallbackCheck ? { windowFallbackChecked: true } : {}),
        hostRetained: manager.state === state && !state.closed });
    }
    if (!existingWindowId) assert(new Set(cases.map((entry) => entry.mode)).size === 2, 'browserWindowsNotDistinct');
    const expectedFailure = kritaAnnotationCheck
      ? failures.length === 1 && failures[0].code === 'obsWindowCaptureStartFailed' : failures.length === 0;
    assert(expectedFailure && !diagnostics.some((entry) => /Uncaught|Double destroy/.test(entry)), 'applicationCaptureFailure');
    await finish({ ok: true });
    return;
  }
  if (windowCheck || gameCheck) {
    // 正式选择器读取来源时会预热图形；冷启动场景仍可显式单独运行。
    if (windowCheck && !repeatCheck && process.env.LYCANSYNC_CAPTURE_WINDOW_COLD !== '1') {
      testPhase = 'window-prewarm';
      await manager.prepare(true);
    }
    testPhase = 'fixture-start';
    const fixtureDirectory = isolatedBuild ? resolve(isolatedBuild, 'build/test-tools')
      : resolve(projectRoot, 'release/build-cache/obs-32.2.2/cmake-build/test-tools');
    const fixturePath = resolve(fixtureDirectory,
      gameCheck ? 'lycansync-obs-test-d3d.exe' : 'lycansync-obs-test-windows.exe');
    assert(existsSync(fixturePath), 'buildWithBuildTestWindowsFirst');
    const events = [];
    let buffer = '';
    const ordinaryMethod = 'wgc-window';
    targetFixture = spawn(fixturePath, [],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    targetFixture.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        events.push(JSON.parse(buffer.slice(0, newline)));
        buffer = buffer.slice(newline + 1);
      }
    });
    targetFixture.stderr.on('data', (chunk) => diagnostics.push(String(chunk).slice(0, 250)));
    targetFixture.on('error', (error) => { void finish({ ok: false, error: error.message }); });
    const ready = await until(() => {
      if (targetFixture.exitCode !== null || targetFixture.signalCode !== null) throw new Error(`testWindowExited:${targetFixture.exitCode ?? targetFixture.signalCode}`);
      return events.find((event) => event.event === 'ready');
    }, 20000);
    testPhase = 'fixture-source-list';
    const snapshot = await targetHelper.listVideoSources();
    const selected = snapshot.sources.find((source) => source.windowId === ready.windowId);
    const other = snapshot.sources.find((source) => source.windowId === ready.otherWindowId);
    assert(selected && other && selected.title === other.title && selected.sourceId !== other.sourceId, 'sameTitleTestWindowsMissing');
    production.nativeVideoSourcesById = new Map(snapshot.sources.map((source) => [source.sourceId, source]));
    const statuses = [];
    manager.onSuspended = (state, event) => { statuses.push(event.suspended); production.nativeVideo.suspend(state, event); };
    if (repeatCheck) {
      let cyan = false;
      // 首次预热必须面对未注入的测试进程，不能用已共享过的游戏作为对照。
      const firstMode = process.env.LYCANSYNC_CAPTURE_REPEAT_PREWARM === '1' ? 'prewarmed' : 'cold';
      const repeatCount = Number(process.env.LYCANSYNC_CAPTURE_REPEAT_COUNT ?? 3);
      const prepareLeadMs = Number(process.env.LYCANSYNC_CAPTURE_PREPARE_LEAD_MS ?? 0);
      assert([3, 10].includes(repeatCount) && [0, 1500].includes(prepareLeadMs), 'invalidRepeatTestOptions');
      for (const mode of [firstMode, ...Array(repeatCount - 1).fill('restart')]) {
        testPhase = `repeat-${mode}`;
        let prepareDurationMs = 0;
        if (mode === 'prewarmed') {
          const preparationAt = performance.now();
          await manager.prepare(true);
          prepareDurationMs = Math.round(performance.now() - preparationAt);
          if (prepareLeadMs) await sleep(prepareLeadMs);
        }
        const settings = { hideCursor: false, hideBorder: false, windowMethod: 'auto' };
        const started = await renderer(`start(${JSON.stringify(selected.sourceId)}, undefined, 60, ${JSON.stringify(settings)})`);
        const state = manager.state;
        const resourcesBefore = await readResources(state);
        const before = await renderer('probe(960,540)');
        for (let index = 0; index < 10; index++) {
          if (index === 4) { targetFixture.stdin.write('toggle-color\n'); cyan = !cyan; }
          await sleep(400);
          const sample = await renderer('probe(960,540)');
          assert(sample.readyState === 'live' && sample.errors.length === 0 && sample.input.writeFailures === 0,
            'repeatPlaybackFailed');
          if (index === 3 || index === 9) assert(sample.pixel && sample.pixel[0] < 100
            && sample.pixel[1] > 120 && (cyan ? sample.pixel[2] > 160 : sample.pixel[2] < 120), 'repeatPixelsMismatch');
        }
        const after = await renderer('probe(960,540)');
        assert(after.presented > before.presented + 10, 'repeatFramesStalled');
        assert(state.captureMethod === (gameCheck ? 'game' : ordinaryMethod), 'repeatMethodMismatch');
        const resourcesAfter = await readResources(state);
        const stopped = await renderer('stop()');
        await until(() => !state.videoSessionId && !production.nativeVideo.current && !targetHelper.videoCapture);
        assert(stopped.readyState === 'ended' && manager.state === state && !state.closed, 'repeatStopUnconfirmed');
        const idle = await readResources(state);
        cases.push({ mode, actualMethod: state.captureMethod, firstFrameMs: started.firstFrameMs,
          prepareDurationMs, prepareLeadMs: mode === 'prewarmed' ? prepareLeadMs : 0,
          firstPresentedMs: started.firstPresentedMs, resources: resourceSummary(resourcesBefore, resourcesAfter),
          idleHostPrivateMiB: Math.round(idle.helper.privateMiB), handleCount: bridge.currentProcessHandleCount(),
          freshPixelsChecked: true, hostRetained: true });
      }
      assert(failures.length === 0, 'repeatCaptureFailure');
      await finish({ ok: true });
      return;
    }
    testPhase = 'window-start';
    const settings = { hideCursor: false, hideBorder: false, windowMethod: 'auto' };
    const started = await renderer(`start(${JSON.stringify(selected.sourceId)}, undefined, 60, ${JSON.stringify(settings)})`);
    testPhase = 'window-initial-color';
    const state = manager.state;
    let cyan = false;
    const selectedColorMatches = async () => { const sample = await renderer('probe(960,540)');
      windowSample = sample;
      return sample.pixel && sample.pixel[0] < 100 && sample.pixel[1] > 120
        && (cyan ? sample.pixel[2] > 160 : sample.pixel[2] < 120); };
    await until(selectedColorMatches);
    const initialWindow = await renderer('probe(960,540)');
    assert(captureEvidence.some(entry => entry.stage === 'obsSourceReady'
      && entry.captureMethod === (gameCheck ? 'game' : ordinaryMethod)), 'automaticWindowMethodMismatch');
    const reserved = await targetHelper.getDiagnostics();
    assert(reserved.state === 'running' && reserved.sessionId === state.videoSessionId, 'identityHelperReservationMismatch');
    const command = async (text, event) => {
      const before = events.length;
      targetFixture.stdin.write(`${text}\n`);
      return until(() => events.slice(before).find((entry) => entry.event === event));
    };
    let gameMapping;
    if (gameCheck) {
      const dimensions = await command('statistics', 'statistics');
      const source = captureEvidence.find(entry => entry.stage === 'obsSourceReady' && entry.captureMethod === 'game');
      assert(dimensions.width === source.sourceWidth && dimensions.height === source.sourceHeight
        && dimensions.clientWidth > 0 && dimensions.clientHeight > 0, 'gameSurfaceDimensionsUnavailable');
      const matches = dimensions.width === dimensions.clientWidth && dimensions.height === dimensions.clientHeight;
      if (!matches) assert(!production.nativeVideo.current.annotationFrameSize, 'unmappedGameSurfaceAdvertisedForAnnotations');
      gameMapping = { source: [dimensions.width, dimensions.height], client: [dimensions.clientWidth, dimensions.clientHeight] };
    }
    if (windowAnnotationCheck) {
      const annotation = createTestAnnotationOverlay();
      const { overlay } = annotation;
      const capture = production.nativeVideo.current;
      const paths = [{ id: 'after-cover', points: [[250, 500], [750, 500]], color: '#fff0a3' }];
      try {
        testPhase = 'window-annotation-activate';
        let activated = false;
        for (let attempt = 0; attempt < 3 && !activated; attempt += 1) {
          const before = events.length;
          targetFixture.stdin.write('activate\n');
          const activation = await until(() => events.slice(before).find(event => ['activated', 'activationDenied'].includes(event.event)));
          activated = activation.event === 'activated';
          if (!activated) await sleep(150);
        }
        assert(activated, 'windowAnnotationForegroundDenied');
        testPhase = 'window-annotation-position';
        const bounds = await waitForAnnotationBounds(capture);
        testPhase = 'window-annotation-show';
        const layer = await showTestAnnotation(overlay, capture, bounds);
        await until(selectedColorMatches);
        testPhase = 'window-annotation-move';
        await command('move', 'moved');
        await until(() => layer.isVisible() && layer.getContentBounds().x !== bounds.x);
        testPhase = 'window-annotation-cover';
        assert((await command(`place-cover:${ready.windowId}`, 'fullCoverChecked')).covered, 'testTargetNotCovered');
        await until(() => !layer.isVisible());
        await command('uncover', 'uncovered');
        overlay.update(capture.sessionId, paths);
        await until(() => layer.isVisible());
        testPhase = 'window-annotation-resize';
        await command('resize', 'resized');
        await until(() => !layer.isVisible());
        const resized = await waitForAnnotationBounds(capture);
        assert(resized.width > bounds.width && resized.height > bounds.height, 'windowAnnotationResizeNotObserved');
        const nextPath = { id: 'after-resize', points: [[250, 250], [750, 250]], color: '#ff737e' };
        overlay.update(capture.sessionId, [...paths, nextPath]);
        await until(() => layer.isVisible() && layer.getContentBounds().width === resized.width
          && layer.getContentBounds().height === resized.height);
        await until(() => layer.webContents.executeJavaScript(`(() => {
          const strokes = document.querySelectorAll(${annotationStrokeSelector});
          return strokes.length === 1 && strokes[0].dataset.strokeId === 'after-resize'
            && strokes[0].getAttribute('stroke') === '#ff737e';
        })()`));
        testPhase = 'window-annotation-minimize';
        await command('minimize', 'minimized');
        await until(() => !layer.isVisible());
        assert(!annotation.failure, annotation.failure);
        cases.push({ mode: 'window-annotation', exactCaptureSize: true, moved: true, covered: true, resized: true, minimized: true });
      } finally { overlay.stop(capture.sessionId); }
      await finish({ ok: true });
      return;
    }
    const frameRateChanges = [];
    const identityState = targetHelper.videoCapture;
    // 检查四档对应的原生节奏及回到标准；每次切换后变色，不能用旧纹理冒充恢复。
    for (const [id, custom] of [
      ['highFrameRate', { resolution: 1440, fps: 30 }],
      ['custom', { resolution: 1440, fps: 30 }],
      ['standard', { resolution: 1440, fps: 30 }],
      ['economy', { resolution: 1440, fps: 30 }],
      ['standard', { resolution: 1440, fps: 30 }],
    ]) {
      testPhase = `window-quality-${id}`;
      const configured = await renderer(`configureQuality(${JSON.stringify(id)},${JSON.stringify(custom)})`);
      const { fps } = configured.profile;
      assert(configured.changed && configured.sameTrack && configured.readyState === 'live', 'windowConfigurationReplacedTrack');
      assert(manager.state === state && state.maxFps === fps && targetHelper.videoCapture === identityState,
        'windowConfigurationReplacedIdentity');
      await command('toggle-color', 'colorChanged');
      cyan = !cyan;
      await until(selectedColorMatches);
      const before = await manager.getDiagnostics(state.videoSessionId);
      const beforeAt = performance.now();
      const pageBefore = await renderer('probe(960,540)');
      await sleep(1200);
      const after = await manager.getDiagnostics(state.videoSessionId);
      const intervalMs = performance.now() - beforeAt;
      const pageAfter = await renderer('probe(960,540)');
      const hostFps = Math.round((after.bridgeFrames - before.bridgeFrames) * 1000 / intervalMs);
      // 失败也保留本档计数，不能只在整轮成功后看到帧率，或把槽背压误判成渲染变慢。
      captureEvidence.push({ stage: 'testWindowFrameRateSample', atMs: Math.round(performance.now()),
        targetFps: fps, intervalMs: Math.round(intervalMs), hostFps,
        renderConfiguration: [before.obsRender.configuration, after.obsRender.configuration],
        renderedFrames: after.renderedFrames - before.renderedFrames,
        obsFrames: after.obsRender.totalFrames - before.obsRender.totalFrames,
        laggedFrames: after.obsRender.laggedFrames - before.obsRender.laggedFrames,
        bridgeFrames: after.bridgeFrames - before.bridgeFrames,
        bridgeDrops: after.bridgeDroppedFrames - before.bridgeDroppedFrames,
        receivedFrames: pageAfter.input.receivedFrames - pageBefore.input.receivedFrames,
        rendererDrops: pageAfter.input.backpressureDroppedFrames - pageBefore.input.backpressureDroppedFrames,
        completedWrites: pageAfter.input.completedWrites - pageBefore.input.completedWrites,
        presentedFrames: pageAfter.presented - pageBefore.presented });
      assert(hostFps >= fps * 0.75 && hostFps <= fps * 1.25, `windowFrameRateMismatch:${fps}:${hostFps}`);
      assert(pageAfter.presented > pageBefore.presented + 5 && pageAfter.input.submittedFrames > pageBefore.input.submittedFrames + 5
        && pageAfter.input.writeFailures === 0 && pageAfter.errors.length === 0, 'windowConfigurationStoppedPlayback');
      assert(pageAfter.width === initialWindow.width && pageAfter.height === initialWindow.height, 'smallWindowUpscaled');
      if (!gameCheck) {
        // 帧尺寸及中心颜色正常时，实际内容仍可能被放大裁切或缩到左上角。
        const { pixel } = await renderer('probe(1728,972)');
        assert(pixel && pixel[1] < 100 && (cyan ? pixel[0] > 160 && pixel[2] < 100 : pixel[2] > 160 && pixel[0] < 100),
          `windowQualityCornerMismatch:${configured.profile.height}`);
      }
      frameRateChanges.push({ targetFps: fps, cap: configured.profile.height,
        output: { width: pageAfter.width, height: pageAfter.height }, hostFps, freshPixelsChecked: true, encoderMeasured: false });
    }
    testPhase = 'window-rename';
    await command('rename', 'renamed');
    const refreshed = await targetHelper.listVideoSources();
    assert(refreshed.sources.some((source) => source.windowId === ready.windowId && source.sourceId === selected.sourceId), 'renamedWindowIdentityChanged');
    await until(selectedColorMatches);
    testPhase = 'window-minimize';
    const windowCoverage = [];
    if (windowCheck) {
      const target = await command(`check-cover:${window.getNativeWindowHandle().readBigUInt64LE()}`, 'coverChecked');
      assert(Number.isFinite(target.targetCenter?.x) && Number.isFinite(target.targetCenter?.y), 'testTargetCenterUnavailable');
      // 原生夹具返回物理坐标；接收窗显式覆盖目标中心，不依赖默认位置或主屏布局。
      const center = screen.screenToDipPoint(target.targetCenter);
      const bounds = window.getContentBounds();
      window.setContentBounds({ ...bounds, x: Math.round(center.x - bounds.width / 2), y: Math.round(center.y - bounds.height / 2) });
      window.moveTop();
      const covered = await command(`check-cover:${window.getNativeWindowHandle().readBigUInt64LE()}`, 'coverChecked');
      windowCoverage.push({ phase: 'before-minimize', ...covered });
      process.stdout.write(`${JSON.stringify({ phase: 'windowCoverBeforeMinimize', ...covered })}\n`);
      assert(covered.receiverCoversTarget, 'receiverDidNotCoverBeforeMinimize');
    }
    await command('minimize', 'minimized');
    await until(() => statuses.at(-1) === true);
    const pausedDiagnostics = await renderer('diagnostics()');
    assert(pausedDiagnostics.sourceKind === 'window' && pausedDiagnostics.captureSuspended === true
      && pausedDiagnostics.captureBackend === 'obsLibobs', 'windowPausedDiagnosticsMismatch');
    const paused = await renderer('probe(960,540)');
    await sleep(1200);
    const pauseEnd = await renderer('probe(960,540)');
    assert(paused.muted && pauseEnd.muted && pauseEnd.input.submittedFrames === paused.input.submittedFrames
      && pauseEnd.input.completedWrites === paused.input.completedWrites, 'minimizedWindowStillWritesFrames');
    testPhase = 'window-restore';
    await command('restore', 'restored');
    await until(() => statuses.at(-1) === false);
    if (windowCheck) {
      const covered = await command(`check-cover:${window.getNativeWindowHandle().readBigUInt64LE()}`, 'coverChecked');
      windowCoverage.push({ phase: 'after-restore', ...covered });
      assert(covered.receiverCoversTarget, 'receiverDidNotCoverAfterRestore');
    }
    try { await until(selectedColorMatches); }
    catch (error) {
      // 失败时直接读取同一个受控来源，区分取图污染和 Electron 交付污染；不放宽原断言。
      const probePath = resolve(prepared, '../cmake-build/test-tools/lycansync-window-isolation-test.exe');
      if (windowCheck && existsSync(probePath)) {
        const probeArguments = [resolve(prepared, 'obs-plugins/64bit/win-capture.dll'),
          resolve(prepared, 'data/obs-plugins/win-capture'), resolve(app.getPath('userData'), 'native-source-check'),
          '--observe-test-window', ready.windowId];
        try {
          const { stdout } = await promisify(execFile)(probePath, probeArguments, { cwd: resolve(prepared, 'bin/64bit'), timeout: 12000, windowsHide: true });
          diagnostics.push(`native-source-check:${stdout.trim().slice(-500)}`);
        } catch (failure) { diagnostics.push(`native-source-check:${String(failure.stdout ?? failure.message).trim().slice(-500)}`); }
      }
      throw error;
    }
    const restoredDiagnostics = await renderer('diagnostics()');
    assert(restoredDiagnostics.sourceKind === 'window' && restoredDiagnostics.captureSuspended === false,
      'windowRestoredDiagnosticsMismatch');
    testPhase = 'window-stop';
    await renderer('stop()');
    await until(() => !manager.state?.videoSessionId && !production.nativeVideo.current && !targetHelper.videoCapture);
    assert(manager.state === state && !state.videoSessionId && !state.closed, 'windowNormalStopWasForced');
    const reopenedSources = await targetHelper.listVideoSources();
    production.nativeVideoSourcesById = new Map(reopenedSources.sources.map((source) => [source.sourceId, source]));
    testPhase = 'window-restart-minimized';
    await command('minimize', 'minimized');
    await renderer(`start(${JSON.stringify(selected.sourceId)}, undefined, undefined, undefined, true)`);
    const minimizedStart = await renderer('probe(960,540)');
    assert(minimizedStart.muted && minimizedStart.input.submittedFrames === 0 && minimizedStart.input.completedWrites === 0,
      'minimizedStartupExpectedOnlyPauseStatus');
    await command('restore', 'restored');
    await until(selectedColorMatches);
    assert(!(await renderer('probe(960,540)')).muted, 'restoredWindowStillPaused');
    testPhase = 'window-close';
    await command('close', 'targetClosed');
    await until(() => !manager.state?.videoSessionId && !production.nativeVideo.current && !targetHelper.videoCapture);
    const ended = await renderer('probe(960,540)');
    assert(ended.readyState === 'ended' && ended.errors.includes('captureTargetClosed'), 'windowClosureNotEnded');
    const remaining = await targetHelper.listVideoSources();
    assert(remaining.sources.some((source) => source.windowId === ready.otherWindowId)
      && !remaining.sources.some((source) => source.windowId === ready.windowId), 'otherWindowWasTakenOver');
    assert(failures.length === 1 && failures[0].code === 'captureTargetClosed', 'unexpectedWindowFailure');
    cases.push({ mode: gameCheck ? 'controlled-d3d-game' : 'window', actualMethod: gameCheck ? 'game' : ordinaryMethod,
      pixelsChecked: true, diagnosticsChecked: true, firstFrameMs: started.firstFrameMs, frameRateChanges, windowCoverage,
      ...(gameMapping && { gameMapping }),
      windowActions: ['same-title', 'rename-and-refresh', 'minimize', 'restore', 'stop-and-reopen', 'close-without-takeover'],
      helperExitCode: state.child.exitCode, helperSignal: state.child.signalCode,
      handleCount: bridge.currentProcessHandleCount() });
    await finish({ ok: true });
    return;
  }
  async function runCase(mode) {
    process.stdout.write(`${JSON.stringify({ phase: 'caseStarting', mode })}\n`);
    const started = await renderer(`start(${JSON.stringify(sourceId)})`);
    process.stdout.write(`${JSON.stringify({ phase: 'pageStarted', started })}\n`);
    const state = manager.state;
    assert(state?.helperVersion === '32.2.2', 'actualObsVersionMissing');
    let pixelsChecked = false;
    if (mode !== 'receiver-failure' && mode !== 'helper-exit') {
      await until(async () => { const p = await probe(); return p.pixel && p.pixel[0] > 150 && p.pixel[1] < 70 && p.pixel[2] > 100; });
      await renderer('markerCyan()');
      await until(async () => { const p = await probe(); return p.pixel && p.pixel[0] < 80 && p.pixel[1] > 130 && p.pixel[2] > 130; });
      pixelsChecked = true;
    }
    if (resourceCheck) await sleep(2000);
    const resourcesBefore = resourceCheck ? await readResources(state) : undefined;
    const before = await manager.getDiagnostics(state.videoSessionId);
    const nativeBeforeAt = performance.now();
    const pageBefore = await probe();
    const pageBeforeAt = performance.now();
    const durationMs = cases.length === 0 && !qualityCheck ? 15000 : 1000;
    await sleep(durationMs);
    const after = await manager.getDiagnostics(state.videoSessionId);
    const nativeIntervalMs = performance.now() - nativeBeforeAt;
    const page = await probe();
    const intervalMs = performance.now() - pageBeforeAt;
    const resourcesAfter = resourceCheck ? await readResources(state) : undefined;
    assert(page.input.submittedFrames > pageBefore.input.submittedFrames + 5
      && page.presented > pageBefore.presented + 5, 'pageStoppedPresentingFrames');
    assert(page.errors.length === 0 && page.input.writeFailures === 0, 'unexpectedPageFailure');
    const qualityChanges = [];
    if (qualityCheck) {
      for (const [id, custom] of [
        ['standard', { resolution: 1080, fps: 60 }],
        ['custom', { resolution: 1440, fps: 60 }],
        ['custom', { resolution: 1440, fps: 120 }],
        ['economy', { resolution: 1440, fps: 120 }],
        ['standard', { resolution: 1440, fps: 120 }],
      ]) {
        process.stdout.write(`${JSON.stringify({ phase: 'qualityChanging', id, ...custom })}\n`);
        const configured = await renderer(`configureQuality(${JSON.stringify(id)},${JSON.stringify(custom)})`);
        const { width, height, fps } = configured.profile;
        process.stdout.write(`${JSON.stringify({ phase: 'qualityConfigured', width, height, fps })}\n`);
        assert(configured.changed && configured.sameTrack && configured.readyState === 'live', 'qualityReplacedTrack');
        assert(manager.state === state && state.maxFps === fps && state.resolution.width === width
          && state.resolution.height === height, 'qualityReplacedCaptureSession');
        assert(configured.encodings[0].maxFramerate === fps, 'qualitySenderLimitMismatch');
        await renderer('markerMagenta()');
        await until(async () => { const p = await probe(); return p.pixel && p.pixel[0] > 150 && p.pixel[1] < 70 && p.pixel[2] > 100; });
        await renderer('markerCyan()');
        await until(async () => { const p = await probe(); return p.pixel && p.pixel[0] < 80 && p.pixel[1] > 130 && p.pixel[2] > 130; });
        await sleep(250);
        const nativeStart = await manager.getDiagnostics(state.videoSessionId);
        const nativeStartAt = performance.now();
        const pageStart = await probe();
        const pageStartAt = performance.now();
        await sleep(1500);
        const nativeEnd = await manager.getDiagnostics(state.videoSessionId);
        const nativeMs = performance.now() - nativeStartAt;
        const pageEnd = await probe();
        const pageMs = performance.now() - pageStartAt;
        assert(pageEnd.input.submittedFrames > pageStart.input.submittedFrames + 10
          && pageEnd.presented > pageStart.presented + 10, 'qualityStoppedFrames');
        assert(pageEnd.errors.length === 0 && pageEnd.input.writeFailures === 0, 'qualityPageFailure');
        const hostFps = Math.round((nativeEnd.bridgeFrames - nativeStart.bridgeFrames) * 1000 / nativeMs);
        const sourceScale = Math.min(1, width / (display.bounds.width * display.scaleFactor), height / (display.bounds.height * display.scaleFactor));
        const expectedWidth = Math.floor(display.bounds.width * display.scaleFactor * sourceScale);
        const expectedHeight = Math.floor(display.bounds.height * display.scaleFactor * sourceScale);
        assert(Math.abs(pageEnd.width - expectedWidth) <= 1 && Math.abs(pageEnd.height - expectedHeight) <= 1, 'qualityContentSizeMismatch');
        qualityChanges.push({ targetFps: fps, cap: { width, height }, output: { width: pageEnd.width, height: pageEnd.height },
          hostFps, freshPixelsChecked: true, encoderMeasured: false,
          submittedFps: Math.round((pageEnd.input.submittedFrames - pageStart.input.submittedFrames) * 1000 / pageMs),
          presentedFps: Math.round((pageEnd.presented - pageStart.presented) * 1000 / pageMs) });
      }
    }
    if (mode === 'receiver-failure') {
      ipcMain.emit('media:native-video:receiver-error', { sender: window.webContents },
        { sessionId: state.videoSessionId, message: 'controlledReceiverFailure' });
    } else if (mode === 'helper-exit') state.child.kill();
    if (mode === 'receiver-failure' || mode === 'helper-exit') {
      await until(async () => (await probe()).errors.length > 0);
    }
    const stopStart = performance.now();
    const stopped = await renderer('stop()');
    await until(() => !manager.state?.videoSessionId && !production.nativeVideo.current);
    assert(stopped.readyState === 'ended', 'generatedTrackNotEnded');
    if (mode === 'helper-exit') {
      assert(state.closed && (state.child.exitCode !== null || state.child.signalCode !== null)
        && openTextureHosts === 0, 'helperExitNotConfirmed');
    } else if (mode === 'receiver-failure') {
      assert(state.closed || (manager.state === state && !state.videoSessionId), 'failedReceiverCaptureNotStopped');
    } else assert(manager.state === state && !state.closed, 'successfulStopDidNotRetainHost');
    assert(page.presented > 0 && page.width > 0 && page.height > 0, 'pageDidNotPresentContent');
    cases.push({ mode, engine: 'obs', pixelsChecked, qualityChanges,
      helperVersion: after.helperVersion,
      nativeWidth: state.resolution.width, nativeHeight: state.resolution.height,
      outputWidth: page.width, outputHeight: page.height,
      resources: resourceCheck ? resourceSummary(resourcesBefore, resourcesAfter) : undefined,
      firstFrameMs: started.firstFrameMs, framesSubmitted: page.input.submittedFrames,
      framesPresented: page.presented, hostFps: Math.round((after.bridgeFrames - before.bridgeFrames) * 1000 / nativeIntervalMs),
      nativeIntervalMs: Math.round(nativeIntervalMs),
      intervalMs: Math.round(intervalMs),
      submittedFps: Math.round((page.input.submittedFrames - pageBefore.input.submittedFrames) * 1000 / intervalMs),
      presentedFps: Math.round((page.presented - pageBefore.presented) * 1000 / intervalMs),
      slotDrops: after.bridgeDroppedFrames,
      stopMs: Math.round(performance.now() - stopStart),
      helperExitCode: state.child.exitCode, hostRetained: manager.state === state && !state.closed,
      handleCount: bridge.currentProcessHandleCount() });
    process.stdout.write(`${JSON.stringify({ phase: 'caseComplete', ...cases.at(-1) })}\n`);
    await sleep(200);
  }
  for (const mode of resourceCheck || qualityCheck ? ['success'] : ['success', 'success', 'receiver-failure', 'success', 'helper-exit', 'success']) await runCase(mode);
  assert(resourceCheck || qualityCheck ? failures.length === 0 : failures.length === 2 && failures[0].code === 'controlledReceiverFailure'
    && failures[1].code.startsWith('obsCaptureHostExited:'), 'unexpectedCaptureFailures');
  assert(cases.at(-1).handleCount <= cases[0].handleCount + 4, 'mainHandleCountKeptGrowing');
  assert(!diagnostics.some((message) => /Uncaught|Double destroy/.test(message)), 'unexpectedRuntimeDiagnostic');
  {
    assert(existsSync(resolve(app.getPath('userData'), 'obs-capture/32.2.2/win-capture')), 'pluginConfigDirectoryMissing');
    assert(!existsSync(resolve(prepared, 'obs-plugins/64bit/win-capture')), 'pluginCachePollutedRuntime');
  }
  await finish({ ok: true });
}).catch((error) => finish({ ok: false, error: String(error.message).slice(0, 220) }));
process.stdin.on('data', (chunk) => { if (String(chunk).includes('abort')) void finish({ ok: false, error: 'testAborted' }); });
process.on('uncaughtException', (error) => { void finish({ ok: false, error: String(error.message).slice(0, 220) }); });
