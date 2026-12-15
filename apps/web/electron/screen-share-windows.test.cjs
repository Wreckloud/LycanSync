const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { createScreenShareWindows } = require('./screen-share-windows.cjs');

const firstId = '11111111-1111-4111-8111-111111111111';
const secondId = '22222222-2222-4222-8222-222222222222';
const details = (id = firstId) => ({ url: `lycan://app/viewer.html#${id}`, frameName: `lycan-viewer-${id}`, disposition: 'new-window' });

function fixture() {
  class Window extends EventEmitter {
    visible = true;
    minimized = false;
    maximized = false;
    focused = true;
    pinned = false;
    destroyed = false;
    messages = [];
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: 'lycan://app/' },
      isDestroyed: () => this.destroyed,
      send: (channel, payload) => this.messages.push({ channel, payload }),
      setWindowOpenHandler: (callback) => { this.open = callback; },
    });
    setMenu() {}
    show() { this.visible = true; this.emit('show'); }
    isVisible() { return this.visible; }
    isMinimized() { return this.minimized; }
    isFocused() { return this.focused; }
    focus() { this.focused = true; }
    restore() { this.minimized = false; this.emit('restore'); }
    minimize() { this.minimized = true; this.emit('minimize'); }
    maximize() { this.maximized = true; this.emit('maximize'); }
    unmaximize() { this.maximized = false; this.emit('unmaximize'); }
    isFullScreen() { return this.fullscreen === true; }
    setFullScreen(value) { this.fullscreen = value; }
    isMaximized() { return this.maximized; }
    getSize() { return this.size ?? [760, 520]; }
    getBounds() {
      const [width, height] = this.getSize();
      const [x, y] = this.position ?? [0, 0];
      return { x, y, width, height };
    }
    setBounds({ x, y, width, height }) { this.position = [x, y]; this.size = [width, height]; }
    setMinimumSize(width, height) { this.minimum = [width, height]; }
    drag(bounds, edge = 'bottom-right') {
      this.emit('will-resize', {}, bounds, { edge });
      this.setBounds({ ...this.getBounds(), ...bounds });
      this.emit('resized');
    }
    setOpacity(value) { this.opacity = value; }
    setPosition(x, y) { this.position = [x, y]; }
    isAlwaysOnTop() { return this.pinned; }
    moveTop() { this.raised = (this.raised ?? 0) + 1; }
    setAlwaysOnTop(value, level) { this.level = level; this.pinned = value; this.emit('always-on-top-changed'); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  }
  const main = new Window();
  const manager = createScreenShareWindows(() => ({ x: 0, y: 0, width: 1920, height: 1080 }));
  manager.attach(main);
  const event = (window) => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  function create(id = firstId, watching = false) {
    const request = details(id);
    if (watching) request.frameName = `lycan-watching-${id}`;
    const result = main.open(request);
    assert.equal(result.action, 'allow');
    const child = new Window();
    child.visible = false;
    child.pinned = result.overrideBrowserWindowOptions.alwaysOnTop;
    child.webContents.mainFrame.url = request.url;
    main.webContents.emit('did-create-window', child, request);
    return { child, options: result.overrideBrowserWindowOptions, ready: () => manager.ready(event(child)) };
  }
  return { manager, main, create, event, Window };
}

test('弹出观看默认置顶、无边框并沿用请求尺寸，远控保持原生窗口和 960x600', () => {
  const f = fixture();
  const watching = f.create(firstId, true);
  const control = f.create(secondId);
  assert.equal(watching.options.alwaysOnTop, true);
  assert.equal(watching.options.minWidth, 480);
  assert.equal(watching.options.width, undefined);
  assert.equal(watching.options.height, undefined);
  assert.equal(watching.options.frame, false);
  assert.equal(watching.options.titleBarStyle, undefined);
  assert.equal(watching.options.titleBarOverlay, undefined);
  assert.equal(control.options.width, 960);
  assert.equal(control.options.height, 600);
  assert.equal(control.options.frame, true);
  assert.equal(control.options.titleBarStyle, undefined);
  assert.equal(control.options.titleBarOverlay, undefined);
  assert.deepEqual(watching.ready(), { visible: true, focused: true, pinned: true, maximized: false });
  f.manager.layout(f.event(watching.child), 'cards');
  assert.deepEqual(watching.child.getSize(), [760, 240]);
  assert.throws(() => f.manager.layout(f.event(f.main), 'cards'), /请求来源无效/);
  assert.equal(control.ready().pinned, false);
  assert.equal(f.manager.pin(f.event(watching.child), false).pinned, false);
  assert.equal(f.manager.pin(f.event(watching.child), true).pinned, true);
  assert.equal(f.main.isAlwaysOnTop(), false);
  assert.equal(control.child.isAlwaysOnTop(), false);
});

test('增强置顶只在图钉生效时提到前面，取消置顶后唤回不会强制置顶', () => {
  const f = fixture();
  const { child, ready } = f.create(firstId, true);
  const event = f.event(child);
  assert.throws(() => f.manager.enhancePin(event, true), /不可用/);
  ready();
  const control = f.create(secondId);
  control.ready();
  assert.throws(() => f.manager.enhancePin(f.event(control.child), true), /不可用/);
  assert.throws(() => f.manager.enhancePin(event, 1), /设置无效/);
  f.manager.focus(firstId);
  assert.equal(child.raised, undefined);
  child.pinned = false;
  assert.deepEqual(f.manager.enhancePin(event, true), { requested: true, pinned: true });
  assert.equal(child.level, 'screen-saver');
  assert.equal(child.raised, 1);
  child.emit('blur');
  assert.equal(child.raised, 1);
  f.manager.focus(firstId);
  assert.equal(child.raised, 2);
  f.manager.pin(event, false);
  assert.deepEqual(f.manager.enhancePin(event, false), { requested: false, pinned: false });
  assert.deepEqual(f.manager.enhancePin(event, true), { requested: false, pinned: false });
  f.manager.focus(firstId);
  assert.equal(child.raised, 2);
  f.manager.pin(event, true);
  assert.equal(child.level, 'screen-saver');
  assert.equal(child.raised, 3);
  f.manager.enhancePin(event, false);
  assert.equal(child.level, undefined);
  assert.equal(child.isAlwaysOnTop(), true);
  f.manager.focus(firstId);
  assert.equal(child.raised, 3);
});

test('增强置顶读回失败只清除一次旧状态，持续失败时不强行提到前面', () => {
  const f = fixture();
  const { child, ready } = f.create(firstId, true);
  ready();
  const calls = [];
  child.setAlwaysOnTop = (enabled, level) => {
    calls.push([enabled, level]);
    child.pinned = false;
    child.emit('always-on-top-changed', {}, enabled);
  };
  assert.deepEqual(f.manager.enhancePin(f.event(child), true), { requested: true, pinned: false });
  assert.deepEqual(calls, [[true, 'screen-saver'], [false, undefined], [true, 'screen-saver']]);
  assert.equal(child.messages.at(-1).payload.pinned, false);
  f.manager.focus(firstId);
  assert.equal(child.raised, undefined);
});

test('不透明度只允许已就绪的普通观看窗在 40% 至 100% 内调整', () => {
  const f = fixture();
  const { child, ready } = f.create(firstId, true);
  const event = f.event(child);
  assert.throws(() => f.manager.opacity(event, 70), /不可用/);
  ready();
  const control = f.create(secondId);
  control.ready();
  assert.throws(() => f.manager.opacity(f.event(control.child), 70), /不可用/);
  assert.throws(() => f.manager.opacity(f.event(f.main), 70), /请求来源无效/);
  for (const value of [39, 101, NaN, '75', 55.5]) {
    assert.throws(() => f.manager.opacity(event, value), /不透明度无效/);
  }
  for (const value of [40, 75, 100]) {
    f.manager.opacity(event, value);
    assert.equal(child.opacity, value / 100);
  }
});

test('单画面在旧下限贴合比例，回到普通尺寸允许自由缩放', () => {
  const f = fixture();
  const { child, ready } = f.create(firstId, true);
  ready();
  const event = f.event(child);
  f.manager.layout(event, 'single', 16 / 9);
  assert.deepEqual(child.minimum, [320, 180]);
  child.drag({ width: 480, height: 240 }, 'right');
  assert.deepEqual(child.getSize(), [427, 240]);
  child.drag({ width: 320, height: 240 }, 'right');
  assert.deepEqual(child.getSize(), [320, 180]);
  f.manager.layout(event, 'toggle');
  assert.deepEqual(child.getSize(), [760, 520]);
  f.manager.layout(event, 'toggle');
  assert.deepEqual(child.getSize(), [320, 180]);
  child.drag({ width: 628, height: 405 });
  assert.deepEqual(child.getSize(), [628, 405]);
  f.manager.layout(event, 'toggle');
  f.manager.layout(event, 'regular');
  assert.deepEqual(child.getSize(), [628, 405]);
  assert.deepEqual(child.minimum, [480, 240]);
});

test('迷你窗在屏幕角落展开成员，选画面恢复原位，手动拉大则保留新大小', () => {
  const f = fixture();
  const { child, ready } = f.create(firstId, true);
  ready();
  const event = f.event(child);
  f.manager.layout(event, 'single', 16 / 9);
  const mini = { x: 1600, y: 900, width: 320, height: 180 };
  child.drag(mini);
  f.manager.layout(event, 'cards');
  assert.deepEqual(child.getBounds(), { x: 1440, y: 840, width: 480, height: 240 });
  f.manager.layout(event, 'single', 16 / 9);
  assert.deepEqual(child.getBounds(), mini);
  f.manager.layout(event, 'single', 9 / 16);
  assert.deepEqual(child.getSize(), [180, 320]);
  f.manager.layout(event, 'cards');
  child.drag({ width: 640, height: 420 });
  f.manager.layout(event, 'single', 16 / 9);
  assert.deepEqual(child.getSize(), [640, 420]);
});

test('仅已就绪的观看窗接受有效布局，最大化时不切小窗', () => {
  const f = fixture();
  const { child, ready } = f.create(firstId, true);
  const event = f.event(child);
  assert.throws(() => f.manager.layout(event, 'single', 1), /不可用/);
  ready();
  const control = f.create(secondId);
  control.ready();
  assert.throws(() => f.manager.layout(f.event(control.child), 'single', 1), /不可用/);
  assert.throws(() => f.manager.layout(event, 'other'), /布局无效/);
  for (const ratio of [NaN, Infinity, 0, -1, '1']) {
    assert.throws(() => f.manager.layout(event, 'single', ratio), /比例无效/);
  }
  f.manager.layout(event, 'single', 4 / 3);
  child.maximize();
  f.manager.layout(event, 'toggle');
  assert.deepEqual(child.getSize(), [760, 520]);
  child.unmaximize();
  f.manager.layout(event, 'toggle');
  assert.deepEqual(child.getSize(), [320, 240]);
  f.manager.layout(event, 'single', 20);
  assert.deepEqual(child.getSize(), [1920, 180]);
});

test('观看窗口可最小化并切换最大化，未就绪、远控和主窗无权操作', () => {
  const f = fixture();
  const watching = f.create(firstId, true);
  const control = f.create(secondId);
  assert.throws(() => f.manager.minimize(f.event(watching.child)), /不可用/);
  assert.throws(() => f.manager.toggleMaximize(f.event(watching.child)), /不可用/);
  assert.throws(() => f.manager.minimize(f.event(f.main)), /请求来源无效/);
  assert.throws(() => f.manager.toggleMaximize(f.event(f.main)), /请求来源无效/);
  watching.ready(); control.ready();
  assert.throws(() => f.manager.minimize(f.event(control.child)), /不可用/);
  assert.throws(() => f.manager.toggleMaximize(f.event(control.child)), /不可用/);
  f.manager.toggleMaximize(f.event(watching.child));
  assert.equal(watching.child.isMaximized(), true);
  f.manager.toggleMaximize(f.event(watching.child));
  assert.equal(watching.child.isMaximized(), false);
  f.manager.minimize(f.event(watching.child));
  assert.equal(watching.child.isMinimized(), true);
  f.manager.closeAll();
});

test('拖动画面仅允许合法窗内起点，最大化时不移动，远控窗不能调用', () => {
  const f = fixture(), watching = f.create(firstId, true), control = f.create(secondId);
  const event = f.event(watching.child), cursor = { x: -200, y: 150 };
  assert.throws(() => f.manager.move(event, 10, 20, cursor), /不可用/);
  watching.ready(); control.ready();
  assert.throws(() => f.manager.move(f.event(control.child), 10, 20, cursor), /不可用/);
  for (const [x, y] of [[-1, 0], [760, 0], [0, 520], [NaN, 5], [1, 1.5]]) {
    assert.throws(() => f.manager.move(event, x, y, cursor), /位置无效/);
  }
  f.manager.move(event, 10, 20, cursor);
  assert.deepEqual(watching.child.position, [-210, 130]);
  watching.child.maximize();
  f.manager.move(event, 30, 40, cursor);
  assert.deepEqual(watching.child.position, [-210, 130]);
  f.manager.closeAll();
});

test('观看状态只额外包含最大化标记，最大化与还原会推送，远控不受影响', () => {
  const f = fixture(), watching = f.create(firstId, true), control = f.create(secondId);
  watching.ready();
  assert.equal(control.ready().maximized, undefined);
  watching.child.messages.length = 0; control.child.messages.length = 0;
  watching.child.maximize();
  assert.deepEqual(watching.child.messages.at(-1), { channel: 'viewer:state',
    payload: { visible: true, focused: true, pinned: true, maximized: true } });
  watching.child.unmaximize();
  assert.deepEqual(watching.child.messages.at(-1), { channel: 'viewer:state',
    payload: { visible: true, focused: true, pinned: true, maximized: false } });
  control.child.maximize();
  assert.equal(control.child.messages.length, 0);
  f.manager.closeAll();
});

test('仅允许固定观看页和对应匿名窗口名，覆盖安全配置并拒绝重复、查询、外站及提交表单', () => {
  const f = fixture();
  for (const request of [
    { ...details(), url: 'https://example.invalid/viewer.html#' + firstId },
    { ...details(), url: 'lycan://app/viewer.html?next=/api#' + firstId },
    { ...details(), frameName: 'viewer' }, { ...details(), postBody: {} },
    { ...details(), disposition: 'background-tab' }, details('not-an-id'),
  ]) assert.deepEqual(f.main.open(request), { action: 'deny' });
  const first = f.create();
  assert.equal(first.child.visible, false);
  assert.equal(first.options.frame, true);
  assert.equal(first.options.icon, resolve(__dirname, 'app-windows.ico'));
  assert.equal(first.options.alwaysOnTop, false);
  assert.equal(first.options.parent, undefined);
  assert.equal(first.options.webPreferences.preload, resolve(__dirname, 'viewer-preload.cjs'));
  assert.deepEqual(first.options.webPreferences, { preload: resolve(__dirname, 'viewer-preload.cjs'), sandbox: true,
    contextIsolation: true, nodeIntegration: false, webSecurity: true });
  assert.deepEqual(f.main.open(details()), { action: 'deny' });
  assert.deepEqual(first.child.open(details(secondId)), { action: 'deny' });
  const foreign = { sender: first.child.webContents, senderFrame: { url: first.child.webContents.mainFrame.url } };
  assert.throws(() => f.manager.ready(foreign), /来源无效/);
  assert.throws(() => f.manager.ready(f.event(f.main)), /来源无效/);
  assert.throws(() => f.manager.pin(f.event(first.child), true), /无效/);
  assert.deepEqual(first.ready(), { visible: true, focused: true, pinned: false });
  assert.deepEqual(f.manager.pin(f.event(first.child), true), { visible: true, focused: true, pinned: true });
  assert.throws(() => f.manager.pin(f.event(first.child), 'true'), /无效/);
  first.child.setAlwaysOnTop = () => {};
  assert.throws(() => f.manager.pin(f.event(first.child), false), /系统未能确认/);
  first.child.webContents.mainFrame.url = 'lycan://app/';
  assert.throws(first.ready, /来源无效/);
  f.manager.closeAll();
});

test('相同显隐状态逐窗只推一次，新页面重新同步，释放按键不合并', (t) => {
  const f = fixture(), viewer = f.create();
  t.after(() => f.manager.closeAll());
  viewer.ready();
  f.main.visible = false;
  f.main.emit('hide');
  f.main.emit('minimize');
  const visibility = () => f.main.messages.filter(item => item.channel === 'window:visibility');
  assert.deepEqual(visibility().map(item => item.payload), [false]);
  f.main.webContents.emit('did-finish-load');
  assert.deepEqual(visibility().map(item => item.payload), [false, false]);

  const child = viewer.child;
  child.messages.length = 0;
  child.visible = false;
  child.focused = false;
  for (const event of ['hide', 'minimize', 'blur']) child.emit(event);
  assert.deepEqual(child.messages.map(item => item.channel),
    ['viewer:state', 'viewer:disarm', 'viewer:disarm', 'viewer:disarm']);
  assert.deepEqual(viewer.ready(), { visible: false, focused: false, pinned: false });
  child.focused = true;
  child.emit('focus');
  assert.equal(child.messages.at(-1).payload.focused, true);
});

test('原生显隐逐窗同步，失焦、移动和缩放只发释放信号，不自动重新激活输入', () => {
  const f = fixture(), first = f.create(), second = f.create(secondId);
  first.ready(); second.ready();
  first.child.messages.length = 0; second.child.messages.length = 0;
  f.main.visible = false; f.main.emit('hide');
  assert.equal(f.manager.mainVisible(), false);
  assert.deepEqual(f.main.messages.at(-1), { channel: 'window:visibility', payload: false });
  assert.equal(first.child.messages.length, 0);
  first.child.minimized = true; first.child.emit('minimize');
  assert.deepEqual(first.child.messages[0], { channel: 'viewer:state', payload: { visible: false, focused: true, pinned: false } });
  assert.equal(first.child.messages.at(-1).channel, 'viewer:disarm');
  assert.equal(second.child.messages.length, 0);
  for (const name of ['blur', 'will-move', 'will-resize']) {
    first.child.emit(name);
    assert.equal(first.child.messages.at(-1).channel, 'viewer:disarm');
  }
  first.child.minimized = false; first.child.emit('restore');
  assert.deepEqual(first.child.messages.at(-1), { channel: 'viewer:state', payload: { visible: true, focused: true, pinned: false } });
  f.manager.closeAll();
});

test('唤回已显示窗口只聚焦，不重复显示；最小化和隐藏时才恢复可见性', () => {
  const f = fixture(), first = f.create();
  first.ready();
  const calls = [];
  for (const method of ['restore', 'show', 'focus']) {
    const original = first.child[method].bind(first.child);
    first.child[method] = () => { calls.push(method); original(); };
  }
  first.child.focused = false;
  f.manager.focus(firstId);
  assert.deepEqual(calls, ['focus']);
  calls.length = 0;
  f.manager.focus(firstId);
  assert.deepEqual(calls, []);
  first.child.visible = false; first.child.focused = false;
  f.manager.focus(firstId);
  assert.deepEqual(calls, ['show', 'focus']);
  calls.length = 0;
  first.child.visible = true; first.child.minimized = true; first.child.focused = false;
  f.manager.focus(firstId);
  assert.deepEqual(calls, ['restore', 'focus']);
  f.manager.closeAll();
});

test('单窗关闭不影响其他观看位置；全部关闭先使登记失效，旧就绪或旧关闭不能销毁新窗', () => {
  const f = fixture(), first = f.create(), second = f.create(secondId);
  first.ready(); second.ready();
  first.child.destroy();
  assert.equal(second.child.destroyed, false);
  assert.deepEqual(f.main.messages.at(-1), { channel: 'viewer:closed', payload: { id: firstId, failed: false } });
  f.manager.closeAll();
  assert.throws(first.ready, /来源无效/);
  const next = f.create(); next.ready();
  first.child.emit('closed');
  assert.equal(next.child.destroyed, false);
  f.main.destroy();
  assert.equal(next.child.destroyed, true);
  assert.equal(f.manager.mainVisible(), false);
});

test('就绪超时、加载失败、渲染崩溃均回收并明确通知；关闭期间才创建的窗口不能接回', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(), first = f.create();
  t.mock.timers.tick(8000);
  assert.equal(first.child.destroyed, true);
  assert.deepEqual(f.main.messages.at(-1).payload, { id: firstId, failed: true });
  const second = f.create(); second.ready();
  second.child.webContents.emit('render-process-gone');
  assert.equal(second.child.destroyed, true);
  const third = f.create();
  third.child.webContents.emit('did-fail-load', {}, -2, 'failed', details().url, true);
  assert.equal(third.child.destroyed, true);
  f.main.open(details()); f.manager.closeAll();
  const late = new f.Window();
  f.main.webContents.emit('did-create-window', late, details());
  assert.equal(late.destroyed, true);
  assert.throws(third.ready, /来源无效/);
});

test('只允许初次固定页导航，拒绝后续导航、重定向与 webview', () => {
  const f = fixture(), { child, ready } = f.create();
  let denied = 0;
  const event = { preventDefault: () => denied++ };
  child.webContents.emit('will-navigate', event, details().url);
  assert.equal(denied, 0);
  child.webContents.emit('will-navigate', event, 'lycan://app/');
  ready();
  child.webContents.emit('will-navigate', event, details().url);
  child.webContents.emit('will-redirect', event, details().url);
  child.webContents.emit('will-attach-webview', event);
  assert.equal(denied, 4);
  f.manager.closeAll();
});

test('观看 preload 只暴露固定窗口能力（含最小化/最大化），监听可以注销，不暴露业务、设备或关闭桥', async () => {
  const emitter = new EventEmitter(), calls = [], exposed = {};
  emitter.invoke = async (...args) => { calls.push(args); return {}; };
  runInNewContext(readFileSync(resolve(__dirname, 'viewer-preload.cjs'), 'utf8'), {
    require: () => ({ contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } }, ipcRenderer: emitter }),
  });
  assert.deepEqual(Object.keys(exposed), ['lycanViewerWindow']);
  const bridge = exposed.lycanViewerWindow;
  assert.deepEqual(Object.keys(bridge).sort(), ['exitFullscreen', 'layout', 'minimize', 'move', 'onDisarm', 'onState',
    'ready', 'setEnhancedPin', 'setOpacity', 'setPinned', 'toggleFullscreen', 'toggleMaximize']);
  const states = [], disarms = [];
  const stopState = bridge.onState((state) => states.push(state));
  const stopDisarm = bridge.onDisarm(() => disarms.push(true));
  await bridge.ready(); await bridge.setPinned(true); await bridge.toggleFullscreen(); await bridge.exitFullscreen();
  await bridge.setEnhancedPin(true);
  await bridge.setOpacity(75); await bridge.layout('single', 16 / 9); await bridge.minimize(); await bridge.toggleMaximize(); await bridge.move(10, 20);
  emitter.emit('viewer:state', {}, { visible: false }); emitter.emit('viewer:disarm', {});
  stopState(); stopDisarm();
  emitter.emit('viewer:state', {}, { visible: true }); emitter.emit('viewer:disarm', {});
  assert.deepEqual(calls, [['viewer:ready'], ['viewer:pin', true], ['viewer:fullscreen'], ['viewer:fullscreen', false],
    ['viewer:enhance-pin', true], ['viewer:opacity', 75], ['viewer:layout', 'single', 16 / 9], ['viewer:minimize'], ['viewer:toggle-maximize'], ['viewer:move', 10, 20]]);
  assert.deepEqual(states, [{ visible: false }]); assert.deepEqual(disarms, [true]);
});

test('正式 IPC 仅主页面可唤回窗口，就绪／置顶／全屏仍交由对应窗口校验，退出期间拒绝操作', () => {
  const source = readFileSync(resolve(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf("ipcMain.handle('window:visibility'");
  const end = source.indexOf("ipcMain.handle('capture:prepare'", start);
  const handlers = new Map(), calls = [];
  const mainEvent = {};
  const realm = {
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    trustedSender: (event) => event === mainEvent,
    closing: false,
    screen: { getCursorScreenPoint: () => ({ x: 50, y: 30 }) },
    screenShareWindows: {
      mainVisible: () => true,
      ready: (event) => calls.push(['ready', event]),
      pin: (event, enabled) => calls.push(['pin', event, enabled]),
      enhancePin: (...args) => calls.push(['enhancePin', ...args]),
      opacity: (...args) => calls.push(['opacity', ...args]),
      layout: (...args) => calls.push(['layout', ...args]),
      minimize: (event) => calls.push(['minimize', event]),
      toggleMaximize: (event) => calls.push(['toggleMaximize', event]),
      move: (...args) => calls.push(['move', ...args]),
      focus: (id) => calls.push(['focus', id]),
      fullscreen: (event) => calls.push(['fullscreen', event]),
    },
  };
  runInNewContext(source.slice(start, end), realm);
  assert.equal(handlers.get('window:visibility')(mainEvent), true);
  assert.throws(() => handlers.get('window:visibility')({}), /来源无效/);
  assert.throws(() => handlers.get('viewer:focus')({}, firstId), /来源无效/);
  assert.deepEqual(calls, []);
  handlers.get('viewer:focus')(mainEvent, firstId);
  const childEvent = {};
  handlers.get('viewer:ready')(childEvent); handlers.get('viewer:pin')(childEvent, true);
  handlers.get('viewer:fullscreen')(childEvent);
  handlers.get('viewer:enhance-pin')(childEvent, true);
  handlers.get('viewer:opacity')(childEvent, 80);
  handlers.get('viewer:layout')(childEvent, 'single', 16 / 9);
  handlers.get('viewer:minimize')(childEvent);
  handlers.get('viewer:toggle-maximize')(childEvent);
  handlers.get('viewer:move')(childEvent, 10, 20);
  assert.deepEqual(calls, [['focus', firstId], ['ready', childEvent], ['pin', childEvent, true], ['fullscreen', childEvent],
    ['enhancePin', childEvent, true], ['opacity', childEvent, 80], ['layout', childEvent, 'single', 16 / 9],
    ['minimize', childEvent], ['toggleMaximize', childEvent], ['move', childEvent, 10, 20, { x: 50, y: 30 }]]);
  realm.closing = true;
  assert.throws(() => handlers.get('viewer:ready')(childEvent), /正在关闭/);
  assert.throws(() => handlers.get('viewer:pin')(childEvent, true), /正在关闭/);
  assert.throws(() => handlers.get('viewer:fullscreen')(childEvent), /正在关闭/);
  assert.throws(() => handlers.get('viewer:layout')(childEvent, 'single', 16 / 9), /正在关闭/);
  assert.throws(() => handlers.get('viewer:focus')(mainEvent, firstId), /来源无效/);
  for (const channel of ['viewer:enhance-pin', 'viewer:opacity', 'viewer:minimize', 'viewer:toggle-maximize', 'viewer:move']) {
    assert.throws(() => handlers.get(channel)(childEvent), /正在关闭/);
  }
  assert.equal(calls.length, 10);
});

test('唤回恢复最小化窗口，准备中不提前闪出；全屏由本窗操作并先解除输入', () => {
  const f = fixture(), first = f.create();
  f.manager.focus(firstId);
  assert.equal(first.child.visible, false);
  first.ready();
  first.child.minimized = true; first.child.visible = false;
  f.manager.focus(firstId);
  assert.equal(first.child.minimized, false); assert.equal(first.child.visible, true);
  assert.throws(() => f.manager.focus('unknown'), /已失效/);
  f.manager.fullscreen(f.event(first.child));
  assert.equal(first.child.fullscreen, true);
  assert.equal(first.child.messages.at(-1).channel, 'viewer:disarm');
  f.manager.fullscreen(f.event(first.child));
  assert.equal(first.child.fullscreen, false);
  assert.throws(() => f.manager.fullscreen(f.event(f.main)), /来源无效/);
  f.manager.closeAll();
});
