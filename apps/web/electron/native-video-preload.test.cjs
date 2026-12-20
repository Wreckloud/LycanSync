const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

function fixture() {
  const listeners = new Map(), bridges = new Map();
  const canvases = [], copies = [], posts = [], errors = [], invocations = [];
  const receipts = [];
  const options = { contextMissing: false, drawFails: false, copyFails: false, postFails: false,
    invoke: async () => ({ changed: true }) };
  class Canvas {
    context = {
      globalCompositeOperation: 'source-over',
      drawImage: (...args) => {
        if (options.drawFails) throw new Error('drawFailed');
        this.draw = args;
        this.drawMode = this.context.globalCompositeOperation;
      },
    };
    constructor(width, height) { this.width = width; this.height = height; canvases.push(this); }
    get width() { return this.canvasWidth; }
    set width(value) { this.canvasWidth = value; this.context.globalCompositeOperation = 'source-over'; }
    get height() { return this.canvasHeight; }
    set height(value) { this.canvasHeight = value; this.context.globalCompositeOperation = 'source-over'; }
    getContext() { return options.contextMissing ? null : this.context; }
  }
  class CopiedFrame {
    constructor(canvas, init) {
      if (options.copyFails) throw new Error('copyFailed');
      this.canvas = canvas; this.timestamp = init.timestamp; this.closed = 0;
      copies.push(this);
    }
    close() { this.closed++; }
  }
  runInNewContext(readFileSync(join(__dirname, 'preload.cjs'), 'utf8'), {
    process: { platform: 'win32' }, performance,
    OffscreenCanvas: Canvas, VideoFrame: CopiedFrame,
    window: { postMessage: (...args) => { if (options.postFails) throw new Error('postFailed'); posts.push(args); } },
    require: () => ({
      contextBridge: { exposeInMainWorld: (name, bridge) => bridges.set(name, bridge) },
      sharedTexture: { subtle: { finishTransferSharedTexture: transfer => transfer } },
      ipcRenderer: {
        on: (name, callback) => listeners.set(name, callback),
        send: (...args) => args[0] === 'media:native-video:released:receipt' ? receipts.push(args) : errors.push(args),
        invoke: (...args) => { invocations.push(args); return options.invoke(...args); },
      },
    }),
  });
  async function deliver(sessionId = 'session-a', size = { width: 1920, height: 1080 }, expiresAt = Infinity) {
    const frame = { displayWidth: 2048, displayHeight: 1152, visibleRect: size, timestamp: 123456, closed: 0,
      close() { this.closed++; } };
    const imported = { reads: 0, releases: 0,
      getVideoFrame() { this.reads++; return frame; }, release(done) { this.releases++; this.finish = done; } };
    listeners.get('media:native-video:frame')({}, sessionId, imported, 'receipt', expiresAt);
    return { frame, imported };
  }
  return { deliver, receipts, options, canvases, copies, posts, errors, listeners, invocations, bridge: bridges.get('lycanDesktop') };
}

test('共享纹理先复制为独立画面帧，保留内容尺寸和时间戳，只转交副本', async () => {
  const f = fixture();
  const { frame, imported } = await f.deliver();
  assert.equal(frame.closed, 1);
  assert.equal(f.receipts.length, 0);
  imported.finish();
  assert.equal(f.receipts.length, 1);
  const [, receivedAt, copiedAt, releasedAt] = f.receipts[0];
  assert.ok(performance.timeOrigin <= receivedAt && receivedAt <= copiedAt && copiedAt <= releasedAt);
  assert.equal(imported.releases, 1);
  assert.deepEqual([f.canvases[0].width, f.canvases[0].height], [1920, 1080]);
  assert.equal(f.canvases[0].draw[0], frame);
  assert.equal(f.posts[0][0].frame, f.copies[0]);
  assert.equal(f.posts[0][2][0], f.copies[0]);
  assert.equal(f.copies[0].timestamp, frame.timestamp);
  assert.equal(f.copies[0].closed, 0, '已转交的副本由页面持有');
  await f.deliver('session-a', { width: 1280, height: 720 });
  assert.equal(f.canvases.length, 1, '同一会话复用一份画布，不逐帧分配画布');
  assert.deepEqual([f.canvases[0].width, f.canvases[0].height], [1280, 720]);
});

test('过期的交付不再导入已失效的纹理', async () => {
  const f = fixture();
  const { frame, imported } = await f.deliver('session-a', undefined, 0);
  assert.equal(imported.reads, 0);
  assert.equal(imported.releases, 0);
  assert.equal(frame.closed, 0);
  assert.equal(f.canvases.length, 0);
});

test('共享画面整帧覆盖，复用或调整画布后透明区和补边不叠加旧帧', async () => {
  const f = fixture();
  const deliver = (width, height) => f.deliver('session-a', { width, height });
  await deliver(1920, 1062);
  const canvas = f.canvases[0];
  assert.equal(canvas.drawMode, 'copy');
  const { frame } = await deliver(1919, 1061);
  assert.deepEqual([canvas.width, canvas.height], [1920, 1062]);
  assert.deepEqual(canvas.draw, [frame, 0, 0, 1919, 1061]);
  await deliver(1919, 1061);
  assert.equal(canvas.drawMode, 'copy');
  await deliver(604, 904);
  assert.equal(canvas.drawMode, 'copy');
  await deliver(601, 901);
  assert.deepEqual([canvas.width, canvas.height], [608, 904]);
  assert.equal(canvas.drawMode, 'copy');
  await deliver(1, 5);
  assert.deepEqual([canvas.width, canvas.height], [2, 6]);
  assert.equal(f.canvases.length, 1);
});

test('复制或转交失败释放持有的资源并明确报错，下一次能重新建立画布', async (context) => {
  for (const failure of ['contextMissing', 'drawFails', 'copyFails', 'postFails']) {
    await context.test(failure, async () => {
      const f = fixture();
      f.options[failure] = true;
      const { frame, imported } = await f.deliver();
      assert.equal(frame.closed, 1);
      assert.equal(imported.releases, 1);
      assert.equal(f.errors.length, 1);
      assert.equal(f.errors[0][0], 'media:native-video:receiver-error');
      assert.equal(f.posts.length, 0);
      if (failure === 'postFails') assert.equal(f.copies[0].closed, 1);
      f.options[failure] = false;
      await f.deliver();
      assert.equal(f.posts.length, 1);
    });
  }
});

test('停止在异步等待前释放画布，迟到停止不清空新会话，错误和暂停同样回收', async () => {
  const f = fixture();
  await f.deliver();
  let finishStop;
  f.options.invoke = () => new Promise((resolve) => { finishStop = resolve; });
  const stopped = f.bridge.stopNativeVideo('session-a');
  assert.deepEqual([f.canvases[0].width, f.canvases[0].height], [0, 0]);
  await f.deliver('session-b');
  finishStop({ changed: true });
  await stopped;
  assert.equal(f.canvases[1].width, 1920);
  f.listeners.get('media:native-video-error')({}, { sessionId: 'session-a' });
  assert.equal(f.canvases[1].width, 1920);
  f.listeners.get('media:native-video-suspended')({}, { sessionId: 'session-b', suspended: true });
  assert.equal(f.canvases[1].width, 0);
  const paused = await f.deliver('session-b');
  assert.equal(paused.imported.reads, 0);
  assert.equal(paused.imported.releases, 1);
  f.listeners.get('media:native-video-suspended')({}, { sessionId: 'session-b', suspended: false });
  await f.deliver('session-b');
  f.listeners.get('media:native-video-error')({}, { sessionId: 'session-b' });
  assert.equal(f.canvases[2].width, 0);
});

test('主进程发起的停止也立即禁收旧帧，新会话正常交付', async () => {
  const f = fixture();
  await f.deliver();
  f.listeners.get('media:native-video-stopping')({}, { sessionId: 'session-a' });
  const late = await f.deliver('session-a');
  assert.equal(late.imported.reads, 0);
  assert.equal(late.imported.releases, 1);
  assert.equal(f.canvases[0].width, 0);
  await f.deliver('session-b');
  assert.equal(f.canvases[1].width, 1920);
  assert.equal(f.posts.length, 2);
});

test('跟随切换保留原窗口时，预加载继续交付原会话画面', async () => {
  const f = fixture();
  const retained = { sessionId: 'session-a', gameFollowId: 'league', changed: false, suspended: false };
  f.options.invoke = async () => retained;
  await f.deliver();
  assert.equal(await f.bridge.switchNativeGameVideo('league', 'window:8:0', 60, {}, {}), retained);
  assert.equal(f.invocations[0][0], 'media:game-follow:switch');
  await f.deliver();
  assert.equal(f.canvases.length, 1);
  assert.equal(f.posts.length, 2);
});

test('停止失败仍释放画布且不伪报成功，迟到帧在等待期间及失败后都不能重建画布', async () => {
  const f = fixture();
  await f.deliver();
  let rejectStop;
  f.options.invoke = () => new Promise((_resolve, reject) => { rejectStop = reject; });
  const stopped = f.bridge.stopNativeVideo('session-a');
  const rejected = assert.rejects(stopped, /controlledStopFailure/);
  const late = await f.deliver('session-a');
  assert.equal(late.imported.reads, 0);
  assert.equal(late.imported.releases, 1);
  assert.equal(f.canvases.length, 1);
  rejectStop(new Error('controlledStopFailure'));
  await rejected;
  assert.equal(f.canvases[0].width, 0);
  const afterFailure = await f.deliver('session-a');
  assert.equal(afterFailure.imported.reads, 0);
  assert.equal(f.canvases.length, 1);
});
