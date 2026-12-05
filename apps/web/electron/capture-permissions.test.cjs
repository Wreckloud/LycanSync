const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { runInNewContext } = require('node:vm');
const { matchNativeVideoSourceThumbnails, monitorDisplayId, createNativeThumbnailCache } = require('./native-video-thumbnails.cjs');

test('授权说明只接收当前主页面的本次答复，停止后清理监听', async () => {
  const source = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf('function confirmTemporaryCaptureAccess(');
  const end = source.indexOf('const captureAccess =', start);
  const ipcMain = new EventEmitter(), contents = new EventEmitter(), messages = [];
  const frame = { detached: false, send: (...args) => messages.push(args) };
  Object.assign(contents, { mainFrame: frame, isDestroyed: () => false, isCrashed: () => false });
  const context = { ipcMain, mainWindow: { isDestroyed: () => false, webContents: contents }, closing: false,
    randomUUID: () => 'current-request', trustedSender: event => event.sender === contents };
  runInNewContext(source.slice(start, end), context);
  const controller = new AbortController();
  const response = context.confirmTemporaryCaptureAccess(controller.signal);
  assert.deepEqual(messages, [['media:capture-access:prompt', 'current-request', true]]);
  const channel = 'media:capture-access:answer';
  ipcMain.emit(channel, { sender: contents, senderFrame: {} }, 'current-request', true);
  ipcMain.emit(channel, { sender: contents, senderFrame: frame }, 'old-request', true);
  assert.equal(ipcMain.listenerCount(channel), 1);
  controller.abort();
  assert.equal(await response, false);
  assert.equal(ipcMain.listenerCount(channel), 0);
  assert.deepEqual(messages.at(-1), ['media:capture-access:prompt', 'current-request', false]);
  const allowed = context.confirmTemporaryCaptureAccess(new AbortController().signal);
  ipcMain.emit(channel, { sender: contents, senderFrame: frame }, 'current-request', true);
  assert.equal(await allowed, true);
  assert.equal(ipcMain.listenerCount(channel), 0);
});

test('共享来源 IPC 保留最小化的普通窗口及其身份', async () => {
  const source = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf("ipcMain.handle('media:video-sources'");
  const end = source.indexOf("ipcMain.handle('media:video-source:prepare'", start);
  let handler;
  const window = { sourceId: 'window:1:0', kind: 'window', windowId: '10', minimized: true };
  const snapshot = { discoveryId: 'helper', revision: 2, sources: [window, { sourceId: 'monitor:1:0', kind: 'monitor' }] };
  const context = { ipcMain: { handle: (_name, callback) => { handler = callback; } },
    trustedSender: () => true, closing: false, currentActivity: null, performance,
    mediaHelper: { listVideoSources: async () => snapshot }, nativeVideoSourcesById: null,
    prepareObsCapture() {}, recordSourceTiming() {} };
  runInNewContext(source.slice(start, end), context);
  assert.equal(await handler({}), snapshot);
  assert.equal(context.nativeVideoSourcesById.get(window.sourceId), window);
});

for (const platform of ['win32', 'linux']) test(`${platform} 缩略图 IPC 保留窗口身份，同标题窗口分别匹配并校验字段`, async () => {
  const source = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf("ipcMain.handle('media:video-source-thumbnails'");
  const end = source.indexOf("ipcMain.handle('settings:screen-share:support'", start);
  let handler;
  let calls = 0;
  let windowCalls = 0;
  const sources = ['10', '20'].map((windowId, index) => ({ sourceId: `window:1:${index}`,
    kind: 'window', title: 'Same browser title', windowId }));
  runInNewContext(source.slice(start, end), {
    ipcMain: { handle: (_name, callback) => { handler = callback; } },
    trustedSender: () => true, closing: false, performance, Buffer, screen: {}, process: { platform },
    nativeSourceThumbnails: { load: async (_state, source) => { windowCalls++;
      assert.ok(sources.includes(source));
      return [{ sourceId: source.sourceId, thumbnail: 'data:image/jpeg;base64,' + Buffer.from(source.windowId).toString('base64') }];
    } },
    recordSourceTiming() {}, writeMediaDiagnostic: async () => {},
    captureSourceType: source => source.id.startsWith('window:') ? 'window' : 'screen',
    matchNativeVideoSourceThumbnails, monitorDisplayId,
    loadNativeThumbnailBatch: createNativeThumbnailCache(),
    mediaHelper: { videoSourceSnapshot: { state: { alive: true } } },
    nativeVideoSourcesById: new Map(sources.map(source => [source.sourceId, source])),
    desktopCapturer: { getSources: async () => {
      calls++;
      return ['10', '20'].map(id => ({ id: `window:${id}:0`, name: 'Same browser title', display_id: '',
        thumbnail: { isEmpty: () => false, toJPEG: () => Buffer.from(id) } }));
    } },
  });
  assert.deepEqual(Array.from(await handler({}, sources)), [
    { sourceId: 'window:1:0', thumbnail: 'data:image/jpeg;base64,MTA=' },
    { sourceId: 'window:1:1', thumbnail: 'data:image/jpeg;base64,MjA=' },
  ]);
  await assert.rejects(handler({}, [{ ...sources[0], windowId: '-1' }]), /请求参数无效/);
  assert.equal(calls, platform === 'win32' ? 0 : 1);
  assert.equal(windowCalls, platform === 'win32' ? 2 : 0);
});

test('Windows 显示器预览只使用当前发现的显示器，坐标失效时丢弃旧结果', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.handle('media:video-source-thumbnails'");
  const end = main.indexOf("ipcMain.handle('settings:screen-share:support'", start);
  const display = { sourceId: 'monitor:1:0', kind: 'monitor', title: 'Display', width: 1920, height: 1080,
    monitorOrigin: { x: -1920, y: 0 } };
  const registry = new Map([[display.sourceId, display]]);
  let handler, finish;
  runInNewContext(main.slice(start, end), {
    ipcMain: { handle: (_name, callback) => { handler = callback; } },
    trustedSender: () => true, closing: false, performance, process: { platform: 'win32' },
    mediaHelper: { videoSourceSnapshot: { state: { alive: true } } }, nativeVideoSourcesById: registry,
    writeMediaDiagnostic: () => assert.fail('Preview should not fail'),
    nativeSourceThumbnails: { load: (_state, source) => {
      assert.equal(source, display);
      return new Promise(resolve => { finish = () => resolve([{ sourceId: display.sourceId, thumbnail: 'preview' }]); });
    } },
  });
  const current = handler({}, [display]);
  finish();
  assert.deepEqual(Array.from(await current), [{ sourceId: display.sourceId, thumbnail: 'preview' }]);
  const stale = handler({}, [display]);
  registry.set(display.sourceId, { ...display, monitorOrigin: { x: 0, y: 0 } });
  finish();
  assert.deepEqual(Array.from(await stale), []);
  finish = undefined;
  assert.deepEqual(Array.from(await handler({}, [display])), []);
  assert.equal(finish, undefined);
});

test('桌面误调用 Chromium 共享时明确拒绝，不枚举来源或启动采集', () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const deny = main.slice(main.indexOf('function denyCapture('), main.indexOf('async function finishClose('));
  const configure = main.slice(main.indexOf('function configurePermissions('), main.indexOf('if (!app.requestSingleInstanceLock('));
  let handler;
  const callbacks = [];
  const desktopSession = {
    setPermissionCheckHandler() {}, setPermissionRequestHandler() {},
    setDisplayMediaRequestHandler(value) { handler = value; },
  };
  const realm = runInNewContext(`${deny}\n${configure}\nconfigurePermissions(); ({ TypeError });`, {
    session: { defaultSession: desktopSession },
  });
  handler({ videoRequested: true, audioRequested: false }, (response) => callbacks.push(response));
  handler({ videoRequested: true, audioRequested: true }, (response) => callbacks.push(response));
  assert.equal(callbacks.length, 2);
  callbacks.forEach((response) => assert.equal(Object.keys(response).length, 0));
  // Electron 的已知取消异常仍限于这一种；其他调用错误必须显式传播。
  assert.doesNotThrow(() => handler({}, () => {
    throw new realm.TypeError('Video was requested, but no video stream was provided');
  }));
  const failure = new Error('unexpected failure');
  assert.throws(() => handler({}, () => { throw failure; }), (error) => error === failure);
});

test('preload 仅提供原生共享接口，不再暴露旧来源选择 IPC', () => {
  let bridge;
  runInNewContext(readFileSync(join(__dirname, 'preload.cjs'), 'utf8'), {
    process: { platform: 'win32' },
    require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } }, ipcRenderer: { on: () => {} } }),
  });
  assert.equal(typeof bridge.startNativeVideo, 'function');
  assert.equal(typeof bridge.listNativeVideoSources, 'function');
  assert.equal('selectSource' in bridge, false);
  assert.equal('onSources' in bridge, false);
});

test('声音输出选择仅允许受信任主窗口，摄像头和外部页面仍拒绝', () => {
  const source = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf('function configurePermissions(');
  const end = source.indexOf('if (!app.requestSingleInstanceLock(', start);
  const contents = {};
  let check, request;
  runInNewContext(`${source.slice(start, end)}\nconfigurePermissions();`, {
    session: { defaultSession: {
      setPermissionCheckHandler: value => { check = value; },
      setPermissionRequestHandler: value => { request = value; },
      setDisplayMediaRequestHandler() {},
    } }, mainWindow: { webContents: contents }, trustedUrl: url => url === 'app://trusted', denyCapture() {},
  });
  assert.equal(check(contents, 'speaker-selection', 'app://trusted', {}), true);
  assert.equal(check({}, 'speaker-selection', 'app://trusted', {}), false);
  assert.equal(check(contents, 'speaker-selection', 'https://untrusted', {}), false);
  assert.equal(check(contents, 'media', 'app://trusted', { mediaType: 'video' }), false);
  let allowed;
  request(contents, 'speaker-selection', value => { allowed = value; }, { requestingUrl: 'app://trusted' });
  assert.equal(allowed, true);
  request(contents, 'media', value => { allowed = value; }, { requestingUrl: 'app://trusted', mediaTypes: ['video'] });
  assert.equal(allowed, false);
});

test('退出尚未完成媒体清理时阻止关闭，完成后允许 app.quit 关闭窗口', () => {
  const source = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf("mainWindow.on('close'");
  const end = source.indexOf("mainWindow.on('maximize'", start);
  for (const completed of [false, true]) {
    let close;
    let prevented = false;
    runInNewContext(source.slice(start, end), {
      mainWindow: { on: (_name, callback) => { close = callback; } },
      canClose: false, closing: true, allowQuitAfterMediaHelper: completed,
    });
    close({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, !completed);
  }
});
