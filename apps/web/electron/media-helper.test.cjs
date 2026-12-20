const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { test } = require('node:test');
const { MediaHelperManager } = require('./media-helper.cjs');

const videoSourceDiscovery = { available: true, reason: 'available' };

class FakeHelper extends EventEmitter {
  constructor(mode = {}) {
    super();
    this.mode = mode;
    this.commands = [];
    this.killCount = 0;
    this.closed = false;
    this.capabilitiesCount = 0;
    this.sourceRevision = 0;
    this.videoState = 'idle';
    this.videoSessionId = null;
    this.requests = [];
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        if (this.mode.writeFailure) {
          callback(new Error('fake write failure'));
          return;
        }
        for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
          const command = JSON.parse(line);
          this.requests.push(command);
          this.handleCommand(command);
        }
        callback();
      },
      final: (callback) => {
        if (!this.mode.shutdownHang) this.exit(0);
        callback();
      },
    });
  }

  handleCommand(command) {
    this.commands.push(command.command);
    if (command.command === 'hello') {
      if (this.mode.helloTimeout) return;
      const response = { event: 'hello', protocolVersion: 1, requestId: command.requestId, helperVersion: 'test' };
      if (this.mode.wrongVersion) response.protocolVersion = 2;
      if (this.mode.wrongRequestId) response.requestId = 'unexpected';
      this.writeResponse(response);
      return;
    }
    if (command.command === 'capabilities') {
      this.capabilitiesCount += 1;
      if (this.mode.capabilitiesTimeout
          || (this.mode.capabilitiesHangAfterFirst && this.capabilitiesCount > 1)) return;
      if (this.mode.invalidJson) { this.stdout.write('not-json\n'); return; }
      if (this.mode.invalidUtf8) { this.stdout.write(Buffer.from([0xc3, 0x28, 0x0a])); return; }
      if (this.mode.outputTooLong) { this.stdout.write(`${'x'.repeat(64 * 1024 + 1)}\n`); return; }
      if (this.mode.capabilitiesExit) {
        setImmediate(() => this.exit(17));
        return;
      }
      const response = {
        event: 'capabilities', protocolVersion: 1, requestId: command.requestId,
        state: this.videoState, windowsOnly: true, videoSourceDiscovery, ...this.mode.capabilityOverrides,
      };
      if (this.mode.wrongCapabilitiesRequestId) response.requestId = 'unexpected';
      this.writeResponse(response);
      return;
    }
    if (command.command === 'listVideoSources') {
      if (this.mode.holdVideoSources) return;
      if (this.mode.listVideoSourcesFailure) {
        this.writeResponse({ event: 'error', protocolVersion: 1, requestId: command.requestId,
          code: 'sourceDiscoveryFailed', message: 'source discovery failed', recoverable: true, state: 'idle' });
        return;
      }
      this.sourceRevision += 1;
      this.writeResponse({
        event: 'videoSources', protocolVersion: 1, requestId: command.requestId,
        revision: this.sourceRevision,
        sources: [{ sourceId: `monitor:${this.sourceRevision}:0`, kind: 'monitor', title: 'DISPLAY1',
          width: 1920, height: 1080, primary: true, monitorOrigin: { x: 0, y: 0 } },
        ...(this.mode.windowSources ? [{ sourceId: `window:${this.sourceRevision}:0`, kind: 'window',
          title: 'Test window', width: 640, height: 480, primary: false, windowId: '123456' }] : [])],
      });
      return;
    }
    if (command.command === 'reserveVideo' || command.command === 'inspectVideoSource') {
      if (this.mode.reserveVideoTimeout) return;
      if (command.command === 'reserveVideo') {
        this.videoState = 'running';
        this.videoSessionId = command.sessionId;
      }
      this.writeResponse({ event: command.command === 'reserveVideo' ? 'videoReserved' : 'videoSourceInspected', protocolVersion: 1, requestId: command.requestId,
        sessionId: command.sessionId, sourceId: command.sourceId,
        target: this.mode.invalidVideoTarget ?? (command.sourceId.startsWith('monitor:')
          ? { kind: 'monitor', monitorName: '\\\\.\\DISPLAY1' }
          : { kind: 'window', windowId: '123456', lifetimeName: 'Local\\LycanSync.WindowLifetime.1.2.3.123456',
            processCreationTime: '987654', processId: 123, requiresWindowCapture: false, executable: 'C:\\Games\\game.exe' }) });
      return;
    }
    if (['setRemoteControl', 'remoteInput', 'clearRemoteControl'].includes(command.command)) {
      if (command.command === 'setRemoteControl' && this.mode.deferRemoteControl) return;
      this.writeResponse({ event: 'acknowledged', protocolVersion: 1, requestId: command.requestId,
        command: command.command, state: 'running', changed: true });
      return;
    }
    if (command.command === 'stopVideo') {
      if (this.mode.videoStopTimeout) return;
      this.videoState = 'idle';
      this.videoSessionId = null;
      this.writeResponse({ event: 'acknowledged', protocolVersion: 1, requestId: command.requestId,
        command: command.command, state: 'idle', changed: true });
      return;
    }
    if (command.command === 'diagnostics') {
      this.writeResponse({
        event: 'diagnostics', protocolVersion: 1, requestId: command.requestId,
        helperVersion: '0.1.0', state: this.videoState, sessionId: this.videoSessionId,
        ...this.mode.diagnosticsOverrides,
      });
      return;
    }
    if (command.command === 'shutdown' && !this.mode.shutdownHang) {
      this.writeResponse({
        event: 'acknowledged', protocolVersion: 1, requestId: command.requestId,
        command: 'shutdown', state: 'idle', changed: false,
      });
    }
  }

  writeResponse(message) {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  kill() {
    this.killCount += 1;
    if (this.mode.killNoClose) return true;
    setImmediate(() => this.exit(1));
    return true;
  }

  exit(code) {
    if (this.closed) return;
    this.closed = true;
    this.emit('exit', code, null);
    this.stdout.end();
    this.emit('close', code, null);
  }
}

function createManager(mode = {}, options = {}) {
  const children = [];
  const spawnOptions = [];
  const manager = new MediaHelperManager({
    executablePath: 'fake-media-helper.exe',
    platform: 'win32',
    spawnProcess: (_executable, _args, options) => {
      spawnOptions.push(options);
      const child = new FakeHelper(mode);
      children.push(child);
      return child;
    },
    createRequestId: (() => { let next = 0; return () => `request-${++next}`; })(),
    handshakeTimeoutMs: 40,
    requestTimeoutMs: 80,
    shutdownTimeoutMs: 40,
    killTimeoutMs: 40,
    idleTimeoutMs: 1000,
    retryDelayMs: 20,
    ...options,
  });
  return { manager, children, spawnOptions };
}

test('来源预检查只返回身份，不预留视频，不改变当前采集和远控授权', async () => {
  const { manager, children } = createManager({ windowSources: true });
  try {
    await assert.rejects(manager.inspectVideoSource('window:1:0'), /videoSourceExpired/);
    assert.equal(children.length, 0);
    const snapshot = await manager.listVideoSources();
    const sourceId = snapshot.sources.find(source => source.kind === 'window').sourceId;
    const target = await manager.inspectVideoSource(sourceId);
    assert.equal(target.kind, 'window');
    assert.equal(target.executable, 'C:\\Games\\game.exe');
    assert.equal(manager.videoCapture, undefined);
    assert.equal(children[0].videoState, 'idle');
    const monitorId = snapshot.sources.find(source => source.kind === 'monitor').sourceId;
    await manager.reserveVideo('current-monitor', monitorId);
    await manager.setRemoteControl('current-monitor', 'control', 'friend');
    const current = manager.videoCapture;
    await manager.inspectVideoSource(sourceId);
    assert.equal(manager.videoCapture, current);
    assert.equal(children[0].videoSessionId, 'current-monitor');
    await manager.sendRemoteInput('current-monitor', 'control', 'friend', 1, { kind: 'keyDown', key: 'letterA' });
    assert.equal(children[0].commands.filter(command => command === 'reserveVideo').length, 1);
    assert.equal(children[0].commands.includes('startVideo'), false);
  } finally { await manager.shutdown(); }
});

test('来源预检查拒绝无效身份，不终止仍在工作的共享会话', async () => {
  const { manager, children } = createManager({ windowSources: true });
  try {
    const snapshot = await manager.listVideoSources();
    await manager.reserveVideo('current-monitor', snapshot.sources.find(source => source.kind === 'monitor').sourceId);
    children[0].mode.invalidVideoTarget = { kind: 'window', windowId: '123', executable: 'private-path' };
    await assert.rejects(manager.inspectVideoSource(snapshot.sources.find(source => source.kind === 'window').sourceId), /InvalidVideoTarget/);
    assert.equal(manager.videoCapture.sessionId, 'current-monitor');
    assert.equal(children[0].closed, false);
  } finally { await manager.shutdown(); }
});

test('预检查迟到时快照已失效，不把旧 helper 的窗口身份交给调用方', async () => {
  for (const changed of ['source', 'helper']) {
    const { manager, children } = createManager({ windowSources: true, reserveVideoTimeout: true });
    try {
      const snapshot = await manager.listVideoSources();
      const sourceId = snapshot.sources.find(source => source.kind === 'window').sourceId;
      const inspection = assert.rejects(manager.inspectVideoSource(sourceId), /videoSourceExpired/);
      const request = children[0].requests.at(-1);
      if (changed === 'source') manager.videoSourceSnapshot.ids.delete(sourceId);
      else manager.videoSourceSnapshot = { ...manager.videoSourceSnapshot, state: {} };
      children[0].writeResponse({ event: 'videoSourceInspected', protocolVersion: 1, requestId: request.requestId,
        sourceId, target: { kind: 'window' } });
      await inspection;
      assert.equal(manager.videoCapture, undefined);
      assert.equal(children[0].closed, false);
    } finally { await manager.shutdown(); }
  }
});

test('缩略图检查超时保留正在共享的来源，迟到回包释放一个检查名额', async () => {
  const failures = [];
  const { manager, children } = createManager({ windowSources: true }, {
    requestTimeoutMs: 40, onHelperFailure: (_state, reason) => failures.push(reason),
  });
  try {
    const snapshot = await manager.listVideoSources();
    const window = snapshot.sources.find(source => source.kind === 'window');
    await manager.reserveVideo('active-share', snapshot.sources[0].sourceId);
    const child = children[0];
    child.mode.reserveVideoTimeout = true;
    const inspectThumbnail = () => manager.inspectVideoSource(window.sourceId, { thumbnail: true });
    await assert.rejects(inspectThumbnail(), /mediaHelperTimeout:inspectVideoSource/);
    assert.equal(manager.videoCapture?.sessionId, 'active-share');
    assert.equal(manager.videoSourceSnapshot.state, manager.videoCapture.state);
    assert.equal(child.killCount, 0);
    await assert.rejects(inspectThumbnail(), /mediaHelperTimeout:inspectVideoSource/);
    await assert.rejects(inspectThumbnail(), /mediaHelperThumbnailInspectionBusy/);
    const sent = child.requests.filter(request => request.command === 'inspectVideoSource');
    assert.equal(sent.length, 2);

    child.writeResponse({ event: 'videoSourceInspected', protocolVersion: 1, requestId: sent[0].requestId,
      sourceId: window.sourceId });
    child.mode.reserveVideoTimeout = false;
    assert.equal((await inspectThumbnail()).kind, 'window');
    assert.equal(manager.videoCapture?.sessionId, 'active-share');
    assert.deepEqual(failures, []);
  } finally { await manager.shutdown(); }
});

test('切换来源的查询超时不撤销现有共享，不积压重试，迟到结果不能替用户确认', async t => {
  for (const [command, mode] of [['capabilities', 'capabilitiesTimeout'], ['listVideoSources', 'holdVideoSources'],
    ['inspectVideoSource', 'reserveVideoTimeout']]) {
    await t.test(command, async () => {
      const failures = [];
      const { manager, children } = createManager({ windowSources: true }, {
        requestTimeoutMs: 40, onHelperFailure: (_state, reason) => failures.push(reason),
      });
      try {
        const { sources } = await manager.listVideoSources();
        const child = children[0];
        await manager.reserveVideo('active-share', sources[0].sourceId);
        const query = () => command === 'capabilities' ? manager.getCapabilities()
          : command === 'listVideoSources' ? manager.listVideoSources() : manager.inspectVideoSource(sources[1].sourceId);
        child.mode[mode] = true;
        await assert.rejects(query(), /mediaHelperTimeout/);
        assert.equal(manager.videoCapture?.sessionId, 'active-share');
        assert.deepEqual(failures, []);
        const late = child.requests.at(-1);
        await assert.rejects(query(), /mediaHelperTimeout/);
        assert.equal(child.requests.at(-1), late);
        child.mode[mode] = false;
        child.handleCommand(late);
        assert.equal(child.killCount, 0);
        if (command === 'listVideoSources') assert.equal(manager.videoSourceSnapshot, undefined);
        await query();
        assert.equal(manager.videoCapture?.sessionId, 'active-share');
        assert.equal(manager.state.pending.size, 0);
        assert.deepEqual(await manager.stopVideo('active-share'), { changed: true });
      } finally { await manager.shutdown(); }
    });
  }
});

test('未返回的缩略图检查不阻止空闲回收', async () => {
  const { manager, children } = createManager({ windowSources: true }, { requestTimeoutMs: 50, idleTimeoutMs: 25 });
  try {
    const snapshot = await manager.listVideoSources();
    const window = snapshot.sources.find(source => source.kind === 'window');
    children[0].mode.reserveVideoTimeout = true;
    await assert.rejects(manager.inspectVideoSource(window.sourceId, { thumbnail: true }), /mediaHelperTimeout:inspectVideoSource/);
    await waitUntil(() => children[0].closed);
    assert.equal(children[0].commands.at(-1), 'shutdown');
    assert.equal(children[0].killCount, 0);
  } finally { await manager.shutdown(); }
});

test('已预留窗口最小化离开列表后仍可只读检查，其他未授权来源不能借用', async () => {
  const { manager } = createManager({ windowSources: true });
  try {
    const snapshot = await manager.listVideoSources();
    const sourceId = snapshot.sources.find(source => source.kind === 'window').sourceId;
    await manager.reserveVideo('current-window', sourceId);
    manager.videoSourceSnapshot.ids.delete(sourceId);
    assert.equal((await manager.inspectVideoSource(sourceId)).kind, 'window');
    await assert.rejects(manager.inspectVideoSource('window:9:0'), /videoSourceExpired/);
    assert.equal(manager.videoCapture.sessionId, 'current-window');
    await manager.stopVideo('current-window');
    await assert.rejects(manager.inspectVideoSource(sourceId), /videoSourceExpired/);
  } finally { await manager.shutdown(); }
});

test('OBS 窗口预留复用视频会话并阻止空闲退出，不启动 Rust 画面采集', async () => {
  const { manager, children } = createManager({ windowSources: true }, { idleTimeoutMs: 20 });
  try {
    const snapshot = await manager.listVideoSources();
    const sourceId = snapshot.sources.find((source) => source.kind === 'window').sourceId;
    const target = await manager.reserveVideo('obs-window-session', sourceId);
    assert.equal(target.kind, 'window');
    assert.equal(target.windowId, '123456');
    assert.equal(target.executable, 'C:\\Games\\game.exe');
    assert.equal(manager.videoCapture.starting, false);
    assert.deepEqual(await manager.getDiagnostics(), { helperVersion: '0.1.0', state: 'running', sessionId: 'obs-window-session' });
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(children[0].closed, false);
    assert.ok(!children[0].commands.includes('startVideo'));
    await assert.rejects(manager.reserveVideo('other', sourceId), /AlreadyRunning/);
    await assert.rejects(manager.stopVideo('old-session'), /Mismatch/);
    assert.equal((await manager.stopVideo('obs-window-session')).changed, true);
    assert.equal((await manager.stopVideo('obs-window-session')).changed, false);
    assert.equal(manager.videoCapture, undefined);
    assert.deepEqual(await manager.getDiagnostics(), { helperVersion: '0.1.0', state: 'idle', sessionId: null });
  } finally { await manager.shutdown(); }
});

test('OBS 整屏预留不启动视频 worker，远控绑定该会话，窗口预留不能获得整屏授权', async () => {
  const { manager, children } = createManager({ windowSources: true });
  try {
    const snapshot = await manager.listVideoSources();
    const monitorId = snapshot.sources.find((entry) => entry.kind === 'monitor').sourceId;
    assert.deepEqual(await manager.reserveVideo('obs-monitor', monitorId), { kind: 'monitor', monitorName: '\\\\.\\DISPLAY1' });
    await manager.setRemoteControl('obs-monitor', 'control', 'friend');
    await manager.sendRemoteInput('obs-monitor', 'control', 'friend', 1, { kind: 'keyDown', key: 'letterA' });
    await assert.rejects(manager.sendRemoteInput('old', 'control', 'friend', 2, { kind: 'keyUp', key: 'letterA' }), /InvalidSession/);
    assert.equal(children[0].commands.includes('startVideo'), false);
    await manager.clearRemoteControl('obs-monitor', 'control');
    await manager.stopVideo('obs-monitor');
    const windowId = snapshot.sources.find((entry) => entry.kind === 'window').sourceId;
    await manager.reserveVideo('obs-window', windowId);
    await assert.rejects(manager.setRemoteControl('obs-window', 'control', 'friend'), /SourceUnavailable/);
    await manager.stopVideo('obs-window');
  } finally { await manager.shutdown(); }
});

test('整屏预留拒绝错类型及非法设备名，不接受旧的无类型响应', async () => {
  for (const target of [{ kind: 'window' }, { monitorName: '\\\\.\\DISPLAY1' },
    { kind: 'monitor', monitorName: 'DISPLAY25' }, { kind: 'monitor', monitorName: '' }]) {
    const { manager } = createManager({ invalidVideoTarget: target });
    try {
      const snapshot = await manager.listVideoSources();
      await assert.rejects(manager.reserveVideo('obs-monitor', snapshot.sources[0].sourceId), /InvalidVideoTarget/);
      assert.equal(manager.videoCapture, undefined);
    } finally { await manager.shutdown(); }
  }
});

test('停止 Promise 未完成已禁止输入和新授权，迟到授权响应不能恢复权限', async () => {
  const { manager, children } = createManager();
  try {
    const snapshot = await manager.listVideoSources();
    await manager.reserveVideo('obs-monitor', snapshot.sources[0].sourceId);
    await manager.setRemoteControl('obs-monitor', 'control', 'friend');
    children[0].mode.videoStopTimeout = true;
    const stopping = manager.stopVideo('obs-monitor');
    await assert.rejects(manager.sendRemoteInput('obs-monitor', 'control', 'friend', 1, { kind: 'keyDown', key: 'letterA' }), /InvalidSession/);
    await assert.rejects(manager.setRemoteControl('obs-monitor', 'other', 'friend'), /SourceUnavailable/);
    const stopRequest = children[0].requests.at(-1);
    children[0].writeResponse({ event: 'acknowledged', protocolVersion: 1, requestId: stopRequest.requestId,
      command: 'stopVideo', state: 'idle', changed: true });
    await stopping;
    children[0].mode.videoStopTimeout = false;
    await manager.reserveVideo('next-monitor', snapshot.sources[0].sourceId);
    children[0].mode.deferRemoteControl = true;
    const granting = assert.rejects(manager.setRemoteControl('next-monitor', 'next-control', 'friend'), /InvalidRemoteControlStart/);
    const grantRequest = children[0].requests.at(-1);
    await manager.stopVideo('next-monitor');
    children[0].writeResponse({ event: 'acknowledged', protocolVersion: 1, requestId: grantRequest.requestId,
      command: 'setRemoteControl', state: 'running', changed: true });
    await granting;
    assert.equal(manager.videoCapture, undefined);
  } finally { await manager.shutdown(); }
});

test('窗口预留只接受当前快照，坏身份响应明确失败并关闭失去同步的 helper', async () => {
  const { manager, children } = createManager({ windowSources: true,
    invalidVideoTarget: { windowId: '123', lifetimeName: 'untrusted', processCreationTime: '4', processId: 123, requiresWindowCapture: false } });
  try {
    await assert.rejects(manager.reserveVideo('obs-session', 'window:1:0'), /videoSourceExpired/);
    assert.equal(children.length, 0);
    await manager.listVideoSources();
    await assert.rejects(manager.reserveVideo('obs-session', 'window:9:0'), /videoSourceExpired/);
    assert.equal(children[0].commands.filter((command) => command === 'reserveVideo').length, 0);
    await assert.rejects(manager.reserveVideo('obs-session', 'window:1:0'), /InvalidVideoTarget/);
    assert.equal(manager.videoCapture, undefined);
    await waitUntil(() => children[0].closed);
    assert.equal(children[0].closed, true);
  } finally { await manager.shutdown(); }
});

test('窗口程序路径仅接受完整本机 exe 身份，缺失或非法响应不继续分类', async () => {
  for (const executable of [undefined, 'relative.exe', 'C:\\Apps\\not-an-exe.txt', 'C:\\Apps\\bad\n.exe']) {
    const { manager, children } = createManager({ windowSources: true,
      invalidVideoTarget: { kind: 'window', windowId: '123', lifetimeName: 'Local\\LycanSync.WindowLifetime.1.2.3.123',
        processCreationTime: '456', processId: 123, requiresWindowCapture: false, executable } });
    try {
      await manager.listVideoSources();
      await assert.rejects(manager.reserveVideo('obs-session', 'window:1:0'), /InvalidVideoTarget/);
      assert.equal(manager.videoCapture, undefined);
      await waitUntil(() => children[0].closed);
    } finally { await manager.shutdown(); }
  }
});

test('窗口身份预留中停止遇到请求超时，明确失败并回收 helper，不启动采集', async () => {
  const { manager, children } = createManager({ windowSources: true, reserveVideoTimeout: true });
  try {
    await manager.listVideoSources();
    const reservation = assert.rejects(manager.reserveVideo('obs-session', 'window:1:0'), /Timeout/);
    const stopped = assert.rejects(manager.stopVideo('obs-session'), /Timeout/);
    await Promise.all([reservation, stopped]);
    await waitUntil(() => children[0].closed);
    assert.equal(manager.videoCapture, undefined);
    assert.ok(!children[0].commands.some((command) => command === 'startVideo'));
  } finally { await manager.shutdown(); }
});

async function waitUntil(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('test timed out waiting for fake helper state');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('helper stderr 保留原生错误并且不干扰协议响应', async () => {
  const diagnostics = [];
  const { manager, children } = createManager({}, { onDiagnostic: (message) => diagnostics.push(message) });
  try {
    await manager.getCapabilities();
    children[0].stderr.write('stage=initialize hresult=0x80070057\n');
    children[0].stderr.write('x'.repeat(9000));
    assert.equal(diagnostics[0], 'stage=initialize hresult=0x80070057\n');
    assert.ok(diagnostics.every((message) => message.length <= 4096));
    assert.deepEqual((await manager.getCapabilities()).videoSourceDiscovery, videoSourceDiscovery);
  } finally {
    await manager.shutdown();
  }
});

test('helper starts lazily and concurrent capability requests share one process and handshake', async () => {
  const { manager, children, spawnOptions } = createManager();
  assert.equal(children.length, 0);

  const results = await Promise.all(Array.from({ length: 6 }, () => manager.getCapabilities()));
  assert.equal(children.length, 1);
  assert.deepEqual(spawnOptions[0].stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(children[0].commands.filter((command) => command === 'hello').length, 1);
  assert.equal(children[0].commands.filter((command) => command === 'capabilities').length, 1);
  assert.deepEqual(results[0], { state: 'idle', windowsOnly: true, videoSourceDiscovery });
  await manager.shutdown();
});

test('来源记忆使用 helper 生命周期标识，重启实例不能复用旧标识', async () => {
  const first = createManager();
  const second = createManager();
  try {
    const snapshot = await first.manager.listVideoSources();
    assert.equal((await first.manager.listVideoSources()).discoveryId, snapshot.discoveryId);
    assert.match(snapshot.discoveryId, /^[0-9a-f-]{36}$/);
    assert.notEqual((await second.manager.listVideoSources()).discoveryId, snapshot.discoveryId);
  } finally {
    await Promise.all([first.manager.shutdown(), second.manager.shutdown()]);
  }
});

test('handshake timeout, wrong protocol version, and wrong request id reject and clean the child', async (t) => {
  for (const mode of [{ helloTimeout: true }, { wrongVersion: true }, { wrongRequestId: true }]) {
    await t.test(JSON.stringify(mode), async () => {
      const { manager, children } = createManager(mode);
      await assert.rejects(manager.getCapabilities());
      await waitUntil(() => children[0]?.closed);
      assert.equal(children[0].killCount, 1);
      await manager.shutdown();
    });
  }
});

test('unexpected helper exit rejects pending capability request and allows only a later controlled retry', async () => {
  const { manager, children } = createManager({ capabilitiesExit: true });
  await assert.rejects(manager.getCapabilities(), /mediaHelperExited:17/);
  assert.equal(children.length, 1);
  await assert.rejects(manager.getCapabilities(), /mediaHelperRetryDelayed/);
  await waitUntil(() => children[0].closed);
  await manager.shutdown();
});

test('malformed output, oversized lines, request timeouts, and write failures reject requests and kill the child', async (t) => {
  for (const mode of [
    { invalidJson: true },
    { invalidUtf8: true },
    { outputTooLong: true },
    { capabilitiesTimeout: true },
    { writeFailure: true },
    { wrongCapabilitiesRequestId: true },
    { capabilityOverrides: { windowsOnly: false } },
    { capabilityOverrides: { state: 'unknown' } },
    { capabilityOverrides: { videoSourceDiscovery: { available: 'true', reason: 'available' } } },
  ]) {
    await t.test(JSON.stringify(mode), async () => {
      const { manager, children } = createManager(mode);
      await assert.rejects(manager.getCapabilities());
      await waitUntil(() => children[0]?.closed);
      assert.equal(children[0].killCount, 1);
      await manager.shutdown();
    });
  }
});

test('idle helper receives shutdown and closes normally', async () => {
  const { manager, children } = createManager({}, { idleTimeoutMs: 20 });
  await manager.getCapabilities();
  await waitUntil(() => children[0]?.closed);
  assert.equal(children[0].commands.at(-1), 'shutdown');
  assert.equal(children[0].killCount, 0);
  await manager.shutdown();
});

test('pending source refresh allows confirmation and replaces the snapshot only after completion', async () => {
  const { manager, children } = createManager({}, { requestTimeoutMs: 1000 });
  try {
    const sources = await manager.listVideoSources();
    const child = children[0];
    child.mode.holdVideoSources = true;
    const refresh = manager.listVideoSources();
    await waitUntil(() => child.requests.filter(({ command }) => command === 'listVideoSources').length === 2);

    await manager.reserveVideo('video-session', sources.sources[0].sourceId);
    assert.equal(child.commands.includes('reserveVideo'), true);
    await manager.stopVideo('video-session');

    const request = child.requests.filter(({ command }) => command === 'listVideoSources')[1];
    child.writeResponse({ event: 'videoSources', protocolVersion: 1, requestId: request.requestId,
      revision: 2, sources: [] });
    assert.deepEqual((await refresh).sources, []);
    await assert.rejects(manager.reserveVideo('late-session', sources.sources[0].sourceId), /videoSourceExpired/);
    assert.equal(child.requests.filter(({ command }) => command === 'reserveVideo').length, 1);
  } finally {
    await manager.shutdown();
  }
});

test('failed source refresh invalidates the previous snapshot', async () => {
  const { manager, children } = createManager();
  const sources = await manager.listVideoSources();
  children[0].mode.listVideoSourcesFailure = true;
  await assert.rejects(manager.listVideoSources(), /mediaHelper:sourceDiscoveryFailed/);
  await assert.rejects(manager.reserveVideo('video-session', sources.sources[0].sourceId), /videoSourceExpired/);
  assert.equal(children[0].commands.includes('reserveVideo'), false);
  await manager.shutdown();
});

test('menu preload and picker share one pending enumeration, then allow a fresh snapshot', async () => {
  const { manager, children } = createManager({ holdVideoSources: true });
  try {
    const first = manager.listVideoSources();
    const second = manager.listVideoSources();
    assert.equal(first, second);
    await waitUntil(() => children[0]?.requests.some(request => request.command === 'listVideoSources'));
    const child = children[0];
    const request = child.requests.find(request => request.command === 'listVideoSources');
    child.writeResponse({ event: 'videoSources', protocolVersion: 1, requestId: request.requestId, revision: 1, sources: [] });
    assert.equal(await first, await second);
    child.mode.holdVideoSources = false;
    await manager.listVideoSources();
    assert.equal(child.commands.filter(command => command === 'listVideoSources').length, 2);
  } finally { await manager.shutdown(); }
});

test('source ids expire when the lazy helper is reclaimed and do not start a replacement', async () => {
  const { manager, children } = createManager({}, { idleTimeoutMs: 15 });
  const sources = await manager.listVideoSources();
  await waitUntil(() => children[0]?.closed);

  await assert.rejects(manager.reserveVideo('video-session', sources.sources[0].sourceId), /videoSourceExpired/);
  assert.equal(children.length, 1);
  assert.equal(children[0].commands.includes('reserveVideo'), false);
  await manager.shutdown();
});

test('旧开发版 helper 的采集占位字段不会进入能力与诊断结果', async () => {
  const unavailable = { available: false, reason: 'notImplemented' };
  const { manager } = createManager({
    capabilityOverrides: { systemAudioCapture: unavailable, processAudioCapture: unavailable },
    diagnosticsOverrides: { captureBackend: null, framesReceived: null, screenShareAudio: { state: 'idle' } },
  });
  try {
    assert.deepEqual(await manager.getCapabilities(), { state: 'idle', windowsOnly: true, videoSourceDiscovery });
    assert.deepEqual(await manager.getDiagnostics(), { helperVersion: '0.1.0', state: 'idle', sessionId: null });
  } finally { await manager.shutdown(); }
});

test('诊断只接受合法的 helper 版本和会话字段', async (t) => {
  for (const diagnosticsOverrides of [{ helperVersion: undefined }, { helperVersion: 'https://private/token' },
    { state: 'unknown' }, { sessionId: 123 }, { sessionId: 'x'.repeat(129) }]) {
    await t.test(JSON.stringify(diagnosticsOverrides), async () => {
      const { manager } = createManager({ diagnosticsOverrides });
      try { await assert.rejects(manager.getDiagnostics(), /mediaHelperInvalidDiagnostics/); }
      finally { await manager.shutdown(); }
    });
  }
});

test('application shutdown during idle close rejects a waiting request without respawning', async () => {
  const { manager, children } = createManager({ shutdownHang: true }, { idleTimeoutMs: 20 });
  await manager.getCapabilities();
  await waitUntil(() => children[0].commands.includes('shutdown'));

  const waitingRequest = manager.getCapabilities();
  const shutdown = manager.shutdown();
  await assert.rejects(waitingRequest, /mediaHelperShuttingDown/);
  await shutdown;

  assert.equal(children.length, 1);
  assert.equal(children[0].closed, true);
  assert.equal(children[0].commands.filter((command) => command === 'hello').length, 1);
});

test('application shutdown sends shutdown and waits for normal helper exit', async () => {
  const { manager, children } = createManager();
  await manager.getCapabilities();
  await manager.shutdown();
  assert.equal(children[0].commands.at(-1), 'shutdown');
  assert.equal(children[0].closed, true);
  assert.equal(children[0].killCount, 0);
});

test('shutdown timeout terminates and reaps an unresponsive helper within a bound', async () => {
  const { manager, children } = createManager({ shutdownHang: true });
  await manager.getCapabilities();
  const startedAt = Date.now();
  await manager.shutdown();
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(children[0].killCount, 1);
  assert.equal(children[0].closed, true);
});

test('idle kill without close blocks a replacement helper and remains diagnosable', async () => {
  const { manager, children } = createManager({ shutdownHang: true, killNoClose: true }, { idleTimeoutMs: 20 });
  await manager.getCapabilities();
  await waitUntil(() => children[0].killCount === 1);
  await waitUntil(() => manager.lastError);

  await assert.rejects(manager.getCapabilities(), /mediaHelperTerminationUnconfirmed/);
  assert.equal(children.length, 1);
  assert.equal(children[0].closed, false);
  assert.equal(manager.children.size, 1);
  await assert.rejects(manager.shutdown(), /mediaHelperTerminationUnconfirmed/);
});

test('kill without close is reported, pending requests settle, and no second helper starts', async () => {
  const { manager, children } = createManager({
    shutdownHang: true,
    killNoClose: true,
    capabilitiesHangAfterFirst: true,
  });
  await manager.getCapabilities();
  const pendingRequest = manager.getCapabilities();
  const pendingRejection = assert.rejects(pendingRequest);
  const startedAt = Date.now();

  await assert.rejects(manager.shutdown(), /mediaHelperTerminationUnconfirmed/);
  await pendingRejection;
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(children[0].killCount, 1);
  assert.equal(children[0].closed, false);
  assert.equal(manager.children.size, 1);
  assert.equal([...manager.children][0].pending.size, 0);
  await assert.rejects(manager.getCapabilities(), /mediaHelperShuttingDown/);
  assert.equal(children.length, 1);
});

test('remote input is bound to one active monitor session and authenticated identity', async () => {
  const { manager, children } = createManager();
  const sources = await manager.listVideoSources();
  await manager.reserveVideo('video-control', sources.sources[0].sourceId);
  await manager.setRemoteControl('video-control', 'control-session', 'member-a');
  assert.deepEqual(await manager.sendRemoteInput('video-control', 'control-session', 'member-a', 1,
    { kind: 'move', x: 0, y: 65535 }), { changed: true, dropped: false });
  assert.deepEqual(await manager.sendRemoteInput('video-control', 'control-session', 'member-a', 3,
    { kind: 'move', x: 3, y: 4 }), { changed: true, dropped: false });
  assert.deepEqual(await manager.sendRemoteInput('video-control', 'control-session', 'member-a', 2,
    { kind: 'buttonUp', button: 'left', x: 333, y: 444 }), { changed: true, dropped: false });
  const buttonRelease = children[0].requests.find((request) => request.command === 'remoteInput' && request.sequence === 2);
  assert.deepEqual(buttonRelease.input, { kind: 'buttonUp', button: 'left', x: 333, y: 444 });
  await assert.rejects(manager.sendRemoteInput('video-control', 'control-session', 'member-b', 2,
    { kind: 'move', x: 1, y: 2 }), /remoteControlInvalidSession/);
  await assert.rejects(manager.sendRemoteInput('video-control', 'control-session', 'member-a', 1,
    { kind: 'move', x: 1, y: 2 }), /remoteControlInvalidSession/);
  await assert.rejects(manager.sendRemoteInput('video-control', 'control-session', 'member-a', 4,
    { kind: 'execute', command: 'bad' }), /remoteControlInvalidSession/);
  await assert.rejects(manager.sendRemoteInput('video-control', 'control-session', 'member-a', 4,
    { kind: 'move', x: 1, y: 2, hwnd: 1234 }), /remoteControlInvalidSession/);
  assert.deepEqual(manager.activeRemoteControl, { captureSessionId: 'video-control', controlSessionId: 'control-session' });
  const localStop = manager.clearRemoteControl('video-control', 'control-session');
  const pageStop = manager.clearRemoteControl('video-control', 'control-session');
  const lateInput = assert.rejects(manager.sendRemoteInput('video-control', 'control-session', 'member-a', 5,
    { kind: 'move', x: 1, y: 2 }), /remoteControlInvalidSession/);
  assert.deepEqual(await localStop, { changed: true });
  assert.deepEqual(await pageStop, { changed: true });
  await lateInput;
  assert.equal(manager.activeRemoteControl, null);
  assert.equal(children[0].requests.filter(request => request.command === 'clearRemoteControl').length, 1);
  await manager.stopVideo('video-control');
  await manager.shutdown();
});

test('mouse movement may be dropped under load, but discrete overload clears the helper grant', async () => {
  const { manager } = createManager();
  const sources = await manager.listVideoSources();
  await manager.reserveVideo('video-overload', sources.sources[0].sourceId);
  await manager.setRemoteControl('video-overload', 'control-overload', 'member-a');
  for (let sequence = 1; sequence <= 120; sequence += 1) {
    await manager.sendRemoteInput('video-overload', 'control-overload', 'member-a', sequence,
      { kind: 'move', x: sequence, y: 2 });
  }
  await assert.rejects(manager.sendRemoteInput('video-overload', 'control-overload', 'member-a', 121,
    { kind: 'keyUp', key: 'letterA' }), /remoteControlInputRateExceeded/);
  await assert.rejects(manager.sendRemoteInput('video-overload', 'control-overload', 'member-a', 122,
    { kind: 'move', x: 1, y: 2 }), /remoteControlInvalidSession/);
  await manager.stopVideo('video-overload');
  await manager.shutdown();
});
