const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createAnnotationOverlay } = require('./annotation-overlay.cjs');

const paths = [{ id: 'first', points: [[0, 1000], [500, 500]], color: '#77bcff' }];
const bounds = { x: -1280, y: 0, width: 1280, height: 720 };
const physical = { x: -1920, y: 0, width: 1920, height: 1080 };

function fixture(readWindowPlacement) {
  const windows = [];
  const failures = [];
  const diagnostics = [];
  const visibility = [];
  const capture = { sessionId: 'share', sourceKind: 'monitor', monitorBounds: physical };
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: () => {},
        send: (channel, paths) => { this.message = { channel, paths }; } });
      windows.push(this);
    }
    setMenu() {}
    setBounds(bounds) { this.bounds = bounds; }
    getContentBounds() { return this.bounds; }
    setIgnoreMouseEvents(value) { this.ignoresMouse = value; }
    setContentProtection() { assert.fail('画笔浮层不得设置系统录制保护'); }
    setAlwaysOnTop(value, level) { this.topmost = value; this.windowLevel = level; }
    getNativeWindowHandle() { return Buffer.from([42, 0, 0, 0, 0, 0, 0, 0]); }
    async loadURL(url) { this.webContents.mainFrame = { url }; }
    isDestroyed() { return this.destroyed === true; }
    isVisible() { return this.visible === true; }
    showInactive() {
      this.visible = true;
    }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  }
  const displays = [{ bounds }, { bounds: { x: 0, y: 0, width: 1920, height: 1080 } }];
  const scaleRect = (rect, scale) => Object.fromEntries(Object.entries(rect).map(([key, value]) => [key, Math.round(value * scale)]));
  const manager = createAnnotationOverlay({ BrowserWindow: Window, getVideo: () => capture, readWindowPlacement,
    session: { fromPartition: name => name }, screen: { getAllDisplays: () => displays,
      dipToScreenRect: (_window, rect) => rect.x < 0 ? scaleRect(rect, 1.5) : rect,
      screenToDipRect: (_window, rect) => rect.x < 0 ? scaleRect(rect, 1 / 1.5) : rect },
    onFailure: reason => failures.push(reason),
    onMonitorVisibility: (id, visible) => visibility.push([id, visible]),
    onDiagnostic: entry => diagnostics.push(entry) });
  function ready(window) {
    manager.ready({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  }
  return { manager, capture, windows, ready, displays, failures, diagnostics, visibility };
}

test('绑定采集中的实际副屏边界，透明、穿透、置顶，收到笔迹才显示', context => {
  const f = fixture();
  context.after(() => f.manager.stop(f.capture.sessionId));
  f.manager.update('share', []);
  f.manager.update('old-share', paths);
  for (const invalid of [[{ ...paths[0], points: [[1001, 10]] }], [{ ...paths[0], color: 'url(#invalid)' }],
    [{ ...paths[0], points: [[1, 10, 100]] }], [{ ...paths[0], width: 500 }], Array(513).fill(paths[0])]) f.manager.update('share', invalid);
  assert.deepEqual(f.windows, []);
  f.manager.update('share', paths);
  const [window] = f.windows;
  assert.deepEqual(Object.fromEntries(Object.keys(bounds).map(key => [key, window.options[key]])), bounds);
  assert.equal(window.options.focusable, false);
  assert.equal(window.options.transparent, true);
  assert.equal(window.options.webPreferences.session, 'voice-overlay');
  assert.equal(window.ignoresMouse, true);
  assert.equal(window.topmost, true);
  assert.equal(window.windowLevel, 'screen-saver');
  assert.equal(window.isVisible(), false);
  assert.throws(() => f.manager.ready({ sender: {} }), /请求来源无效/);
  f.ready(window);
  assert.equal(window.isVisible(), true);
  assert.deepEqual(window.message, { channel: 'annotation-overlay:paths', paths });
  f.manager.update('share', []);
  assert.equal(window.isVisible(), false);
  f.manager.update('share', paths);
  assert.equal(f.windows.length, 1);
  f.capture.stopping = true;
  f.manager.stop('share');
  f.manager.update('share', paths);
  assert.equal(f.windows.length, 1);
  assert.equal(window.isDestroyed(), true);
});

test('保留笔迹不受旧空闲时限影响，按时清理淡出笔迹和临时笔尖', context => {
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const f = fixture();
  context.after(() => f.manager.stop(f.capture.sessionId));
  const retained = { ...paths[0], width: 8 };
  const fading = { ...paths[0], id: 'fade', width: 5, fadeAt: Date.now() + 600 };
  const active = { ...paths[0], id: 'tip', width: 12, name: '队友', author: 'viewer', active: true,
    avatar: 'https://example.com/private-avatar.png' };
  f.manager.update('share', [retained, fading, active]);
  const [window] = f.windows;
  f.ready(window);
  assert.deepEqual(window.message.paths, [retained, fading, { ...paths[0], id: 'tip', width: 12, active: true }]);
  context.mock.timers.tick(1_600);
  assert.equal(window.isVisible(), true);
  assert.deepEqual(window.message.paths, [retained.id, active.id]);
  context.mock.timers.tick(8_000);
  assert.equal(window.isVisible(), true);
  assert.deepEqual(window.message.paths, [retained.id]);
  f.manager.update('share', []);
  assert.equal(window.isVisible(), false);
});

test('移动一笔只发送变化的坐标，重新就绪和清空后恢复完整数据', context => {
  const f = fixture();
  context.after(() => f.manager.stop('share'));
  const history = Array.from({ length: 512 }, (_, index) => ({
    id: 'stroke-' + index, points: Array.from({ length: 64 }, (_, point) => [100 + point, 200 + index]),
    color: '#77bcff', width: 3,
  }));
  f.manager.update('share', history);
  const [window] = f.windows;
  f.ready(window);
  assert.deepEqual(window.message.paths, history);
  const messages = [];
  window.webContents.send = (_channel, entries) => { messages.push(entries); };
  for (let frame = 0; frame < 12; frame++) {
    const board = structuredClone(history);
    board[63].active = true;
    board[63].points[63] = [400 + frame, 350];
    f.manager.update('share', board);
  }
  const points = messages.flat().reduce((count, entry) => count + (entry.points?.length ?? 0), 0);
  const jsonBytes = messages.reduce((bytes, entries) => bytes + Buffer.byteLength(JSON.stringify(entries)), 0);
  console.log('Overlay stroke updates:', { messages: messages.length, points, jsonBytes });
  assert.equal(messages.length, 12);
  assert.equal(points, 768);
  assert.equal(messages[11].length, history.length);
  assert.deepEqual(messages[11].slice(0, 63), history.slice(0, 63).map(path => path.id));
  assert.deepEqual(messages[11][63].points.at(-1), [411, 350]);

  f.ready(window);
  assert.equal(messages.at(-1).filter(entry => typeof entry === 'object').length, history.length);
  f.manager.update('share', []);
  assert.equal(window.isVisible(), false);
  assert.deepEqual(messages.at(-1), []);
  f.manager.update('share', [history[0]]);
  assert.deepEqual(messages.at(-1), [history[0]]);
});

test('WGC 仅在采集尺寸和窗口位置匹配时显示，移动时先撤下，变尺寸后丢弃旧笔迹', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let placement = { bounds: { x: 200, y: 100, width: 800, height: 450 }, dpi: 96 };
  let overlayWindowId;
  let placementReads = 0;
  const f = fixture(async (_sessionId, id) => { placementReads++; overlayWindowId = id; return placement; });
  context.after(() => f.manager.stop(f.capture.sessionId));
  Object.assign(f.capture, { sourceKind: 'window', helperState: { captureMethod: 'wgc-window' },
    annotationFrameSize: { width: 800, height: 450 } });
  const settled = () => new Promise(resolve => setImmediate(resolve));
  const next = async () => { context.mock.timers.tick(80); await settled(); };
  f.manager.update('share', paths);
  await settled();
  assert.equal(f.windows.length, 0);
  await next();
  const [window] = f.windows;
  f.ready(window);
  assert.equal(window.isVisible(), true);
  assert.equal(window.topmost, true);
  assert.equal(window.windowLevel, 'floating');

  placement = { ...placement, bounds: { ...placement.bounds, x: 220 } };
  await next();
  assert.equal(overlayWindowId, '42');
  assert.equal(window.isVisible(), false);
  await next();
  assert.equal(window.isVisible(), true);
  assert.deepEqual(window.getContentBounds(), placement.bounds);

  placement = { ...placement, bounds: { ...placement.bounds, width: 840 } };
  await next();
  assert.equal(window.isVisible(), false);
  await next();
  assert.equal(window.isVisible(), false);
  f.capture.annotationFrameSize = { width: 840, height: 450 };
  const readsWhileHidden = placementReads;
  for (let index = 0; index < 25; index++) await next();
  assert.equal(placementReads - readsWhileHidden, 0);
  assert.equal(window.isVisible(), false);
  const nextPath = { id: 'new', points: [[200, 200]], color: '#ff737e' };
  f.manager.update('share', [...paths, nextPath]);
  await settled();
  assert.equal(window.isVisible(), false);
  await next();
  assert.equal(window.isVisible(), true);
  assert.deepEqual(window.message.paths, [nextPath]);

  placement = null;
  await next();
  assert.equal(window.isVisible(), false);
  f.manager.update('share', []);
  placement = { bounds: { x: 220, y: 100, width: 840, height: 450 }, dpi: 96 };
  f.manager.update('share', paths);
  await settled();
  await next();
  assert.equal(window.isVisible(), true);
});

test('窗口查询迟到时清除笔迹并等待同一个查询，撤销后不会迟到显示', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const placement = { bounds: { x: 200, y: 100, width: 800, height: 450 }, dpi: 96 };
  let pending;
  let requests = 0;
  const f = fixture(() => ++requests <= 2 ? Promise.resolve(placement) : new Promise(resolve => { pending = resolve; }));
  Object.assign(f.capture, { sourceKind: 'window', helperState: { captureMethod: 'wgc-window' },
    annotationFrameSize: { width: 800, height: 450 } });
  const settled = () => new Promise(resolve => setImmediate(resolve));
  f.manager.update('share', paths);
  await settled();
  context.mock.timers.tick(80);
  await settled();
  const [window] = f.windows;
  f.ready(window);
  assert.equal(window.isVisible(), true);
  context.mock.timers.tick(200);
  await settled();
  assert.equal(window.isVisible(), false);
  assert.equal(requests, 3);
  f.manager.update('share', []);
  pending(placement);
  await settled();
  assert.equal(window.isVisible(), false);
  f.manager.stop('share');
});

test('从 100% 主屏跨到 150% 副屏时清除旧笔迹，拓扑变化后同一会话仍可绘制', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let placement = { bounds: { x: 300, y: 150, width: 600, height: 300 }, dpi: 96 };
  let blockPlacement;
  let queries = 0;
  const f = fixture(() => { queries++; return blockPlacement ?? Promise.resolve(placement); });
  context.after(() => f.manager.stop(f.capture.sessionId));
  Object.assign(f.capture, { sourceKind: 'window', annotationFrameSize: { width: 600, height: 300 } });
  const settled = () => new Promise(resolve => setImmediate(resolve));
  const next = async () => { context.mock.timers.tick(80); await settled(); };
  f.manager.update('share', paths);
  await settled();
  await next();
  const [window] = f.windows;
  f.ready(window);
  assert.equal(window.isVisible(), true);

  placement = { ...placement, bounds: { ...placement.bounds, x: -180 } };
  await next();
  assert.equal(window.isVisible(), false);
  placement = { bounds: { ...placement.bounds, x: -1200 }, dpi: 144 };
  await next();
  await next();
  assert.equal(window.isVisible(), false);
  const nextPath = { ...paths[0], id: 'secondary' };
  f.manager.update('share', [...paths, nextPath]);
  await settled();
  assert.equal(window.isVisible(), false);
  await next();
  assert.equal(window.isVisible(), true);
  assert.deepEqual(window.getContentBounds(), { x: -800, y: 100, width: 400, height: 200 });
  assert.deepEqual(window.message.paths, [nextPath]);

  let finishPlacement;
  blockPlacement = new Promise(resolve => { finishPlacement = resolve; });
  await next();
  f.manager.invalidateDisplay();
  assert.equal(window.isVisible(), false);
  const beforeResult = queries;
  finishPlacement(placement);
  blockPlacement = undefined;
  await settled();
  assert.equal(window.isVisible(), false);
  const afterDisplayChange = { ...nextPath, id: 'after-display-change' };
  f.manager.update('share', [...paths, nextPath, afterDisplayChange]);
  await settled();
  assert.equal(window.isVisible(), false);
  assert.equal(queries, beforeResult + 1);
  await next();
  assert.equal(window.isVisible(), true);
  assert.deepEqual(window.message.paths, [afterDisplayChange]);
  assert.equal(f.windows.length, 1);
  assert.equal(queries, beforeResult + 2);
});

test('显示器失配或变更时隐藏旧会话，后续会话须重新确认屏幕', context => {
  const f = fixture();
  context.after(() => f.manager.stop(f.capture.sessionId));
  f.capture.monitorBounds = { ...physical, x: -500 };
  f.manager.update('share', paths);
  assert.deepEqual(f.failures, ['displayMismatch']);
  assert.deepEqual(f.windows, []);
  f.capture.monitorBounds = physical;
  f.capture.sessionId = 'next';
  f.manager.update('next', paths);
  f.ready(f.windows[0]);
  f.manager.invalidateDisplay();
  f.manager.update('next', paths);
  assert.equal(f.windows.length, 1);
  assert.equal(f.windows[0].isDestroyed(), true);
  f.capture.sessionId = 'window';
  f.capture.sourceKind = 'window';
  f.manager.update('window', paths);
  assert.equal(f.windows.length, 1);
});

test('生命周期诊断只记录创建、首次显示、隐藏和销毁，不逐笔记录或携带内容', () => {
  const f = fixture();
  assert.deepEqual(f.diagnostics, []);
  f.manager.update('share', paths);
  const [window] = f.windows;
  const lifecycle = stage => ({ stage, sourceKind: 'monitor', captureExcluded: false });
  assert.deepEqual(f.diagnostics, [lifecycle('annotationOverlayCreated')]);
  f.ready(window);
  assert.deepEqual(f.diagnostics, [lifecycle('annotationOverlayCreated'), lifecycle('annotationOverlayShown')]);
  for (let point = 0; point < 5; point++) {
    f.manager.update('share', [{ ...paths[0], points: [[point, point], [500, 500]] }]);
  }
  f.ready(window);
  assert.deepEqual(f.diagnostics, [lifecycle('annotationOverlayCreated'), lifecycle('annotationOverlayShown')]);
  f.manager.update('share', []);
  f.manager.update('share', []);
  assert.deepEqual(f.diagnostics.at(-1), lifecycle('annotationOverlayHidden'));
  assert.equal(f.diagnostics.length, 3);
  f.manager.stop('share');
  f.manager.stop('share');
  assert.deepEqual(f.diagnostics, [lifecycle('annotationOverlayCreated'), lifecycle('annotationOverlayShown'),
    lifecycle('annotationOverlayHidden'), lifecycle('annotationOverlayDestroyed')]);
  assert.deepEqual(f.visibility, [['share', true], ['share', false]]);
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /77bcff|points|first/);
});

test('整屏重新显示后若渲染进程退出，通知观看端恢复同步笔迹', () => {
  const f = fixture();
  f.manager.update('share', paths);
  const [window] = f.windows;
  f.ready(window);
  f.manager.update('share', []);
  f.manager.update('share', paths);
  window.webContents.emit('render-process-gone');
  assert.deepEqual(f.visibility, [['share', true], ['share', false], ['share', true], ['share', false]]);
  assert.deepEqual(f.failures, ['rendererUnavailable']);
  assert.equal(window.isDestroyed(), true);
});
