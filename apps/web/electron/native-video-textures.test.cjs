const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { createNativeVideoTextures } = require('./native-video-textures.cjs');

const sessionId = '12345678-1234-1234-1234-123456789abc';
const flush = () => new Promise(resolve => setImmediate(resolve));

function textureTransferFixture(onStep = () => {}) {
  const events = [], failures = [], releases = [];
  const ipc = new EventEmitter();
  const replies = [];
  const mainFrame = { ipc, send(channel, id, transfer, transferId, expiresAt) {
    assert.equal(channel, 'media:native-video:frame');
    assert.equal(id, sessionId);
    assert.equal(transfer, 'transfer');
    assert.ok(expiresAt > performance.timeOrigin);
    replies.push('media:native-video:released:' + transferId);
    onStep('submit');
  } };
  let mainReleases = 0;
  let openedHosts = 0, releasedHosts = 0;
  const renderer = { mainFrame, isDestroyed: () => false, isLoadingMainFrame: () => false,
    getBackgroundThrottling: () => false };
  const video = { sessionId, renderer, stopping: false, failureNotified: false, sourceFrameReceived: true,
    textureTransfers: 0, totalTextureTransferMs: 0, imported: new Set(), pendingSlotReleases: new Set() };
  const state = { alive: true, closed: false, child: { pid: 1234 }, executablePath: 'C:\\obs\\host.exe',
    releaseSharedTextureSlot: async (id, slot) => releases.push([id, slot]) };
  const imported = { startTransferSharedTexture: () => 'transfer',
    release: done => { onStep('release'); mainReleases++; done?.(); } };
  const sandbox = { recording: { active: undefined, withVideoChange: operation => operation() }, performance, nativeVideoSession: video,
    mainWindow: { isDestroyed: () => false, isMinimized: () => true, isVisible: () => false },
    nativeMediaBridge: { openSpawnedMediaHelper: (pid, path) => {
      assert.equal(pid, state.child.pid);
      assert.equal(path, state.executablePath);
      openedHosts++;
      return { release: () => { releasedHosts++; }, duplicateSharedTexture: () => ({
        withImportHandle: callback => callback('opaque'), release: () => {} }) };
    } },
    sharedTexture: { subtle: { importSharedTexture: () => { onStep('import'); return imported; } } },
    writeMediaDiagnostic: async event => events.push(event),
    recordVideoFailure: (stage, _error, _frame, details) => events.push({ stage, ...details }),
    notifyNativeVideoError: (_video, code) => { failures.push(code); video.stopping = true; },
  };
  const textures = createNativeVideoTextures({
    getVideo: () => sandbox.nativeVideoSession, getBridge: () => sandbox.nativeMediaBridge,
    getWindow: () => sandbox.mainWindow, sharedTexture: sandbox.sharedTexture,
    writeDiagnostic: sandbox.writeMediaDiagnostic, recordFailure: sandbox.recordVideoFailure,
    notifyFailure: sandbox.notifyNativeVideoError,
  });
  const frame = { sessionId, slotIndex: 0, pixelFormat: 'bgra',
    codedSize: { width: 1920, height: 1080 }, contentSize: { width: 1920, height: 1080 }, timestampMicros: 1 };
  textures.receiveFrame(state, frame);
  return { sandbox, textures, state, frame, video, imported, events, failures, releases,
    hostCounts: () => ({ opened: openedHosts, released: releasedHosts }),
    replies, ipc, complete: (reply = replies.at(-1)) => {
      const now = performance.timeOrigin + performance.now();
      return ipc.emit(reply, {}, now, now, now);
    },
    mainReleases: () => mainReleases };
}

test('慢回执单独计时，不能把异步等待归给同步导入、提交或释放', async context => {
  let clock = 0;
  context.mock.method(performance, 'now', () => clock);
  for (const stage of ['import', 'submit', 'release', null]) {
    const f = textureTransferFixture(step => { if (stage === step) clock += 120; });
    clock += 240;
    f.complete();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.video.lastSlowTextureAck.durationMs, 240);
    if (stage) {
      assert.equal(f.video.lastSlowTextureSync.stage, stage);
      assert.equal(f.video.lastSlowTextureSync.durationMs, 120);
    } else assert.equal(f.video.lastSlowTextureSync, undefined);
  }
});

test('纹理同步调用阻塞超过一秒时只记录对应阶段，不依赖麦克风在采集', async context => {
  let clock = 0;
  context.mock.method(performance, 'now', () => clock);
  for (const [stage, expected] of [['import', 'textureImportDelayed'], ['submit', 'textureSubmitDelayed'],
    ['release', 'textureReleaseDelayed']]) {
    const f = textureTransferFixture(step => { if (stage === step) clock += 1_500; });
    f.complete();
    await flush();
    assert.deepEqual(f.events.filter(event => event.stage.endsWith('Delayed')), [{ stage: expected, durationMs: 1500 }]);
    assert.deepEqual(f.failures, []);
    assert.equal(f.releases.length, 1);
  }
});

test('在途纹理不能提前释放或复用，交付完成后仅归还一次', async () => {
  const f = textureTransferFixture();
  assert.equal(f.video.imported.size, 1);
  assert.equal(f.mainReleases(), 0);
  assert.equal(f.releases.length, 0);
  f.complete();
  await flush();
  assert.equal(f.mainReleases(), 1);
  assert.deepEqual(f.releases, [[sessionId, 0]]);
  assert.equal(f.video.imported.size, 0);
  assert.deepEqual(f.failures, []);
});

test('三个槽位都在等页面，5 秒内恢复后各归还一次，旧回执不能释放复用的槽位', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const f = textureTransferFixture();
  for (const slotIndex of [1, 2]) f.textures.receiveFrame(f.state, { ...f.frame, slotIndex });
  context.mock.timers.tick(4_999);
  assert.equal(f.mainReleases(), 0);
  assert.equal(f.video.imported.size, 3);
  const [first, second, third] = f.replies;
  [third, first, second].forEach(f.complete);
  await flush();
  assert.deepEqual(f.releases.map(([, slot]) => slot), [2, 0, 1]);
  f.textures.receiveFrame(f.state, f.frame);
  f.complete(first);
  assert.equal(f.mainReleases(), 3);
  f.complete();
  context.mock.timers.tick(5_000);
  assert.equal(f.video.textureTransfers, 4);
  assert.equal(f.mainReleases(), 4);
  assert.equal(f.ipc.eventNames().length, 0);
  assert.deepEqual(f.failures, []);
});

test('主进程恢复时先处理排队的按时回执，同一次阻塞只记一次分段耗时', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  context.mock.method(performance, 'now', () => clock);
  const f = textureTransferFixture();
  f.textures.receiveFrame(f.state, { ...f.frame, slotIndex: 1 });
  const start = performance.timeOrigin;
  // 恢复时超时任务先到，IPC 次之。页面已在第 6 毫秒释放纹理。
  setTimeout(() => {
    for (const reply of f.replies) f.ipc.emit(reply, {}, start + 1, start + 3, start + 6);
  }, 5_000);
  clock = 6_690;
  context.mock.timers.tick(6_690);
  await flush();
  assert.deepEqual(f.failures, []);
  assert.equal(f.video.textureTransfers, 2);
  assert.equal(f.releases.length, 2);
  assert.equal(f.ipc.eventNames().length, 0);
  assert.deepEqual(f.events.filter(e => e.stage === 'screenTextureDelayed'), [
    { stage: 'screenTextureDelayed', durationMs: 6690, rendererQueueMs: 1, rendererCopyMs: 2,
      rendererReleaseMs: 3, mainAckMs: 6684 },
  ]);
});

test('页面到期限才释放时，即使回执先于超时任务也不能续传', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  context.mock.method(performance, 'now', () => clock);
  const f = textureTransferFixture();
  const start = performance.timeOrigin;
  clock = 5_000;
  f.ipc.emit(f.replies[0], {}, start, start + 2, start + 5_000);
  context.mock.timers.tick(6_000);
  assert.deepEqual(f.failures, ['sharedTextureTransferTimedOut']);
  assert.equal(f.events.find(e => e.stage === 'sendTexture').durationMs, 5_000);
  assert.equal(f.mainReleases(), 1);
  assert.deepEqual(f.releases, []);
});

test('5 秒仍未确认时停止，不复用未确认的槽位，也不处理迟到回执', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const f = textureTransferFixture();
  context.mock.timers.tick(5_000);
  f.complete();
  assert.deepEqual(f.failures, ['sharedTextureTransferTimedOut']);
  const event = f.events.find(entry => entry.stage === 'sendTexture');
  assert.equal(event.rendererAlive, true);
  assert.equal(event.windowMinimized, true);
  assert.equal(event.backgroundThrottling, false);
  assert.equal(event.code, 'sharedTextureTransferTimedOut');
  assert.equal(f.mainReleases(), 1);
  assert.equal(f.ipc.eventNames().length, 0);
  assert.equal(f.video.imported.size, 1);
  assert.deepEqual(f.releases, []);
});

test('主动停止或新会话开始后的迟到超时只回收旧引用', context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stopped of [true, false]) {
    const f = textureTransferFixture();
    if (stopped) f.video.stopping = true;
    else f.sandbox.nativeVideoSession = { sessionId: 'next' };
    context.mock.timers.tick(5_000);
    assert.deepEqual(f.failures, []);
    assert.deepEqual(f.events, []);
    assert.equal(f.mainReleases(), 1);
    assert.equal(f.ipc.eventNames().length, 0);
  }
});

test('发出前失败直接回收主进程引用，不等待不存在的回执', async () => {
  const f = textureTransferFixture();
  f.complete();
  await flush();
  f.video.renderer.mainFrame.send = () => { throw new Error('frameDestroyed'); };
  f.textures.receiveFrame(f.state, f.frame);
  await flush();
  assert.deepEqual(f.failures, ['sharedTextureTransferFailed']);
  assert.equal(f.mainReleases(), 2);
  assert.equal(f.releases.length, 2);
  assert.equal(f.ipc.eventNames().length, 0);
});

test('每个宿主复用同一进程句柄，停止和关闭重复清理只释放一次', async () => {
  const f = textureTransferFixture();
  f.complete(); await flush();
  f.textures.receiveFrame(f.state, f.frame);
  f.complete(); await flush();
  assert.deepEqual(f.hostCounts(), { opened: 1, released: 0 });
  f.textures.releaseHost(f.state);
  f.textures.releaseHost(f.state);
  assert.deepEqual(f.hostCounts(), { opened: 1, released: 1 });
});

test('旧会话槽位回收的迟到失败不通知或停止新会话', async () => {
  const f = textureTransferFixture();
  let rejectRelease;
  f.state.releaseSharedTextureSlot = () => new Promise((_, reject) => { rejectRelease = reject; });
  f.complete(); await flush();
  assert.equal(f.video.pendingSlotReleases.size, 1);
  f.sandbox.nativeVideoSession = { sessionId: 'next' };
  const eventsBeforeFailure = f.events.length;
  rejectRelease(new Error('videoSessionMismatch'));
  await flush();
  assert.equal(f.video.pendingSlotReleases.size, 0);
  assert.equal(f.events.length, eventsBeforeFailure);
  assert.deepEqual(f.failures, []);
});

test('当前会话槽位释放失败明确停止并记录原因', async () => {
  const f = textureTransferFixture();
  f.state.releaseSharedTextureSlot = async () => { throw new Error('sharedTextureSlotReleaseFailed'); };
  f.complete(); await flush();
  assert.equal(f.video.pendingSlotReleases.size, 0);
  assert.ok(f.events.some(event => event.stage === 'releaseTextureSlot'));
  assert.deepEqual(f.failures, ['sharedTextureSlotReleaseFailed']);
});

test('重复槽位触发安全停止，但消费者未释放前不能归还旧纹理槽位', async () => {
  const f = textureTransferFixture();
  f.textures.receiveFrame(f.state, f.frame);
  assert.deepEqual(f.failures, ['sharedTextureImportFailed']);
  assert.equal(f.video.stopping, true);
  f.textures.receiveFrame(f.state, f.frame);
  assert.equal(f.mainReleases(), 0);
  assert.deepEqual(f.releases, []);
  assert.equal(f.video.imported.size, 1);

  f.complete(); await flush();
  assert.equal(f.mainReleases(), 1);
  assert.deepEqual(f.releases, [[sessionId, 0]]);
  assert.equal(f.video.imported.size, 0);
  assert.deepEqual(f.releases, [[sessionId, 0]]);
  f.textures.releaseHost(f.state);
});

test('未交付的新纹理导入失败仍归还自己的槽位，不等待不存在的消费者', async () => {
  const f = textureTransferFixture();
  f.complete(); await flush();
  f.sandbox.sharedTexture.subtle.importSharedTexture = () => { throw new Error('controlledImportFailure'); };
  f.textures.receiveFrame(f.state, f.frame);
  await flush();
  assert.deepEqual(f.failures, ['sharedTextureImportFailed']);
  assert.deepEqual(f.releases, [[sessionId, 0], [sessionId, 0]]);
  assert.equal(f.mainReleases(), 1);
  assert.equal(f.video.imported.size, 0);
  f.textures.releaseHost(f.state);
});

