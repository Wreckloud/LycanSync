const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createNativeVideoSession } = require('./native-video-session.cjs');
const { createMediaBackgroundPolicy } = require('./media-background.cjs');
const flush = () => new Promise(resolve => setImmediate(resolve));
function mainRendererFixture() {
  let throttled = true;
  return { isDestroyed: () => false, webContents: { mainFrame: {}, isDestroyed: () => false, send: () => {},
    getBackgroundThrottling: () => throttled, setBackgroundThrottling: value => { throttled = value; } } };
}

function gameRoutingFixture(classify, startFailure, requiresWindowCapture = false, captureAccess) {
  const calls = [];
  const targetState = { alive: true, closed: false };
  const target = { kind: 'window', windowId: '123', lifetimeName: 'Local\\LycanSync.WindowLifetime.1.2.3.123',
    processCreationTime: '456', processId: 123, requiresWindowCapture, executable: 'C:\\Games\\selected.exe' };
  const sandbox = { recording: { active: undefined, withVideoChange: operation => operation() }, mainWindow: mainRendererFixture(), performance, writeMediaDiagnostic: async () => {}, closing: false,
    nativeMediaBridge: {}, sharedTexture: {},
    nativeScreenAudio: { sessionId: undefined, pausePublishing: () => {} },
    nativeVideoSourcesById: new Map([['window:7:0', { kind: 'window', title: 'same title' }]]),
    activityMonitor: { isCaptureGame: classify },
    obsCaptureHost: { state: undefined,
      start: async (sourceId, fps, id, target, settings, resolution) => {
        calls.push({ action: 'start', sourceId, fps, id, target, settings, resolution });
        if (startFailure) throw new Error(startFailure);
        sandbox.obsCaptureHost.state = { videoSessionId: id };
        return { sessionId: id, changed: true };
      },
      stop: async (id) => { calls.push({ action: 'stop', id }); sandbox.obsCaptureHost.state = undefined; return { changed: true }; } },
    mediaHelper: { videoCapture: undefined, videoSourceSnapshot: { state: targetState },
      inspectVideoSource: async () => { calls.push({ action: 'inspect' }); return { ...target }; },
      reserveVideo: async (id) => {
        sandbox.mediaHelper.videoCapture = { state: sandbox.mediaHelper.videoSourceSnapshot.state, sessionId: id };
        calls.push({ action: 'reserve', id });
        return { ...target };
      },
      stopVideo: async (id) => {
        calls.push({ action: 'release', id }); sandbox.mediaHelper.videoCapture = undefined; return { changed: true };
      },
      startVideo: () => assert.fail('不能回退到 Rust') },
    recordVideoFailure: () => {} };
  sandbox.nativeVideo = createNativeVideoSession({ host: sandbox.obsCaptureHost, mediaHelper: sandbox.mediaHelper,
    captureAccess,
    getSources: () => sandbox.nativeVideoSourcesById, isCaptureGame: executable => sandbox.activityMonitor.isCaptureGame(executable),
    getBridge: () => sandbox.nativeMediaBridge, getWindow: () => sandbox.mainWindow, sharedTexture: sandbox.sharedTexture,
    getRecording: () => sandbox.recording, screenAudio: sandbox.nativeScreenAudio,
    getGameFollow: () => sandbox.leagueCaptureFollow, isClosing: () => sandbox.closing,
    setMediaBackgroundActive: createMediaBackgroundPolicy(), platform: 'win32',
    writeDiagnostic: entry => sandbox.writeMediaDiagnostic(entry), recordFailure: (...args) => sandbox.recordVideoFailure(...args),
  });
  return { sandbox, calls, target, start: (settings = { hideCursor: true, hideBorder: true }) => sandbox.nativeVideo.start('window:7:0', 120, settings) };
}

test('先预留窗口身份再分类启动，停止先确认宿主再释放身份', async () => {
  const f = gameRoutingFixture(async () => { f.calls.push({ action: 'classify' }); return false; });
  const started = await f.start();
  assert.equal(started.gameFollowId, undefined);
  const video = f.sandbox.nativeVideo.current;
  assert.equal(video.targetState, f.sandbox.mediaHelper.videoSourceSnapshot.state);
  assert.equal(video.sourceKind, 'window');
  const capture = f.calls.find(call => call.action === 'start');
  assert.equal(capture.target.windowId, f.target.windowId);
  assert.equal(capture.target.executable, undefined);
  await f.sandbox.nativeVideo.stop(started.sessionId);
  assert.deepEqual(f.calls.map(call => call.action), ['reserve', 'classify', 'start', 'stop', 'release']);
  assert.equal(f.sandbox.nativeVideo.current, undefined);
});

test('显示器各帧率均走 OBS，计时记录真实启动且重复停止不触发新清理', async () => {
  const f = gameRoutingFixture(() => assert.fail('显示器不进行游戏分类'));
  const { sandbox } = f;
  sandbox.nativeVideoSourcesById.set('monitor:7:0', { kind: 'monitor' });
  f.target.kind = 'monitor';
  f.target.monitorName = '\\\\.\\DISPLAY2';
  const timings = [];
  sandbox.writeMediaDiagnostic = async entry => timings.push(entry);
  for (const fps of [30, 60, 120]) {
    const started = await sandbox.nativeVideo.start('monitor:7:0', fps, { hideCursor: true, hideBorder: false });
    assert.equal(f.calls.at(-1).fps, fps);
    assert.equal(f.calls.at(-1).target.kind, 'monitor');
    await sandbox.nativeVideo.stop(started.sessionId);
    const count = f.calls.length;
    assert.deepEqual(await sandbox.nativeVideo.stop(started.sessionId), { changed: false });
    assert.equal(f.calls.length, count);
  }
  assert.equal(timings.filter(entry => entry.stage === 'screenVideoStartRequested').length, 3);
  const ready = timings.filter(entry => entry.stage === 'obsReady');
  assert.equal(ready.length, 3);
  assert.ok(ready.every(entry => Number.isFinite(entry.durationMs) && entry.durationMs >= 0));
});

test('停止先禁用远控再清理采集；撤销失败仍回收画面但不报告成功', async () => {
  for (const fails of [false, true]) {
    const f = gameRoutingFixture(async () => false);
    const { sandbox, calls } = f;
    const { sessionId } = await f.start();
    calls.length = 0;
    let finish;
    const control = { controlSessionId: 'control', accepting: true };
    sandbox.mediaHelper.videoCapture.remoteControl = control;
    sandbox.mediaHelper.clearRemoteControl = async (id, controlId) => {
      assert.equal(id, sessionId); assert.equal(controlId, control.controlSessionId);
      calls.push({ action: 'revoke' }); control.accepting = false;
      await new Promise(resolve => { finish = resolve; });
      if (fails) throw new Error('remoteControlInputFailed');
    };
    const stopping = sandbox.nativeVideo.stop(sessionId);
    const rejected = fails ? assert.rejects(stopping, /remoteControlInputFailed/) : undefined;
    assert.equal(control.accepting, false);
    assert.equal(sandbox.nativeVideo.current.stopping, true);
    assert.deepEqual(calls.map(call => call.action), ['revoke']);
    finish();
    if (fails) {
      await rejected;
      assert.equal(sandbox.nativeVideo.current.stopping, true);
      await assert.rejects(f.start(), /AlreadyRunning/);
    } else {
      await stopping;
      assert.equal(sandbox.nativeVideo.current, undefined);
    }
    assert.deepEqual(calls.map(call => call.action), ['revoke', 'stop', 'release']);
  }
});

test('停止等待消费者和槽位确认，最后确认到达后立即停止宿主', async context => {
  const f = gameRoutingFixture(async () => false);
  const { sandbox, calls } = f;
  const { sessionId } = await f.start();
  const video = sandbox.nativeVideo.current;
  const host = sandbox.obsCaptureHost.state;
  let releaseReferences, acknowledgeSlot, confirmRenderer;
  Object.assign(host, { alive: true, child: { pid: 1234 }, releaseSharedTextureSlot: () => new Promise(resolve => { acknowledgeSlot = resolve; }) });
  sandbox.nativeMediaBridge.openSpawnedMediaHelper = () => ({ release() {}, duplicateSharedTexture: () => ({
    withImportHandle: callback => callback('test-handle'), release() {},
  }) });
  sandbox.sharedTexture.subtle = { importSharedTexture: () => ({
    startTransferSharedTexture: () => ({}), release: done => { releaseReferences = done; },
  }) };
  video.renderer.mainFrame = { ipc: { once: (_, callback) => { confirmRenderer = callback; } }, send() {} };
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  sandbox.nativeVideo.receiveFrame(host, { sessionId, slotIndex: 0, pixelFormat: 'bgra',
    contentSize: { width: 1280, height: 720 }, codedSize: { width: 1280, height: 720 } });
  await flush();
  calls.length = 0;
  sandbox.mainWindow.webContents.send = channel => calls.push({ action: channel });
  const stopping = sandbox.nativeVideo.stop(sessionId);
  try {
    assert.deepEqual(calls.map(call => call.action), ['media:native-video-stopping']);
    assert.equal(video.imported.size, 1);
    const now = performance.timeOrigin + performance.now();
    confirmRenderer({}, now, now, now);
    assert.equal(video.imported.size, 1);
    releaseReferences();
    assert.equal(video.imported.size, 0);
    assert.equal(video.pendingSlotReleases.size, 1);
    context.mock.timers.tick(4); await flush();
    assert.equal(calls.some(call => call.action === 'stop'), false);
    acknowledgeSlot(); await flush();
    assert.equal(Date.now(), 4);
    assert.deepEqual(calls.slice(-2).map(call => call.action), ['stop', 'release']);
    assert.equal(sandbox.nativeVideo.current, undefined);
  } finally {
    context.mock.timers.tick(1_200);
    await stopping;
  }
});

test('交付已经超时不再多等 1.2 秒，宿主退出前禁止复用来源', async context => {
  const f = gameRoutingFixture(async () => false);
  const { sandbox, calls } = f;
  await f.start();
  const video = sandbox.nativeVideo.current;
  video.imported.add(0);
  let confirmExit;
  sandbox.obsCaptureHost.shutdown = async (force, reason) => {
    assert.equal(force, true);
    assert.equal(reason, 'textureTimeout');
    await new Promise(resolve => { confirmExit = resolve; });
    sandbox.obsCaptureHost.state = undefined;
  };
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const stopping = sandbox.nativeVideo.notifyFailure(video, 'sharedTextureTransferTimedOut');
  await flush();
  assert.equal(typeof confirmExit, 'function');
  await assert.rejects(f.start(), /AlreadyRunning/);
  assert.equal(calls.some(call => call.action === 'release'), false);
  confirmExit();
  await stopping;
  assert.equal(sandbox.nativeVideo.current, undefined);
  await f.start();
  assert.notEqual(sandbox.nativeVideo.current.sessionId, video.sessionId);
  await sandbox.nativeVideo.stop(sandbox.nativeVideo.current.sessionId);
});

test('纹理释放超时只在宿主退出和身份释放确认后允许重开', async context => {
  for (const failure of [undefined, 'shutdown', 'identity']) {
    const f = gameRoutingFixture(async () => false);
    const { sandbox, calls } = f;
    const { sessionId } = await f.start();
    const video = sandbox.nativeVideo.current;
    video.imported.add(0);
    calls.length = 0;
    const events = [];
    sandbox.writeMediaDiagnostic = async entry => events.push(entry);
    sandbox.obsCaptureHost.shutdown = async (force, reason) => {
      assert.equal(force, true); assert.equal(reason, 'textureTimeout');
      calls.push({ action: 'shutdown' });
      if (failure === 'shutdown') throw new Error('obsCaptureStopUnconfirmed');
      sandbox.obsCaptureHost.state = undefined;
    };
    if (failure === 'identity') sandbox.mediaHelper.stopVideo = async () => { throw new Error('identityReleaseFailed'); };
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
    const stopping = sandbox.nativeVideo.stop(sessionId);
    const rejected = failure ? assert.rejects(stopping, /obsCaptureStopUnconfirmed|identityReleaseFailed/) : undefined;
    context.mock.timers.tick(1300);
    if (failure) {
      await rejected;
      assert.equal(sandbox.nativeVideo.current, video);
      await assert.rejects(f.start(), failure === 'shutdown' ? /obsCaptureStopUnconfirmed/ : /identityReleaseFailed/);
      assert.ok(!events.some(entry => entry.stage === 'screenVideoStopRecovered'));
      assert.equal(calls.filter(call => call.action === 'shutdown').length, failure === 'shutdown' ? 2 : 1);
    } else {
      await stopping;
      assert.equal(sandbox.nativeVideo.current, undefined);
      assert.deepEqual(calls.map(call => call.action), ['shutdown', 'stop', 'release']);
      assert.ok(events.some(entry => entry.stage === 'screenVideoStopRecovered'));
    }
    context.mock.timers.reset();
  }
});

test('宿主未确认停止时保留来源身份，启动失败的清理也不能绕过', async () => {
  for (const startFailure of [undefined, 'controlledStartFailure']) {
    const f = gameRoutingFixture(async () => false, startFailure);
    const { sandbox } = f;
    sandbox.obsCaptureHost.stop = async () => { throw new Error('obsCaptureStopUnconfirmed'); };
    if (startFailure) await assert.rejects(f.start(), /obsCaptureStopUnconfirmed/);
    else {
      const { sessionId } = await f.start();
      await assert.rejects(sandbox.nativeVideo.stop(sessionId), /obsCaptureStopUnconfirmed/);
    }
    assert.ok(sandbox.mediaHelper.videoCapture);
    assert.equal(sandbox.nativeVideo.current.stopping, true);
    await assert.rejects(f.start(), /obsCaptureStopUnconfirmed/);
    assert.equal(f.calls.some(call => call.action === 'release'), false);
  }
});

test('重选仅补做未完成的清理，同时重选只打开一个新会话', async () => {
  const f = gameRoutingFixture(async () => false);
  const { nativeVideo, obsCaptureHost, recording } = f.sandbox;
  const old = await f.start();
  let recordingsStopped = 0;
  recording.active = { videoSessionId: old.sessionId };
  recording.stopAll = async () => { recordingsStopped++; };
  const stopHost = obsCaptureHost.stop;
  obsCaptureHost.stop = async () => { throw new Error('obsCaptureStopUnconfirmed'); };
  await assert.rejects(nativeVideo.stop(old.sessionId), /obsCaptureStopUnconfirmed/);
  obsCaptureHost.stop = stopHost;
  const first = f.start();
  const duplicate = assert.rejects(f.start(), /AlreadyRunning/);
  const current = await first;
  await duplicate;
  assert.notEqual(current.sessionId, old.sessionId);
  assert.equal(recordingsStopped, 1);
  assert.equal(f.calls.filter(call => call.action === 'release').length, 1);
  await assert.rejects(nativeVideo.stop(old.sessionId), /videoSessionMismatch/);
  assert.equal(nativeVideo.current.sessionId, current.sessionId);
  await nativeVideo.stop(current.sessionId);
});

test('宿主已属于其他会话时，旧会话清理不释放新来源', async () => {
  const f = gameRoutingFixture(async () => false);
  const { sessionId } = await f.start();
  const { sandbox } = f;
  const state = sandbox.obsCaptureHost.state;
  state.videoSessionId = 'new-session';
  sandbox.mediaHelper.videoCapture = { sessionId: 'new-session' };
  sandbox.obsCaptureHost.stop = () => assert.fail('不能停止新会话');
  sandbox.mediaHelper.stopVideo = () => assert.fail('不能释放新来源');
  await sandbox.nativeVideo.stop(sessionId);
  assert.equal(sandbox.obsCaptureHost.state, state);
  assert.equal(sandbox.mediaHelper.videoCapture.sessionId, 'new-session');
});

async function switchingFixture() {
  const f = gameRoutingFixture(async () => true);
  f.target.executable = 'D:/Games/League/LeagueClient/LeagueClientUx.exe';
  const follow = {};
  let active = true;
  const { sandbox, calls } = f;
  sandbox.nativeVideoSourcesById.set('window:2:0', { kind: 'window' });
  sandbox.leagueCaptureFollow = {
    require: () => { if (!active) throw new Error('nativeGameFollowUnavailable'); return follow; },
    findSource: async () => ({ sourceId: 'window:2:0' }),
    isCurrentSourceLive: async () => false,
    begin: () => 'league',
    bind: id => { assert.equal(id, 'league'); calls.push({ action: 'bind' }); },
    end: () => { active = false; },
  };
  const initial = await f.start({ hideCursor: false, hideBorder: true });
  calls.length = 0;
  return { ...f, initial, cancel: () => { active = false; },
    switch: () => sandbox.nativeVideo.switchGame('league', 'window:2:0', 60,
      { hideCursor: false, hideBorder: true }, { width: 1920, height: 1080 }) };
}

test('跟随切换先确认旧会话停止，再以同一授权启动新窗口', async () => {
  const f = await switchingFixture();
  const started = await f.switch();
  assert.equal(started.gameFollowId, 'league');
  assert.equal(f.calls[0].action, 'stop');
  assert.equal(f.calls[0].id, f.initial.sessionId);
  assert.deepEqual(f.calls.map(call => call.action), ['stop', 'release', 'reserve', 'bind', 'start']);
  assert.equal(f.calls.at(-1).sourceId, 'window:2:0');
  assert.equal(f.sandbox.nativeVideo.current.gameFollowId, f.initial.gameFollowId);
  await f.sandbox.nativeVideo.stop(started.sessionId);
});

test('旧来源清理等待中取消或停止失败，不会启动新窗口', async () => {
  for (const failure of [false, true]) {
    const f = await switchingFixture();
    let finish;
    f.sandbox.obsCaptureHost.stop = () => new Promise((resolve, reject) => {
      finish = () => failure ? reject(new Error('obsCaptureStopUnconfirmed')) : resolve({ changed: true });
    });
    const rejected = assert.rejects(f.switch(), failure ? /StopUnconfirmed/ : /nativeGameFollowUnavailable/);
    await flush();
    if (!failure) f.cancel();
    finish(); await rejected;
    assert.equal(f.calls.some(call => call.action === 'start'), false);
  }
});

test('来源改变、其他共享占用和非法参数在停止旧共享前拒绝', async () => {
  for (const invalid of ['source', 'owner', 'settings']) {
    const f = await switchingFixture();
    if (invalid === 'source') f.sandbox.leagueCaptureFollow.findSource = async () => ({ sourceId: 'window:3:0' });
    if (invalid === 'owner') f.sandbox.nativeVideo.current.gameFollowId = 'other';
    await assert.rejects(invalid === 'settings'
      ? f.sandbox.nativeVideo.switchGame('league', 'window:2:0', 180, {}, {}) : f.switch(), /nativeGameFollow/);
    assert.equal(f.calls.some(call => ['start', 'stop'].includes(call.action)), false);
    await f.sandbox.nativeVideo.stop(f.initial.sessionId);
  }
});

function leagueRoutingFixture() {
  const { createLeagueCaptureFollow } = require('./league-capture.cjs');
  const f = gameRoutingFixture(async executable => executable.endsWith('League of Legends.exe'));
  const sources = f.sandbox.nativeVideoSourcesById;
  const reserve = f.sandbox.mediaHelper.reserveVideo;
  f.sandbox.mediaHelper.reserveVideo = async (id, sourceId) => {
    await reserve(id);
    return { ...sources.get(sourceId) };
  };
  f.sandbox.leagueCaptureFollow = createLeagueCaptureFollow({
    discoveryState: () => f.sandbox.mediaHelper.videoSourceSnapshot.state,
    listSources: async () => ({ sources: [...sources.keys()].map(sourceId => ({ kind: 'window', sourceId })) }),
    inspectSource: async sourceId => sources.get(sourceId),
  });
  return { ...f, sources };
}

for (const windowMethod of ['auto', 'game', 'window']) {
  test(`从对局直接共享，无需预检即可回大厅再进下一局（${windowMethod}）`, async () => {
    const { sandbox, target, calls, sources, start } = leagueRoutingFixture();
    const match = 'window:7:0', lobby = 'window:8:0', next = 'window:9:0';
    const game = { ...target, executable: 'D:/Games/League/Game/League of Legends.exe' };
    sources.set(match, game);
    sources.set(lobby, { ...target, windowId: '8', executable: 'D:/Games/League/LeagueClient/LeagueClientUx.exe' });
    const settings = { hideCursor: false, hideBorder: windowMethod === 'game', windowMethod };
    const { gameFollowId } = await start(settings);
    assert.ok(gameFollowId);
    const change = sourceId => sandbox.nativeVideo.switchGame(gameFollowId, sourceId, 60, settings, { width: 1920, height: 1080 });
    sources.delete(match);
    assert.equal((await change(lobby)).gameFollowId, gameFollowId);
    sources.set(next, { ...game, windowId: '9', processId: 321 });
    const started = await change(next);
    assert.equal(started.gameFollowId, gameFollowId);
    const kind = windowMethod === 'window' ? 'window' : 'game';
    assert.deepEqual(calls.filter(c => c.action === 'start').map(c => [c.sourceId, c.target.kind]),
      [[match, kind], [lobby, 'window'], [next, kind]]);
    await sandbox.nativeVideo.stop(started.sessionId);
    assert.throws(() => sandbox.leagueCaptureFollow.require(gameFollowId), /nativeGameFollowUnavailable/);
  });
}

test('对局候选消失后保留身份仍有效的大厅，身份更换时不报告保留成功', async () => {
  const f = leagueRoutingFixture();
  const lobby = 'window:7:0', match = 'window:8:0';
  f.target.executable = 'D:/Games/League/LeagueClientUx.exe';
  const { sources } = f;
  sources.set(lobby, f.target);
  assert.deepEqual(await f.sandbox.nativeVideo.prepare(lobby), { prepared: true, followGame: 'league' });
  const initial = await f.start({ hideCursor: false, hideBorder: true, windowMethod: 'auto' });
  const switchMatch = () => f.sandbox.nativeVideo.switchGame(initial.gameFollowId, match, 60,
    { hideCursor: false, hideBorder: true }, { width: 1920, height: 1080 });
  try {
    sources.set(match, { ...f.target, windowId: '8', executable: 'D:/Games/League/Game/League of Legends.exe' });
    assert.equal((await f.sandbox.leagueCaptureFollow.findSource(initial.gameFollowId)).sourceId, match);
    sources.delete(match);
    assert.deepEqual(await switchMatch(), { ...initial, changed: false, suspended: false });
    assert.equal(f.sandbox.nativeVideo.current.sessionId, initial.sessionId);
    assert.equal(f.calls.filter(call => call.action === 'stop').length, 0);
    sources.set(lobby, { ...f.target, processCreationTime: 'new-identity' });
    await assert.rejects(switchMatch(), /nativeGameFollowTargetInvalid/);
  } finally { await f.sandbox.nativeVideo.stop(initial.sessionId); }
});

test('共享停止先暂停声音发布，等待录像收尾，再停止声音和画面', async () => {
  for (const recordingKind of ['active']) {
    const f = gameRoutingFixture(async () => false);
    const { sandbox, calls } = f;
    const { sessionId } = await f.start();
    calls.length = 0;
    sandbox.recording[recordingKind] = { videoSessionId: sessionId };
    let finish;
    sandbox.nativeScreenAudio.pausePublishing = id => { assert.equal(id, sessionId); calls.push({ action: 'pause-audio' }); };
    sandbox.recording.stopAll = () => new Promise(resolve => {
      calls.push({ action: 'recording-stop' }); finish = resolve;
    });
    sandbox.nativeScreenAudio.sessionId = sessionId;
    sandbox.nativeScreenAudio.stop = async id => { assert.equal(id, sessionId); calls.push({ action: 'audio-stop' }); };
    const stopped = sandbox.nativeVideo.stop(sessionId);
    assert.deepEqual(calls.map(call => call.action), ['pause-audio', 'recording-stop']);
    finish(); await stopped;
    assert.deepEqual(calls.map(call => call.action), ['pause-audio', 'recording-stop', 'audio-stop', 'stop', 'release']);
  }
});

test('页面销毁后故障仍停止采集，不向已销毁页面发送通知', async () => {
  const f = gameRoutingFixture(async () => false);
  await f.start();
  const { sandbox } = f;
  sandbox.mainWindow.webContents.isDestroyed = () => true;
  sandbox.mainWindow.webContents.send = () => { throw new Error('Object has been destroyed'); };
  await sandbox.nativeVideo.notifyFailure(sandbox.nativeVideo.current, 'captureTargetClosed');
  assert.equal(sandbox.nativeVideo.current, undefined);
  assert.equal(sandbox.mediaHelper.videoCapture, undefined);
});

test('旧会话故障不能再发通知或改变新共享', async () => {
  const f = gameRoutingFixture(async () => false);
  const old = await f.start();
  const { sandbox } = f;
  const oldVideo = sandbox.nativeVideo.current;
  await sandbox.nativeVideo.stop(old.sessionId);
  const next = await f.start();
  const messages = [];
  sandbox.mainWindow.webContents.send = (...args) => messages.push(args);
  await sandbox.nativeVideo.notifyFailure(oldVideo, 'sharedTextureSlotReleaseFailed');
  assert.deepEqual(messages, []);
  assert.equal(sandbox.nativeVideo.current.sessionId, next.sessionId);
  assert.equal(sandbox.nativeVideo.current.stopping, false);
  await sandbox.nativeVideo.stop(next.sessionId);
});

test('暂停事件只更新当前宿主会话，页面销毁不打断暂停状态接收', async () => {
  const f = gameRoutingFixture(async () => false);
  const { sessionId } = await f.start();
  const { sandbox } = f;
  const video = sandbox.nativeVideo.current;
  const state = sandbox.obsCaptureHost.state;
  sandbox.nativeVideo.suspend({ videoSessionId: sessionId }, { sessionId, suspended: true });
  sandbox.nativeVideo.suspend(state, { sessionId: 'old', suspended: true });
  assert.equal(video.suspended, undefined);
  assert.equal(video.suspensionChangedAt, undefined);
  sandbox.mainWindow.webContents.isDestroyed = () => true;
  sandbox.mainWindow.webContents.send = () => { throw new Error('Object has been destroyed'); };
  sandbox.nativeVideo.suspend(state, { sessionId, suspended: true });
  assert.equal(video.suspended, true);
  const changedAt = video.suspensionChangedAt;
  assert.ok(Number.isFinite(changedAt));
  sandbox.nativeVideo.suspend(state, { sessionId, suspended: true });
  assert.equal(video.suspensionChangedAt, changedAt);
  await sandbox.nativeVideo.stop(sessionId);
  sandbox.nativeVideo.suspend(state, { sessionId, suspended: false });
  assert.equal(video.suspended, true);
});

test('选窗准备仅检查身份与分类，同一选择合并请求，启动复用分类但重新预留身份', async () => {
  let classified = 0;
  const f = gameRoutingFixture(async () => { classified++; return true; });
  const prepare = () => f.sandbox.nativeVideo.prepare('window:7:0');
  await Promise.all([prepare(), prepare()]);
  assert.equal(classified, 1);
  assert.deepEqual(f.calls.map(call => call.action), ['inspect']);
  assert.equal(f.sandbox.nativeVideo.current, undefined);
  assert.equal(f.sandbox.mediaHelper.videoCapture, undefined);
  const started = await f.start();
  assert.equal(classified, 1);
  assert.deepEqual(f.calls.map(call => call.action), ['inspect', 'reserve', 'start']);
  assert.equal(f.calls.at(-1).target.kind, 'game');
  await f.sandbox.nativeVideo.stop(started.sessionId);
});

test('正式共享先完成分类与启动，旧准备的身份检查迟到时不再分类', async () => {
  const f = gameRoutingFixture(async () => { f.calls.push({ action: 'classify' }); return true; });
  let finishInspect;
  f.sandbox.mediaHelper.inspectVideoSource = () => new Promise(resolve => { finishInspect = resolve; });
  const preparing = f.sandbox.nativeVideo.prepare('window:7:0');
  const started = await f.start();
  try {
    assert.deepEqual(f.calls.map(call => call.action), ['reserve', 'classify', 'start']);
    finishInspect({ ...f.target });
    assert.deepEqual(await preparing, { prepared: false });
    assert.deepEqual(f.calls.map(call => call.action), ['reserve', 'classify', 'start']);
    assert.equal(f.sandbox.nativeVideo.current.sessionId, started.sessionId);
  } finally { await f.sandbox.nativeVideo.stop(started.sessionId); }
});

test('选窗准备取消后，迟到的身份检查结果不再发起游戏分类', async () => {
  let classified = 0;
  const f = gameRoutingFixture(async () => { classified++; return true; });
  let finishInspect;
  f.sandbox.mediaHelper.inspectVideoSource = () => new Promise(resolve => { finishInspect = resolve; });
  const preparing = f.sandbox.nativeVideo.prepare('window:7:0');
  await f.sandbox.nativeVideo.prepare(null);
  finishInspect({ ...f.target });
  assert.deepEqual(await preparing, { prepared: false });
  assert.equal(classified, 0);
});

test('窗口实例或 helper 身份改变，旧准备结果不能替代启动时的权威身份', async () => {
  for (const field of ['lifetimeName', 'processCreationTime', 'processId', 'requiresWindowCapture', 'executable', 'helper']) {
    let classified = 0;
    const f = gameRoutingFixture(async () => ++classified === 1);
    await f.sandbox.nativeVideo.prepare('window:7:0');
    if (field === 'helper') f.sandbox.mediaHelper.videoSourceSnapshot.state = { alive: true, closed: false };
    else if (field === 'requiresWindowCapture') f.target[field] = true;
    else if (field === 'processId') f.target[field]++;
    else f.target[field] += '-new';
    const started = await f.start();
    assert.equal(classified, field === 'requiresWindowCapture' ? 1 : 2);
    assert.equal(f.calls.at(-1).target.kind, 'window');
    await f.sandbox.nativeVideo.stop(started.sessionId);
  }
});

test('取消准备使迟到分类失效，不采集也不覆盖下一次选择', async () => {
  let finish;
  const f = gameRoutingFixture(() => new Promise(resolve => { finish = resolve; }));
  const preparing = f.sandbox.nativeVideo.prepare('window:7:0');
  await flush();
  await f.sandbox.nativeVideo.prepare(null);
  finish(true);
  assert.equal((await preparing).prepared, false);
  assert.equal(f.sandbox.nativeVideo.current, undefined);
  assert.deepEqual(f.calls.map(call => call.action), ['inspect']);
});

test('可选准备失败不停止正在工作的共享，也不保留失败的准备缓存', async () => {
  const f = gameRoutingFixture(async () => false);
  const started = await f.start();
  const current = f.sandbox.nativeVideo.current;
  f.sandbox.mediaHelper.inspectVideoSource = async () => { throw new Error('videoSourceExpired'); };
  await assert.rejects(f.sandbox.nativeVideo.prepare('window:7:0'), /videoSourceExpired/);
  assert.equal(f.sandbox.nativeVideo.current, current);
  assert.equal(f.calls.filter(call => call.action === 'stop').length, 0);
  await f.sandbox.nativeVideo.stop(started.sessionId);
});

test('只在采集会话期间关闭后台节流，停止和启动失败清理后恢复原值', async () => {
  for (const initial of [true, false]) {
    const f = gameRoutingFixture(async () => false);
    const contents = f.sandbox.mainWindow.webContents;
    contents.setBackgroundThrottling(initial);
    const started = await f.start();
    assert.equal(contents.getBackgroundThrottling(), false);
    await f.sandbox.nativeVideo.stop(started.sessionId);
    assert.equal(contents.getBackgroundThrottling(), initial);
  }
  const failed = gameRoutingFixture(async () => false, 'captureBorderUnsupported');
  await assert.rejects(failed.start(), /captureBorderUnsupported/);
  assert.equal(failed.sandbox.mainWindow.webContents.getBackgroundThrottling(), true);
  assert.equal(failed.sandbox.nativeVideo.current, undefined);
});

test('手动游戏跳过分类器，仍只绑定原窗口', async () => {
  const { start, calls } = gameRoutingFixture(() => assert.fail('手动方式不能被分类器覆盖'));
  await start({ hideCursor: false, hideBorder: true, windowMethod: 'game' });
  const target = calls.find(call => call.action === 'start').target;
  assert.equal(target.kind, 'game');
  assert.equal(target.windowId, '123');
  assert.equal(target.processCreationTime, '456');
  assert.equal(target.executable, undefined);
});

test('手动窗口采集允许同一个游戏窗口避开游戏采集通道', async () => {
  const { calls, start } = gameRoutingFixture(() => assert.fail('显式选择窗口采集不应再按游戏分类'));
  await start({ hideCursor: false, hideBorder: false, windowMethod: 'window' });
  const target = calls.find(call => call.action === 'start').target;
  assert.equal(target.kind, 'window');
  assert.equal(target.windowId, '123');
});

test('管理员游戏只在确认共享后请求权限，沿用原窗口身份', async () => {
  let authorizations = 0;
  const f = gameRoutingFixture(async () => true, undefined, false, { prepare: async () => { authorizations++; } });
  f.target.requiresElevation = true;
  await f.sandbox.nativeVideo.prepare('window:7:0');
  assert.equal(authorizations, 0);
  await f.start({ hideCursor: false, hideBorder: false, windowMethod: 'auto' });
  assert.equal(authorizations, 1);
  assert.deepEqual(f.calls.find(call => call.action === 'start').target, { kind: 'game', windowId: '123',
    lifetimeName: f.target.lifetimeName, processId: 123, processCreationTime: '456', elevated: true });
});

test('跳过授权后使用原窗口共享，包括手动选游戏采集时', async () => {
  for (const method of ['auto', 'game']) {
    const f = gameRoutingFixture(async () => true, undefined, false,
      { prepare: async () => { throw new Error('captureAccessCancelled'); } });
    f.target.requiresElevation = true;
    await f.start({ hideCursor: false, hideBorder: true, windowMethod: method });
    const capture = f.calls.find(call => call.action === 'start');
    assert.equal(capture.target.kind, 'window');
    assert.equal(capture.target.windowId, f.target.windowId);
    assert.deepEqual(capture.settings, { hideCursor: false, hideBorder: false, windowMethod: 'window' });
  }
});

test('授权等待中停止后，迟到授权不能启动游戏采集', async () => {
  let authorize;
  const f = gameRoutingFixture(async () => true, undefined, false,
    { prepare: () => new Promise(resolve => { authorize = resolve; }) });
  f.target.requiresElevation = true;
  const starting = f.start();
  const rejected = assert.rejects(starting, /nativeVideoSessionStopped/);
  await flush();
  await f.sandbox.nativeVideo.stop(f.sandbox.nativeVideo.current.sessionId);
  authorize(); await rejected;
  assert.ok(!f.calls.some(call => call.action === 'start'));
});

test('自动授权组件不可用时仍能共享窗口，未知异常明确失败', async () => {
  for (const code of ['captureAccessUnavailable', 'unexpectedFailure']) {
    const f = gameRoutingFixture(async () => true, undefined, false,
      { prepare: async () => { throw new Error(code); } });
    f.target.requiresElevation = true;
    const result = f.start({ hideCursor: false, hideBorder: false, windowMethod: 'auto' });
    if (code === 'captureAccessUnavailable') {
      await result;
      assert.equal(f.calls.find(call => call.action === 'start').target.kind, 'window');
    } else await assert.rejects(result, /unexpectedFailure/);
  }
});

test('普通程序和已知兼容例外不因目标提权而申请游戏权限', async () => {
  for (const compatibility of [false, true]) {
    const f = gameRoutingFixture(async () => false, undefined, compatibility,
      { prepare: () => assert.fail('ordinary window must not elevate') });
    f.target.requiresElevation = true;
    await f.start({ hideCursor: false, hideBorder: false, windowMethod: 'auto' });
    assert.equal(f.calls.find(call => call.action === 'start').target.kind, 'window');
  }
});

test('已知兼容例外自动走普通窗口源；手动游戏仍明确执行', async () => {
  for (const method of ['auto', 'game']) {
    const { calls, start } = gameRoutingFixture(() => assert.fail('权限受限时不依赖游戏分类'), undefined, true);
    await start({ hideCursor: false, hideBorder: true, windowMethod: method });
    const target = calls.find(call => call.action === 'start').target;
    assert.equal(target.kind, method === 'game' ? 'game' : 'window');
    assert.equal(target.windowId, '123');
    assert.equal(target.processId, 123);
    assert.equal(target.requiresWindowCapture, undefined);
  }
});

test('所选游戏走精确钩子并保留来源与偏好；启动失败清理身份，不降级窗口或整屏', async () => {
  for (const failure of [undefined, 'obsGameBindingUnavailable', 'obsGameTargetMismatch']) {
    const { sandbox, calls, start } = gameRoutingFixture(async (executable) => {
      assert.equal(executable, 'C:\\Games\\selected.exe'); return true;
    }, failure);
    if (failure) await assert.rejects(start(), new RegExp(failure));
    else {
      const started = await start();
      assert.equal(sandbox.nativeVideo.current.sourceKind, 'window');
      await sandbox.nativeVideo.stop(started.sessionId);
    }
    const capture = calls.find((entry) => entry.action === 'start');
    assert.equal(capture.sourceId, 'window:7:0');
    assert.equal(capture.target.kind, 'game');
    assert.equal(capture.target.windowId, '123');
    assert.equal(capture.target.executable, undefined);
    assert.equal(calls.filter((entry) => entry.action === 'start').length, 1);
    assert.equal(calls.at(-1).action, 'release');
    assert.equal(sandbox.nativeVideo.current, undefined);
  }
});

test('程序分类失败不启动采集，预留身份仍被释放', async () => {
  const { sandbox, calls, start } = gameRoutingFixture(async () => { throw new Error('obsCaptureGameDetectionFailed'); });
  await assert.rejects(start(), /obsCaptureGameDetectionFailed/);
  assert.equal(calls.some((entry) => entry.action === 'start'), false);
  assert.equal(calls.at(-1).action, 'release');
  assert.equal(sandbox.nativeVideo.current, undefined);
});

test('分类等待中重复启动被拒绝；停止后迟到结果不能重开或关闭新会话', async () => {
  let resolveOld;
  let count = 0;
  const { sandbox, calls, start } = gameRoutingFixture(() => ++count === 1
    ? new Promise((resolve) => { resolveOld = resolve; }) : Promise.resolve(true));
  const old = assert.rejects(start(), /nativeVideoSessionStopped/);
  await flush();
  await assert.rejects(start(), /videoCaptureAlreadyRunning/);
  const oldId = sandbox.nativeVideo.current.sessionId;
  await sandbox.nativeVideo.stop(oldId);
  const current = await start();
  const state = sandbox.obsCaptureHost.state;
  resolveOld(true);
  await old;
  assert.equal(sandbox.obsCaptureHost.state, state);
  assert.equal(sandbox.nativeVideo.current.sessionId, current.sessionId);
  assert.equal(calls.filter((entry) => entry.action === 'start').length, 1);
  await sandbox.nativeVideo.stop(current.sessionId);
});

