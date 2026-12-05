const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createAnnotationOverlay } = require('./annotation-overlay.cjs');

const paths = [[[0, 1000], [500, 500]]];
const bounds = { x: -1280, y: 0, width: 1280, height: 720 };
const physical = { x: -1920, y: 0, width: 1920, height: 1080 };

function fixture() {
  const windows = [];
  const failures = [];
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
    setContentProtection(value) { this.protected = value; }
    setAlwaysOnTop(value) { this.topmost = value; }
    async loadURL(url) { this.webContents.mainFrame = { url }; }
    isDestroyed() { return this.destroyed === true; }
    isVisible() { return this.visible === true; }
    showInactive() {
      assert.equal(this.protected, true);
      this.visible = true;
    }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
  }
  const displays = [{ bounds }, { bounds: { x: 0, y: 0, width: 1920, height: 1080 } }];
  const manager = createAnnotationOverlay({ BrowserWindow: Window, getVideo: () => capture,
    session: { fromPartition: name => name }, screen: { getAllDisplays: () => displays,
      dipToScreenRect: (_window, rect) => rect === bounds ? physical : rect },
    onFailure: reason => failures.push(reason) });
  function ready(window) {
    manager.ready({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  }
  return { manager, capture, windows, ready, displays, failures };
}

test('绑定采集中的实际副屏边界，透明、穿透、置顶，收到笔迹才显示', context => {
  const f = fixture();
  context.after(() => f.manager.stop(f.capture.sessionId));
  f.manager.update('share', []);
  f.manager.update('old-share', paths);
  for (const invalid of [[[[1001, 10]]], [[[1, 10, 100]]], Array(21).fill(paths[0])]) f.manager.update('share', invalid);
  assert.deepEqual(f.windows, []);
  f.manager.update('share', paths);
  const [window] = f.windows;
  assert.deepEqual(Object.fromEntries(Object.keys(bounds).map(key => [key, window.options[key]])), bounds);
  assert.equal(window.options.focusable, false);
  assert.equal(window.options.transparent, true);
  assert.equal(window.options.webPreferences.session, 'voice-overlay');
  assert.equal(window.ignoresMouse, true);
  assert.equal(window.topmost, true);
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
