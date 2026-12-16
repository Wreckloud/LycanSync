const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { createDesktopTray } = require('./desktop-tray.cjs');

function fixture(context, saved) {
  const root = resolve(__dirname, '../../../release/test-cache');
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(resolve(root, 'tray-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const settingsPath = resolve(directory, 'desktop-settings.json');
  if (saved !== undefined) writeFileSync(settingsPath, saved);
  const icons = [], calls = [], remoteNotices = [];
  let window = {
    destroyed: false, minimized: false, visible: true, focused: true,
    isDestroyed() { return this.destroyed; }, isMinimized() { return this.minimized; },
    isVisible() { return this.visible; }, isFocused() { return this.focused; },
    restore() { this.minimized = false; calls.push('restore'); },
    show() { this.visible = true; calls.push('show'); },
    focus() { this.focused = true; calls.push('focus'); },
    hide() { this.visible = false; this.focused = false; calls.push('hide'); },
  };
  class Tray extends EventEmitter {
    constructor(path) { super(); this.path = path; icons.push(this); }
    isDestroyed() { return Boolean(this.destroyed); }
    destroy() { this.destroyed = true; }
    setToolTip(value) { this.tooltip = value; }
    setContextMenu(value) { this.menu = value; }
    displayBalloon(value) { calls.push(value); }
  }
  class Notification extends EventEmitter {
    constructor(options) { super(); this.options = options; remoteNotices.push(this); }
    static isSupported() { return true; }
    show() { this.shown = true; this.emit('show'); }
    close() { this.closed = true; }
  }
  const options = { Tray, Menu: { buildFromTemplate: menu => menu }, Notification, iconPath: resolve(__dirname, 'tray.ico'),
    settingsPath, getWindow: () => window, onQuit: () => calls.push('quit'),
    onStopRemoteControl: () => calls.push('stop-control'), platform: 'win32' };
  const manager = createDesktopTray(options);
  return { manager, options, icons, calls, remoteNotices, window, settingsPath,
    loseWindow: () => { window = undefined; }, close: () => {
      let prevented = false;
      const hidden = manager.handleClose({ preventDefault: () => { prevented = true; } });
      return { hidden, prevented };
    } };
}

test('托盘仅有显示与退出，默认关窗驻留；初始化不抢焦点', context => {
  const f = fixture(context);
  f.manager.initialize(); f.manager.initialize();
  assert.equal(f.icons.length, 1);
  assert.deepEqual(f.icons[0].menu.map(item => item.label), ['显示主界面', '退出']);
  assert.equal(f.icons[0].tooltip, 'LycanSync');
  assert.deepEqual(f.manager.settings(), { supported: true, enabled: true, error: '' });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.close(), { hidden: true, prevented: true });
});

test('已保存的关闭托盘偏好不被新默认值覆盖', context => {
  const f = fixture(context, '{"closeToTray":false}');
  f.manager.initialize();
  assert.equal(f.manager.settings().enabled, false);
  assert.deepEqual(f.close(), { hidden: false, prevented: false });
});

test('远控申请在前台沿用窗口，后台只通知一次，点击通知只打开窗口', context => {
  const f = fixture(context);
  f.manager.setRemoteRequest('foreground');
  assert.equal(f.remoteNotices.length, 0);
  f.window.focused = false;
  f.window.visible = false;
  f.manager.setRemoteRequest('background');
  f.manager.setRemoteRequest('background');
  const [notice] = f.remoteNotices;
  assert.equal(f.remoteNotices.length, 1);
  assert.equal(notice.shown, true);
  assert.deepEqual(f.calls, []);
  notice.emit('click');
  assert.deepEqual(f.calls, ['show', 'focus']);
});

test('前台申请转入后台时只提醒一次，恢复焦点后再切走不重复提醒', context => {
  const f = fixture(context);
  const mainWindow = new EventEmitter();
  const source = readFileSync(resolve(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf("mainWindow.on('focus'");
  runInNewContext(source.slice(start, source.indexOf("mainWindow.on('close'", start)), { mainWindow, desktopTray: f.manager });
  for (const [event, state] of [['blur', { focused: false }], ['minimize', { minimized: true }], ['hide', { visible: false }]]) {
    const count = f.remoteNotices.length;
    f.manager.setRemoteRequest(event);
    assert.equal(f.remoteNotices.length, count);
    Object.assign(f.window, state);
    mainWindow.emit(event);
    assert.equal(f.remoteNotices.length, count + 1);
    const notice = f.remoteNotices[count];
    assert.equal(notice.shown, true);
    mainWindow.emit('blur');
    mainWindow.emit('hide');
    Object.assign(f.window, { visible: true, focused: true, minimized: false });
    mainWindow.emit('focus');
    assert.equal(notice.closed, true);
    f.window.focused = false;
    mainWindow.emit('blur');
    notice.emit('click');
    assert.equal(f.remoteNotices.length, count + 1);
    f.window.focused = true;
  }
  f.manager.setRemoteRequest('cancelled');
  f.manager.setRemoteRequest(null);
  f.window.focused = false;
  mainWindow.emit('blur');
  assert.equal(f.remoteNotices.length, 3);
  assert.deepEqual(f.calls, []);
});

test('申请取消、窗口转为前台或退出后，旧通知不能再次打开窗口', context => {
  const f = fixture(context);
  f.window.focused = false;
  f.manager.setRemoteRequest('expired');
  f.manager.setRemoteRequest(null);
  f.manager.setRemoteRequest('focused');
  f.manager.dismissRemoteRequestNotice();
  f.manager.setRemoteRequest('focused');
  f.manager.setRemoteRequest('before-quit');
  f.manager.dispose();
  assert.equal(f.remoteNotices.length, 3);
  for (const notice of f.remoteNotices) {
    assert.equal(notice.closed, true);
    notice.emit('click');
  }
  assert.deepEqual(f.calls, []);
});

test('申请通知 IPC 从可信主窗口接收当前请求编号，并允许登出后的清理', () => {
  const requests = [];
  const source = readFileSync(resolve(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf("ipcMain.on('media:remote-control:request-notice'");
  const end = source.indexOf('const chatNoticeGroupId', start);
  let listener;
  const scope = { closing: false, sessionToken: 'session', trustedSender: event => event.trusted,
    ipcMain: { on: (_name, callback) => { listener = callback; } },
    desktopTray: { setRemoteRequest: id => requests.push(id) } };
  runInNewContext(source.slice(start, end), scope);
  listener({ trusted: false }, 'other-window');
  listener({ trusted: true }, 'arbitrary message');
  listener({ trusted: true }, 'active-request');
  scope.sessionToken = '';
  listener({ trusted: true }, 'signed-out-request');
  listener({ trusted: true }, null);
  assert.deepEqual(requests, ['active-request', null]);
});

test('群聊仅在后台无声通知，点击超时横幅对应的通知仍可打开群聊', context => {
  const f = fixture(context);
  const opened = [];
  const open = (window, groupId) => opened.push([window, groupId]);
  f.manager.showChatNotice('group-a', '周末车队', 1, open);
  assert.equal(f.remoteNotices.length, 0);
  f.window.focused = false;
  f.manager.showChatNotice('group-a', '周末车队', 2, open);
  assert.deepEqual(f.remoteNotices[0].options, { title: 'LycanSync · 周末车队', body: '2 条新消息未读', silent: true });
  f.window.minimized = true;
  f.window.visible = false;
  f.manager.showChatNotice('group-a', '周末车队', 3, open);
  assert.equal(f.remoteNotices[0].closed, true);
  f.remoteNotices[0].emit('click');
  f.remoteNotices[1].emit('close', { reason: 'timedOut' });
  f.remoteNotices[1].emit('click');
  assert.deepEqual(f.calls, ['restore', 'show', 'focus']);
  assert.deepEqual(opened, [[f.window, 'group-a']]);
  f.window.visible = false;
  f.manager.showChatNotice('group-b', '开黑小队', 1, open);
  f.manager.dismissChatNotice(null);
  assert.equal(f.remoteNotices[2].closed, true);
  f.remoteNotices[2].emit('click');
  assert.equal(opened.length, 1);
});

test('整屏采集开始即收起旧预览，停止前隐藏正文，窗口采集不隐藏', context => {
  const f = fixture(context);
  f.window.focused = false;
  let video;
  const tray = createDesktopTray({ ...f.options, isSharingMonitor: () => video?.sourceKind === 'monitor' });
  const notify = () => tray.showChatNotice('a', '车队', 3, () => {}, '小狼：今晚开黑吗？');
  notify();
  assert.equal(f.remoteNotices[0].options.body, '小狼：今晚开黑吗？');
  video = { sourceKind: 'monitor', starting: true };
  tray.dismissChatNotice(null);
  assert.equal(f.remoteNotices[0].closed, true);
  notify();
  assert.deepEqual(f.remoteNotices[1].options, { title: 'LycanSync · 车队', body: '3 条新消息未读', silent: true });
  video = { sourceKind: 'monitor', stopping: true };
  notify();
  assert.equal(f.remoteNotices[2].options.body, '3 条新消息未读');
  video = { sourceKind: 'window' };
  notify();
  assert.deepEqual(f.remoteNotices[3].options, { title: 'LycanSync · 车队（3 条未读）', body: '小狼：今晚开黑吗？', silent: true });
});

test('整屏等待已被替换的异步预览，迟到横幅收起后才能继续，纯计数不阻塞', async context => {
  const f = fixture(context);
  f.window.focused = false;
  f.options.Notification.prototype.show = () => {};
  const tray = createDesktopTray({ ...f.options, isSharingMonitor: () => false });
  tray.showChatNotice('a', '群', 1, assert.fail, '旧正文');
  tray.showChatNotice('a', '群', 2, assert.fail, '新正文');
  tray.showChatNotice('b', '另一群', 1, assert.fail);
  let ready = false;
  const waiting = tray.prepareMonitorShare().then(() => { ready = true; });
  const [old, latest] = f.remoteNotices;
  assert.equal(old.closed, undefined);
  latest.emit('show');
  assert.equal(latest.closed, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready, false);
  old.emit('show');
  await waiting;
  assert.equal(old.closed, true);
  old.emit('click');
});

test('正文一直没有显示结果时阻止整屏，迟到的结果仍会被清理', async context => {
  const f = fixture(context);
  f.window.focused = false;
  f.options.Notification.prototype.show = () => {};
  const tray = createDesktopTray({ ...f.options, isSharingMonitor: () => false });
  tray.showChatNotice('a', '群', 1, assert.fail, '正文');
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = assert.rejects(tray.prepareMonitorShare(), /chatPreviewPending/);
  context.mock.timers.tick(2000);
  await waiting;
  f.remoteNotices[0].emit('show');
  assert.equal(f.remoteNotices[0].closed, true);
  await tray.prepareMonitorShare();
});

test('被控期间托盘提供独立的停止入口，使用后既不退出也不唤起窗口', context => {
  const f = fixture(context);
  f.manager.initialize();
  f.manager.setRemoteControlActive(true);
  assert.deepEqual(f.icons[0].menu.map(item => item.label), ['显示主界面', '停止远程控制', '退出']);
  f.icons[0].menu[1].click();
  assert.deepEqual(f.calls, ['stop-control']);
  f.manager.setRemoteControlActive(false);
  assert.deepEqual(f.icons[0].menu.map(item => item.label), ['显示主界面', '退出']);
});

test('开启后只隐藏窗口，一次无声提示；保存后重启恢复偏好', async context => {
  const f = fixture(context);
  f.manager.initialize();
  await f.manager.setEnabled(true);
  assert.deepEqual(JSON.parse(readFileSync(f.settingsPath, 'utf8')), { closeToTray: true });
  assert.deepEqual(f.close(), { hidden: true, prevented: true });
  f.close();
  assert.deepEqual(f.calls.filter(call => typeof call === 'string'), ['hide', 'hide']);
  const notifications = f.calls.filter(call => typeof call === 'object');
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].noSound, true);
  const restarted = createDesktopTray(f.options);
  restarted.initialize();
  assert.equal(restarted.settings().enabled, true);
  await restarted.setEnabled(false);
  assert.equal(restarted.handleClose({ preventDefault() { assert.fail('不应阻止退出'); } }), false);
});

test('隐藏和最小化均可恢复，重复点击可见主窗不反复 show 或抢焦点', context => {
  const f = fixture(context);
  f.manager.initialize();
  f.window.minimized = true; f.window.visible = false; f.window.focused = false;
  f.icons[0].emit('click'); f.icons[0].emit('click');
  assert.deepEqual(f.calls, ['restore', 'show', 'focus']);
  f.window.visible = false;
  f.icons[0].menu[0].click();
  assert.equal(f.window.visible, true);
  f.loseWindow();
  assert.doesNotThrow(() => f.manager.show());
});

test('托盘退出只请求一次现有退出链路，此后关窗不再隐藏', context => {
  const f = fixture(context, '{"closeToTray":true}');
  f.manager.initialize();
  f.icons[0].menu[1].click(); f.manager.quit();
  assert.deepEqual(f.calls, ['quit']);
  assert.deepEqual(f.close(), { hidden: false, prevented: false });
  f.manager.show();
  assert.deepEqual(f.calls, ['quit']);
  f.manager.dispose(); f.manager.dispose();
  assert.equal(f.icons[0].isDestroyed(), true);
  assert.equal(f.manager.settings().supported, false);
});

test('系统结束会话绕过驻留；保存失败保留旧值并允许重试', async context => {
  const f = fixture(context);
  f.manager.initialize();
  mkdirSync(f.settingsPath);
  const saving = f.manager.setEnabled(false);
  const reopened = f.manager.settings();
  await assert.rejects(saving, /无法保存托盘设置/);
  assert.equal((await reopened).enabled, true);
  rmSync(f.settingsPath, { recursive: true });
  await f.manager.setEnabled(true);
  f.manager.prepareToQuit();
  assert.deepEqual(f.close(), { hidden: false, prevented: false });
  await assert.rejects(f.manager.setEnabled(false), /当前无法使用托盘/);
});

test('保存中拒绝并发，关窗按已保存值执行，重开设置能读到保存结果', async context => {
  const f = fixture(context, '{"closeToTray":false}');
  f.manager.initialize();
  await assert.rejects(f.manager.setEnabled('true'), /托盘设置无效/);
  const saving = f.manager.setEnabled(true);
  const reopened = f.manager.settings();
  assert.deepEqual(f.close(), { hidden: false, prevented: false });
  await assert.rejects(f.manager.setEnabled(false), /正在保存/);
  await saving;
  assert.equal((await reopened).enabled, true);
  assert.deepEqual(f.close(), { hidden: true, prevented: true });
});

test('配置损坏明确报告且默认退出，重新保存可修正', async context => {
  context.mock.method(console, 'error', () => {});
  const f = fixture(context, '{"closeToTray":"yes"}');
  f.manager.initialize();
  assert.match(f.manager.settings().error, /无法读取/);
  assert.deepEqual(f.close(), { hidden: false, prevented: false });
  await f.manager.setEnabled(true);
  assert.equal(f.manager.settings().error, '');
});

test('托盘创建失败或平台不支持时绝不隐藏窗口', async context => {
  context.mock.method(console, 'error', () => {});
  const f = fixture(context, '{"closeToTray":true}');
  const broken = createDesktopTray({ ...f.options, Tray: class { constructor() { throw new Error('missingIcon'); } } });
  broken.initialize();
  assert.match(broken.settings().error, /托盘启动失败/);
  assert.equal(broken.handleClose({ preventDefault() { assert.fail(); } }), false);
  await assert.rejects(broken.setEnabled(true), /当前无法使用托盘/);
  const unsupported = createDesktopTray({ ...f.options, platform: 'linux' });
  unsupported.initialize();
  assert.equal(unsupported.settings().supported, false);
  assert.equal(f.icons.length, 0);
});

test('真实关窗入口：驻留不触发媒体清理，退出仍发出 release-media', context => {
  const f = fixture(context, '{"closeToTray":true}');
  f.manager.initialize();
  const source = readFileSync(resolve(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf("mainWindow.on('close'");
  const end = source.indexOf("mainWindow.on('maximize'", start);
  let close;
  const cleanups = [];
  const scope = { mainWindow: { on: (_name, callback) => { close = callback; }, webContents: { send: name => cleanups.push(name) } },
    desktopTray: f.manager, canClose: false, allowQuitAfterMediaHelper: false, closing: false,
    audioShortcuts: { clear: () => cleanups.push('shortcuts') }, screenShareWindows: { closeAll: () => cleanups.push('viewers') },
    voiceOverlay: { clear: () => {} }, startupUpdate: { cancel: () => {} },
    setTimeout: () => 1, finishClose() {}, closeTimer: undefined };
  runInNewContext(source.slice(start, end), scope);
  close({ preventDefault() {} });
  assert.deepEqual(cleanups, []);
  f.manager.prepareToQuit();
  close({ preventDefault() {} });
  assert.equal(scope.closing, true);
  assert.deepEqual(cleanups, ['shortcuts', 'viewers', 'window:release-media']);
});

test('开启驻留时更新仍由安装器退出，不先重启或收起到托盘', async context => {
  const f = fixture(context, '{"closeToTray":true}');
  const calls = [];
  const manager = createDesktopTray({ ...f.options, onQuit: () => assert.fail('下载准备不应退出到托盘') });
  manager.initialize();
  const source = readFileSync(resolve(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf("ipcMain.handle('update:restart'");
  const end = source.indexOf("ipcMain.on('app:startup-timing'", start);
  let restart;
  runInNewContext(source.slice(start, end), {
    ipcMain: { handle: (_name, callback) => { restart = callback; } },
    trustedSender: () => true, closing: false, startupReady: true, desktopTray: manager,
    startupUpdate: { getState: () => ({ supported: true, phase: 'ready', nextVersion: 'next' }),
      install: async () => { calls.push('install'); return { error: false }; } },
  });
  await restart({});
  assert.deepEqual(calls, ['install']);
  assert.deepEqual(f.calls, []);
});

test('托盘 IPC 只允许主窗口且校验布尔值；preload 不暴露任意托盘命令', () => {
  const handlers = new Map();
  let enabled = false;
  const source = readFileSync(resolve(__dirname, 'main.cjs'), 'utf8');
  const start = source.indexOf("ipcMain.handle('settings:tray:get'");
  const end = source.indexOf("ipcMain.handle('activity:current'", start);
  const scope = { closing: false, trustedSender: event => event.trusted,
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
    desktopTray: { settings: () => ({ enabled }), setEnabled: value => { enabled = value; } } };
  runInNewContext(source.slice(start, end), scope);
  assert.throws(() => handlers.get('settings:tray:get')({ trusted: false }), /无法读取/);
  assert.throws(() => handlers.get('settings:tray:set')({ trusted: true }, 'true'), /参数无效/);
  assert.throws(() => handlers.get('settings:tray:set')({ trusted: false }, true), /参数无效/);
  handlers.get('settings:tray:set')({ trusted: true }, true);
  assert.equal(handlers.get('settings:tray:get')({ trusted: true }).enabled, true);
  scope.closing = true;
  assert.throws(() => handlers.get('settings:tray:set')({ trusted: true }, false), /参数无效/);
  let bridge;
  const calls = [];
  runInNewContext(readFileSync(resolve(__dirname, 'preload.cjs'), 'utf8'), {
    process: { platform: 'win32' }, require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: { on() {}, invoke: (...args) => calls.push(args) },
    }),
  });
  bridge.getTraySettings(); bridge.setCloseToTray(true);
  assert.deepEqual(calls, [['settings:tray:get'], ['settings:tray:set', true]]);
});


test('自启读取系统实际启用状态，保存后核对；开发版和非法来源不写系统', () => {
  const source = readFileSync(resolve(__dirname, 'main.cjs'), 'utf8');
  const handlers = new Map();
  const execPath = 'D:\\Program Files\\LycanSync\\LycanSync.exe';
  let login = { openAtLogin: true, executableWillLaunchAtLogin: false };
  const writes = [];
  const app = { isPackaged: true,
    getLoginItemSettings: options => {
      assert.equal(options.path, `"${execPath}"`);
      assert.equal(options.args.length, 0);
      return login;
    },
    setLoginItemSettings: options => {
      writes.push(JSON.parse(JSON.stringify(options)));
      login = { openAtLogin: options.openAtLogin, executableWillLaunchAtLogin: options.enabled };
    } };
  const scope = { app, process: { platform: 'win32', execPath },
    trustedSender: event => event.trusted, ipcMain: { handle: (name, callback) => handlers.set(name, callback) } };
  runInNewContext(source.slice(source.indexOf('function autoStartLaunchOptions()'), source.indexOf('function externalHttpUrl(')), scope);
  runInNewContext(source.slice(source.indexOf("ipcMain.handle('settings:auto-start:get'"),
    source.indexOf("ipcMain.handle('settings:tray:get'")), scope);
  const read = handlers.get('settings:auto-start:get');
  const save = handlers.get('settings:auto-start:set');
  const event = { trusted: true };
  assert.equal(read(event).enabled, false);
  assert.throws(() => read({ trusted: false }), /来源无效/);
  assert.throws(() => save(event, 'true'), /参数无效/);
  assert.throws(() => save({ trusted: false }, true), /参数无效/);
  assert.equal(save(event, true).enabled, true);
  assert.deepEqual(writes[0], { openAtLogin: true, enabled: true, path: `"${execPath}"`, args: [] });
  assert.equal(save(event, false).enabled, false);
  app.setLoginItemSettings = () => {};
  assert.throws(() => save(event, true), /无法确认/);
  app.isPackaged = false;
  assert.equal(save(event, true).supported, false);
  assert.equal(writes.length, 2);
});
