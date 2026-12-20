const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { test } = require('node:test');
const { ObsAudioHostManager } = require('./obs-audio-host.cjs');
const { createDeliveryFixture } = require('./microphone-delivery-fixture.cjs');
const { createNativeMicrophone, validMicrophoneSettings } = require('./native-microphone.cjs');

const { validNativeAudioSessionId } = require('./native-audio-session.cjs');

const pipeId = '12345678-1234-1234-1234-123456789abc';
const settings = { inputGain: 1, noiseSuppression: true, autoGainControl: true, voiceEnhancement: true, echoCancellation: true };
const ready = { event: 'ready', obsVersion: '32.2.2', processing: 'aec3+rnnoise-obs32.2.2+sonora-0.2.0',
  sampleRate: 48000, channels: 1, bitsPerSample: 32, nominalChunkMs: 10 };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixture(context, mode = {}) {
  const children = [], failures = [], diagnostics = [], spawns = [];
  const manager = new ObsAudioHostManager({ platform: 'win32', executablePath: 'C:\\obs\\audio.exe',
    modulePath: 'C:\\obs\\win-wasapi.dll', dataPath: 'C:\\obs\\data', configPath: 'C:\\app\\data\\obs-audio',
    startTimeoutMs: 60, stopTimeoutMs: 20, killTimeoutMs: 20, requestTimeoutMs: 20,
    onFailure: (...args) => failures.push(args), onDiagnostic: entry => diagnostics.push(entry),
    spawnProcess: (...args) => {
      spawns.push(args);
      const child = new EventEmitter();
      child.pid = children.length + 100;
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.commands = []; child.kills = 0;
      child.send = value => child.stdout.write(JSON.stringify(value) + '\n');
      child.stdin = new Writable({ write(chunk, _encoding, done) {
        const command = chunk.toString().trim(); child.commands.push(command); done();
        if (command === 'stop' && !mode.stopHang) queueMicrotask(() => {
          child.send({ event: 'stopped' }); child.emit('close', 0);
        });
        if (command.startsWith('configure|') && !mode.configureHang) queueMicrotask(() => {
          child.send({ event: 'configured', requestId: Number(command.split('|')[1]) });
        });
        if (command.startsWith('reference|') && !mode.referenceHang) queueMicrotask(() => {
          child.send({ event: 'referenceConfigured', requestId: Number(command.split('|')[1]) });
        });
        if (command.startsWith('statistics|') && !mode.statisticsHang) queueMicrotask(() => {
          child.send({ event: 'statistics', requestId: Number(command.split('|')[1]), framesReceived: 960, droppedChunks: 2, sourceState: 1, sourceFrames: 960, pushToTalk: false, transmissionAllowed: true, processingMetrics: mode.processingMetrics, echoMetrics: mode.echoMetrics });
        });
      } });
      child.kill = () => { child.kills++; if (!mode.killHang) queueMicrotask(() => child.emit('close', 1)); return true; };
      children.push(child);
      return child;
    },
  });
  context.after(() => { for (const child of children) child.emit('close', 0); });
  const start = () => manager.start(pipeId, 'voice-session', settings);
  const started = async () => { const result = start(); children.at(-1).send(ready); return result; };
  return { manager, children, failures, diagnostics, spawns, start, started };
}

test('麦克风连续收到合并的多行和跨块的响应时保持采集', async context => {
  const { manager, children, failures, started } = fixture(context, { statisticsHang: true });
  await started();
  const metrics = manager.getDiagnostics('voice-session');
  const phase = JSON.stringify({ event: 'startupPhase', source: 'input', instance: 1,
    phase: 'firstPacket', atMs: 300, result: 0 }) + '\n';
  const reply = JSON.stringify({ event: 'statistics', requestId: 1, framesReceived: 960, droppedChunks: 0,
    sourceState: 1, sourceFrames: 960, pushToTalk: false, transmissionAllowed: true });
  const chunk = phase.repeat(100) + reply.slice(0, 30);
  assert.ok(Buffer.byteLength(chunk) > 8192);
  children[0].stdout.write(chunk);
  children[0].stdout.write(reply.slice(30) + '\n');
  assert.equal((await metrics).framesReceived, 960);
  assert.deepEqual(failures, []);
});

test('麦克风拒绝超长的完整协议行和未结束的单行', async context => {
  for (const ending of ['', '\n']) {
    const { children, start } = fixture(context);
    const rejected = assert.rejects(start(), /obsAudioProtocolInvalid/);
    // 这条 ready 消息除长度外完全合法。
    const line = JSON.stringify({ ...ready, padding: 'a'.repeat(8200) });
    children[0].stdout.write(line.slice(0, 4096));
    children[0].stdout.write(line.slice(4096) + ending);
    await rejected;
  }
});

test('输入与播放参考分别汇总首包，重试保留失败阶段和等待时间', async context => {
  const { manager, children, diagnostics, start } = fixture(context);
  const pending = start();
  const phase = (source, phase, atMs, result = 0) => children[0].send({ event: 'startupPhase', source,
    instance: source === 'input' ? 1 : 2, phase, atMs, result });
  phase('input', 'queued', 6);
  phase('reference', 'queued', 8);
  phase('input', 'openDevice', 10);
  phase('input', 'afterFailure', 22, 0x88890004);
  phase('reference', 'openDevice', 15);
  children[0].send({ event: 'startupPhase', source: 'reference', instance: 9, phase: 'firstPacket', atMs: 18, result: 0 });
  phase('reference', 'initializeClient', 20);
  phase('reference', 'startStream', 24);
  phase('reference', 'waitPacket', 26);
  phase('reference', 'firstPacket', 626);
  phase('input', 'openDevice', 3022);
  phase('input', 'initializeClient', 3030);
  phase('input', 'startStream', 3040);
  phase('input', 'waitPacket', 3042);
  phase('input', 'firstPacket', 3050);
  children[0].send(ready);
  await pending;
  assert.deepEqual(diagnostics.filter(entry => entry.stage === 'microphoneStartupTiming'), [
    { stage: 'microphoneStartupTiming', source: 'reference', attempts: 1, queuedMs: 7,
      openDeviceMs: 5, initializeClientMs: 4, startStreamMs: 2, waitPacketMs: 600, outcome: 'firstPacket' },
    { stage: 'microphoneStartupTiming', source: 'input', attempts: 2, queuedMs: 4, failedPhase: 'openDevice',
      hresult: '0x88890004', afterFailureMs: 3000, openDeviceMs: 20, initializeClientMs: 10,
      startStreamMs: 2, waitPacketMs: 8, outcome: 'firstPacket' },
  ]);
  await manager.stop('voice-session');
});

test('麦克风按需启动，首块确认、配置和正常停止只持有一个音频宿主', async context => {
  const { manager, children, diagnostics, spawns, start } = fixture(context);
  assert.equal(children.length, 0);
  const pending = start();
  assert.equal(start(), pending);
  let settled = false; void pending.then(() => { settled = true; });
  await delay(1); assert.equal(settled, false);
  children[0].send(ready);
  assert.equal((await pending).sampleRate, 48000);
  assert.deepEqual(spawns[0][1], ['C:\\obs\\win-wasapi.dll', 'C:\\obs\\data', 'C:\\app\\data\\obs-audio', pipeId, '1|1111', 'default', '0', 'none']);
  assert.equal(spawns[0][2].windowsHide, true);
  assert.deepEqual(await manager.configure('voice-session', { ...settings, inputGain: 0.6 }), { changed: true });
  assert.deepEqual(await manager.getDiagnostics('voice-session'), { framesReceived: 960, droppedChunks: 2, sourceState: 1, sourceFrames: 960, pushToTalk: false, transmissionAllowed: true, processingMetrics: null, echoMetrics: null });
  assert.equal(diagnostics[0].stage, 'microphoneReady');
  assert.deepEqual(await manager.stop('voice-session'), { changed: true });
  assert.deepEqual(await manager.stop('voice-session'), { changed: false });
  assert.equal(children[0].kills, 0);
  assert.equal(manager.state, undefined);
});

test('麦克风统计只传受校验的电平计数，缺失或非法指标不终止通话', async context => {
  const metrics = { samples: 960, limitedSamples: 120, fullScaleSamples: 0,
    inputRms: 0.2, outputRms: 0.3, inputPeak: 0.8, outputPeak: 0.95 };
  const mode = { processingMetrics: { ...metrics, secret: 'not-exported' } };
  const { manager, started, failures } = fixture(context, mode);
  await started();
  assert.deepEqual((await manager.getDiagnostics('voice-session')).processingMetrics, metrics);
  mode.processingMetrics.limitedSamples = 961;
  assert.equal((await manager.getDiagnostics('voice-session')).processingMetrics, null);
  assert.deepEqual(failures, []);
  await manager.stop('voice-session');
});

test('启动中取消不等待设备就绪，迟到首块不能恢复旧会话', async context => {
  const { manager, children, start } = fixture(context);
  const pending = start();
  const rejected = assert.rejects(pending, /microphoneCaptureSessionStopped/);
  const stopped = manager.stop('voice-session');
  children[0].send(ready);
  await rejected; await stopped;
  assert.equal(manager.state, undefined);
});

test('麦克风启动仅记录有效阶段耗时，不转发设备或任意正文', async context => {
  const { children, diagnostics, start } = fixture(context);
  const pending = start();
  children[0].send({ ...ready, coreReadyMs: 3, pluginLoadMs: 7, sourceSetupMs: -1, firstBlockWaitMs: 'missing', firstCaptureWaitMs: 16, captureToDeliveryMs: 51,
    deviceId: 'private-device', message: 'private-message' });
  await pending;
  assert.equal(diagnostics[0].coreReadyMs, 3);
  assert.equal(diagnostics[0].pluginLoadMs, 7);
  assert.equal('sourceSetupMs' in diagnostics[0], false);
  assert.equal('firstBlockWaitMs' in diagnostics[0], false);
  assert.equal(diagnostics[0].firstCaptureWaitMs, 16);
  assert.equal(diagnostics[0].captureToDeliveryMs, 51);
  assert.doesNotMatch(JSON.stringify(diagnostics), /private-device|private-message/);
});

test('指定端点只传给本次采集，不写入诊断；无效端点参数不启动宿主', async context => {
  const { manager, children, diagnostics, spawns } = fixture(context);
  const selected = '{0.0.1.00000000}.{test-microphone}';
  const pending = manager.start(pipeId, 'selected-session', settings, selected);
  children[0].send(ready);
  await pending;
  assert.equal(spawns[0][1].at(-3), selected);
  assert.ok(!JSON.stringify(diagnostics).includes(selected));
  await manager.stop('selected-session');
  await assert.rejects(manager.start(pipeId, 'invalid-session', settings, 'bad\nendpoint'), /invalidMicrophoneCaptureStart/);
  assert.equal(children.length, 1);
});

test('发送授权仅应用当前宿主，模式与批次变化不重启 OBS，取消保留按键模式', async context => {
  const f = fixture(context);
  await f.started();
  f.manager.setTransmission('old-session', true, true, 1);
  assert.equal(f.children[0].commands.length, 0);
  f.manager.setTransmission('voice-session', true, true, 1);
  f.manager.setTransmission('voice-session', true, true, 1);
  assert.deepEqual(f.children[0].commands, ['mode|1\ntransmit|1|350', 'transmit|1|350']);
  f.manager.cancelTransmission('voice-session');
  assert.equal(f.children[0].commands.at(-1), 'transmit|1|0');
  f.manager.setTransmission('voice-session', false, false, 2);
  assert.equal(f.children[0].commands.at(-1), 'mode|0\ntransmit|2|0');
  assert.equal(f.children.length, 1);
  await f.manager.stop('voice-session');
});

test('正常停止后可重启，旧子进程关闭不能清理新会话', async context => {
  const { manager, children, started } = fixture(context);
  await started(); await manager.stop('voice-session'); await started();
  children[0].emit('close', 1);
  assert.equal(manager.state.child, children[1]);
  await manager.dispose();
  await assert.rejects(manager.start(pipeId, 'new', settings), /obsAudioHostDisposed/);
});

test('停止未确认时拒绝下一次采集，不能叠加进程', { timeout: 2000 }, async context => {
  // 宿主停止计时器不保活进程；受控假进程也须像真实子进程一样保持事件循环。
  const keepAlive = setInterval(() => {}, 1000);
  context.after(() => clearInterval(keepAlive));
  const { manager, children, started } = fixture(context, { stopHang: true, killHang: true });
  await started();
  const stopped = assert.rejects(manager.stop('voice-session'), /microphoneCaptureStopFailed/);
  await stopped;
  assert.equal(children[0].kills, 1);
  await assert.rejects(manager.start(pipeId, 'new', settings), /microphoneCaptureAlreadyRunning/);
  assert.equal(children.length, 1);
});

test('启动超时与运行失败明确上报并回收', async context => {
  const first = fixture(context);
  const rejected = assert.rejects(first.start(), /microphoneCaptureStartTimedOut/);
  await delay(80); await rejected;
  assert.equal(first.manager.state, undefined);
  const second = fixture(context);
  await second.started();
  second.children[0].send({ event: 'failed', code: 'microphoneDeviceUnavailable' });
  await delay(1);
  assert.deepEqual(second.failures, [['voice-session', 'microphoneDeviceUnavailable']]);
  assert.equal(second.manager.state, undefined);
});

test('启动等待超时后仍接收正常停止确认，保留启动错误并允许手动重试', async context => {
  const f = fixture(context);
  const rejected = assert.rejects(f.start(), /microphoneCaptureStartTimedOut/);
  const state = f.manager.state;
  await delay(80); await rejected;
  assert.deepEqual(await state.stop, { changed: true });
  const exited = f.diagnostics.find(entry => entry.stage === 'microphoneHostExited');
  assert.equal(exited.stopMode, 'graceful');
  assert.equal(exited.stopSource, 'startTimeout');
  assert.equal(f.children.length, 1);
  assert.equal(f.children[0].kills, 0);
  await f.started();
  await f.manager.stop('voice-session');
});

test('授权等待中取消，强制退出确认后可以重开；迟到就绪不会恢复旧采集', async context => {
  const f = fixture(context, { stopHang: true });
  const pending = f.start();
  const rejected = assert.rejects(pending, /microphoneCaptureSessionStopped/);
  const stopping = f.manager.stop('voice-session');
  f.children[0].send(ready);
  await rejected;
  await delay(50);
  assert.deepEqual(await stopping, { changed: true });
  assert.equal(f.manager.state, undefined);
  assert.equal(f.children[0].kills, 1);
  assert.equal(f.diagnostics.some(entry => entry.stage === 'microphoneReady'), false);
  assert.equal(f.diagnostics.find(entry => entry.stage === 'microphoneHostExited').stopMode, 'forced');
  await f.started();
  f.children[0].emit('close', 1);
  assert.equal(f.manager.state.child, f.children[1]);
  const stopped = f.manager.stop('voice-session');
  f.children[1].send({ event: 'stopped' });
  f.children[1].emit('close', 0);
  await stopped;
});

test('等待授权超过启动期限，宿主无停止响应但确认强制退出后不锁死开麦', async context => {
  const f = fixture(context, { stopHang: true });
  const rejected = assert.rejects(f.start(), /microphoneCaptureStartTimedOut/);
  const state = f.manager.state;
  await delay(110); await rejected;
  assert.deepEqual(await state.stop, { changed: true });
  assert.equal(f.manager.state, undefined);
  assert.equal(f.children.length, 1);
  assert.equal(f.children[0].kills, 1);
  assert.equal(f.diagnostics.some(entry => entry.stage === 'microphoneStopFailed'), false);
  await f.started();
  const stopped = f.manager.stop('voice-session');
  f.children[1].send({ event: 'stopped' });
  f.children[1].emit('close', 0);
  await stopped;
});

test('意外退出只影响自己的音频会话', async context => {
  const { manager, children, failures, started } = fixture(context);
  await started(); children[0].emit('close', 17);
  assert.deepEqual(failures, [['voice-session', 'microphoneCaptureFailed']]);
  assert.equal(manager.state, undefined);
});

test('诊断超时和迟到统计不会结束语音，配置超时则撤销不确定设置', async context => {
  const { manager, children, failures, started } = fixture(context, { statisticsHang: true, configureHang: true });
  await started();
  const unavailable = assert.rejects(manager.getDiagnostics('voice-session'), /microphoneRequestTimedOut/);
  await delay(30); await unavailable;
  children[0].send({ event: 'statistics', requestId: 1, framesReceived: 480, droppedChunks: 0, sourceState: 1, sourceFrames: 480 });
  assert.equal(manager.state.ready, true); assert.equal(failures.length, 0);
  const rejected = assert.rejects(manager.configure('voice-session', settings), /microphoneRequestTimedOut/);
  await delay(30); await rejected;
  assert.equal(failures.length, 1);
});

test('已匹配的麦克风统计计数无效时拒绝本次读取，保留语音和后续采样', async context => {
  const mode = { statisticsHang: true };
  const { manager, children, failures, started } = fixture(context, mode);
  await started();
  const rejected = assert.rejects(manager.getDiagnostics('voice-session'), /microphoneStatisticsInvalid/);
  children[0].send({ event: 'statistics', requestId: 1, framesReceived: -1, droppedChunks: 0,
    sourceState: 1, sourceFrames: 480, pushToTalk: false, transmissionAllowed: true });
  await rejected;
  assert.deepEqual(failures, []);
  mode.statisticsHang = false;
  assert.equal((await manager.getDiagnostics('voice-session')).framesReceived, 960);
  assert.equal(children[0].kills, 0);
});

test('非法协议、伪造格式和错误响应类型不会当作成功', async context => {
  for (const value of [null, [], { ...ready, channels: 2 }, { event: 'failed', code: 'private/path' }]) {
    const { children, start } = fixture(context);
    const rejected = assert.rejects(start(), /obsAudioProtocolInvalid/);
    children[0].send(value); await rejected;
  }
  const { manager, children, started } = fixture(context, { configureHang: true });
  await started();
  const rejected = assert.rejects(manager.configure('voice-session', settings), /obsAudioProtocolInvalid/);
  children[0].send({ event: 'statistics', requestId: 1, framesReceived: 1, droppedChunks: 0, sourceState: 1, sourceFrames: 1 });
  await rejected;
});

test('不合法配置及错误会话不能启动或更改设备', async context => {
  const { manager, children, started } = fixture(context);
  await assert.rejects(manager.start('not-uuid', 'voice-session', settings), /invalidMicrophoneCaptureStart/);
  await assert.rejects(manager.start(pipeId, 'voice-session', { ...settings, inputGain: NaN }), /invalidMicrophoneCaptureStart/);
  assert.equal(children.length, 0);
  await started();
  await assert.rejects(manager.configure('other', settings), /microphoneCaptureSessionMismatch/);
  await assert.rejects(manager.stop('other'), /microphoneCaptureSessionMismatch/);
  await manager.stop('voice-session');
});

function microphoneBridge({ readyPort = true, stallContext = () => ({}), host, writeDiagnostic = async () => {}, window, platform = 'win32', isClosing = () => false } = {}) {
  const servers = [], requests = [], messages = [], ports = [], deliveries = [];
  function createChannel() {
    const port = new EventEmitter();
    port.postMessage = packet => messages.push(['chunk', packet]);
    port.start = () => {};
    port.close = () => { port.closed = true; port.emit('close'); };
    ports.push(port);
    return { port1: port, port2: port };
  }
  function acknowledge(sessionId, sequence, rejectedChunks, droppedChunks = 0, recoveredSamples = 0, underrun = {}) {
    ports.at(-1).emit('message', { data: { type: 'accepted', sessionId, sequence, rejectedChunks, droppedChunks, recoveredSamples, ...underrun } });
  }
  window ??= { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (...args) => messages.push(args),
    postMessage: (channel, sessionId, [port]) => {
      assert.equal(channel, 'media:native-microphone-port');
      if (readyPort) port.emit('message', { data: { type: 'ready', sessionId } });
    } } };
  let resolveStart, rejectStart, resolveStop, stopPromise;
  host ??= {
    start: (_pipe, session) => {
      requests.push(['start', session]);
      return new Promise((resolve, reject) => { resolveStart = resolve; rejectStart = reject; });
    },
    stop: session => {
      if (!stopPromise) {
        requests.push(['stop', session]); stopPromise = new Promise(resolve => { resolveStop = resolve; });
      }
      return stopPromise;
    },
    getDiagnostics: async () => ({ droppedChunks: 0 }),
  };
  const capture = createNativeMicrophone({ host, createChannel, stallContext, writeDiagnostic, getWindow: () => window, isClosing, platform,
    forkDelivery: () => {
      const child = createDeliveryFixture(() => {
        const server = new EventEmitter();
        server.listen = () => {};
        server.close = () => { server.listening = false; server.closed = true; };
        servers.push(server); return server;
      });
      deliveries.push(child);
      return child;
    } });
  const listen = () => { servers.at(-1).listening = true; servers.at(-1).emit('listening'); };
  return { capture, host, deliveries, servers, requests, messages, ports, acknowledge, window, listen,
    ready: () => resolveStart({ sampleRate: 48000, channels: 1, bitsPerSample: 32, nominalChunkMs: 10 }),
    failStart: code => rejectStart(new Error(code)),
    stopped: () => resolveStop({ changed: true }) };
}

async function startMicrophoneBridge(f, id = 'voice-session') {
  const starting = f.capture.start(id, settings, 'default', false);
  f.listen(); await delay(0); f.ready(); await starting;
}

function connectMicrophonePipe(f) {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.setNoDelay = () => {};
  socket.destroy = () => { socket.destroyed = true; socket.emit('close'); };
  socket.end = socket.destroy;
  f.servers.at(-1).emit('connection', socket);
  return socket;
}

function microphonePacket(epoch = 1) {
  const packet = Buffer.alloc(8 + 480 * 4);
  packet.writeUInt32LE(480, 0); packet.writeUInt32LE(epoch, 4); packet.writeFloatLE(0.25, 8);
  return packet;
}

test('麦克风输入校验沿用字节长度及控制字符限制，不启动非法参数或关闭中的采集', async () => {
  for (const id of ['', null, '\u0000', '\u0085', '语'.repeat(43)]) assert.equal(validNativeAudioSessionId(id), false);
  assert.equal(validNativeAudioSessionId('voice-session'), true);
  assert.equal(validMicrophoneSettings(settings), true);
  for (const invalid of [null, [], { ...settings, extra: true }, { ...settings, inputGain: NaN },
    { ...settings, inputGain: -1 }, { ...settings, inputGain: 2.1 }, { ...settings, voiceEnhancement: 1 }]) {
    assert.equal(Boolean(validMicrophoneSettings(invalid)), false);
  }
  const f = microphoneBridge();
  await assert.rejects(f.capture.start('', settings), /invalidMicrophoneCaptureStart/);
  await assert.rejects(f.capture.start('session', {}), /invalidMicrophoneCaptureStart/);
  assert.equal(f.servers.length, 0);
  await assert.rejects(microphoneBridge({ platform: 'linux' }).capture.start('session', settings), /platformUnsupported/);
  await assert.rejects(microphoneBridge({ isClosing: () => true }).capture.start('session', settings), /platformUnsupported/);
});

test('音频分包重组保留发言代次，有界队列丢弃最旧块，仅正确确认继续交付', async () => {
  const f = microphoneBridge(); await startMicrophoneBridge(f);
  const socket = connectMicrophonePipe(f), first = microphonePacket(0xffffffff);
  socket.emit('data', first.subarray(0, 4)); assert.equal(f.messages.length, 0);
  socket.emit('data', first.subarray(4));
  assert.equal(f.messages[0][0], 'chunk');
  assert.equal(f.messages[0][1].transmissionEpoch, 0xffffffff);
  assert.equal(f.messages[0][1].pcm.byteLength, 1920);
  assert.equal(Buffer.from(f.messages[0][1].pcm).readFloatLE(0), 0.25);
  socket.emit('data', Buffer.concat(Array.from({ length: 14 }, (_, i) => microphonePacket(i + 1))));
  assert.deepEqual(f.messages.map(([, packet]) => packet.transmissionEpoch), [0xffffffff, 3, 4]);
  f.acknowledge('other', 1, 0); f.acknowledge('voice-session', 99, 0);
  f.acknowledge('voice-session', 1, -1); assert.equal(f.messages.length, 3);
  assert.equal((await f.capture.diagnostics()).microphoneDelivery.workletUnderrunEvents, null);
  f.acknowledge('voice-session', 3, 1, 4, 1440, { underrunEvents: 2, underrunSamples: 2400, maxUnderrunSamples: 1920 });
  assert.equal(f.messages[3][1].transmissionEpoch, 5);
  f.acknowledge('voice-session', 3, 100, 100);
  assert.equal(f.messages.length, 4);
  f.acknowledge('voice-session', 1, 1, 4, 0, { underrunEvents: 3, underrunSamples: 2600, maxUnderrunSamples: 3000 });
  assert.equal(f.messages[4][1].transmissionEpoch, 6);
  f.host.getDiagnostics = async () => ({ droppedChunks: 3, sourceState: 1, sourceFrames: 15, framesReceived: 15,
    pushToTalk: true, transmissionAllowed: true, processingMetrics: { samples: 480 } });
  const diagnostic = await f.capture.diagnostics();
  assert.equal(diagnostic.microphoneCaptureDroppedChunks, 10);
  const delivery = diagnostic.microphoneDelivery;
  assert.deepEqual([delivery.hostDroppedChunks, delivery.deliveryDroppedChunks, delivery.rendererDroppedChunks,
    delivery.workletDroppedChunks, delivery.pipeReadPackets], [3, 2, 1, 4, 15]);
  assert.equal(delivery.acknowledgedChunks, 2);
  assert.equal(delivery.recoveredAudioMs, 30);
  assert.deepEqual([delivery.workletUnderrunEvents, delivery.workletUnderrunMs, delivery.maxWorkletUnderrunMs], [2, 50, 40]);
  assert.ok(Number.isFinite(delivery.maxAckMs));
  assert.equal(delivery.lastDropBatchChunks, 14);
  assert.ok(Number.isFinite(delivery.lastDropAckWaitMs));
  assert.ok(Number.isFinite(delivery.lastDropAgeMs));
  assert.equal(diagnostic.microphoneCapture.processingMetrics.samples, 480);
  const stopping = f.capture.stop('voice-session');
  socket.emit('data', microphonePacket()); f.acknowledge('voice-session', 2, 1, 4);
  assert.equal(f.messages.length, 5);
  f.stopped(); await stopping;
  assert.equal(socket.destroyed, true);
  assert.equal((await f.capture.diagnostics()).microphoneCaptureDroppedChunks, 10);
});

test('麦克风一次读取超过 64 KiB 时按块限流，末块差一字节时等待补齐', async () => {
  const f = microphoneBridge();
  await startMicrophoneBridge(f);
  const socket = connectMicrophonePipe(f);
  const batch = Buffer.concat(Array.from({ length: 41 }, (_, i) => microphonePacket(i + 1)));
  socket.emit('data', batch.subarray(0, -1));
  const { microphoneDelivery } = await f.capture.diagnostics();
  assert.equal(microphoneDelivery.pipeReadPackets, 40);
  assert.equal(microphoneDelivery.deliveryDroppedChunks, 28);
  assert.deepEqual(f.messages.map(([, chunk]) => chunk.transmissionEpoch), [29, 30, 31]);
  socket.emit('data', batch.subarray(-1));
  for (let sequence = 1; sequence <= 10; sequence++) f.acknowledge('voice-session', sequence, 0);
  assert.equal(f.messages.at(-1)[1].transmissionEpoch, 41);
  const stopping = f.capture.stop('voice-session');
  f.stopped(); await stopping;
});

test('音频线程接通之前不开设备，取消后旧端口的就绪与确认无效', async context => {
  const f = microphoneBridge({ readyPort: false });
  const rejected = assert.rejects(f.capture.start('voice-session', settings), /microphoneCaptureSessionStopped/);
  f.listen(); await delay(0);
  const old = f.ports[0];
  assert.equal(f.requests.length, 0);
  const clear = context.mock.method(global, 'clearInterval');
  await f.capture.stop('voice-session');
  await rejected;
  assert.equal(clear.mock.callCount(), 1);
  assert.equal(old.closed, true);
  old.emit('message', { data: { type: 'ready', sessionId: 'voice-session' } });
  assert.equal(f.requests.length, 0);
});

test('音频端口意外关闭会停止采集，旧端口不能确认重开后的同序号音频', async () => {
  const f = microphoneBridge();
  await startMicrophoneBridge(f);
  const pipe = connectMicrophonePipe(f);
  const old = f.ports[0];
  old.close();
  assert.deepEqual(f.messages[0], ['media:native-microphone-error',
    { sessionId: 'voice-session', code: 'microphoneWorkletClosed' }]);
  const stopped = f.capture.stop('voice-session');
  pipe.emit('data', microphonePacket());
  assert.equal(pipe.destroyed, false);
  assert.equal(f.messages.length, 1);
  f.stopped(); await stopped;
  assert.equal(pipe.destroyed, true);
  await startMicrophoneBridge(f);
  connectMicrophonePipe(f).emit('data', microphonePacket());
  old.emit('message', { data: { type: 'accepted', sessionId: 'voice-session', sequence: 1, rejectedChunks: 0, droppedChunks: 1 } });
  assert.equal((await f.capture.diagnostics()).microphoneDelivery.acknowledgedChunks, 0);
  f.acknowledge('voice-session', 1, 0);
  assert.equal((await f.capture.diagnostics()).microphoneDelivery.acknowledgedChunks, 1);
  await f.capture.stop('voice-session');
});

test('交付进程在端口接通前退出不开设备，运行中退出只停止一次并允许重开', async () => {
  const f = microphoneBridge();
  const failed = assert.rejects(f.capture.start('voice-session', settings), /microphoneDeliveryExited/);
  f.deliveries[0].kill();
  await failed;
  assert.equal(f.requests.length, 0);
  await startMicrophoneBridge(f);
  const child = f.deliveries[1];
  child.kill();
  assert.deepEqual(f.requests, [['start', 'voice-session'], ['stop', 'voice-session']]);
  assert.equal(f.messages[0][1].code, 'microphoneDeliveryExited');
  const stopping = f.capture.stop('voice-session');
  f.stopped(); await stopping;
  await startMicrophoneBridge(f);
  child.emit('message', { type: 'failure', code: 'microphoneCapturePipeClosed' });
  assert.equal(f.messages.length, 1);
  assert.equal(f.capture.sessionId, 'voice-session');
  await f.capture.stop('voice-session');
});

test('交付端统计迟到时保持未知值，断开的控制通道不阻止设备回收', async context => {
  const f = microphoneBridge();
  await startMicrophoneBridge(f);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const child = f.deliveries[0];
  const post = child.postMessage;
  child.postMessage = () => {};
  const missing = f.capture.diagnostics();
  context.mock.timers.tick(500);
  assert.equal((await missing).microphoneCaptureDroppedChunks, null);
  const current = f.capture.diagnostics();
  child.emit('message', { type: 'snapshot', id: 1, snapshot: { deliveryDroppedChunks: 999 } });
  post({ type: 'snapshot', id: 2 });
  assert.equal((await current).microphoneCaptureDroppedChunks, 0);
  child.postMessage = message => {
    if (message.type === 'drain') { child.postMessage = post; throw new Error('disconnected'); }
  };
  const clear = context.mock.method(global, 'clearInterval');
  const stopping = f.capture.stop('voice-session');
  f.stopped(); await stopping;
  assert.equal(clear.mock.callCount(), 1);
  assert.equal(f.capture.sessionId, undefined);
  assert.equal(f.ports[0].closed, true);
});

test('音频端口超时或提前关闭时回收本次启动，不留下占用', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  for (const timeout of [false, true]) {
    const f = microphoneBridge({ readyPort: false });
    const failed = assert.rejects(f.capture.start('voice-session', settings), timeout ? /microphoneWorkletTimedOut/ : /microphoneWorkletClosed/);
    f.listen(); await Promise.resolve();
    if (timeout) context.mock.timers.tick(5000);
    else f.ports[0].close();
    await failed;
    assert.equal(f.capture.sessionId, undefined);
    assert.equal(f.ports[0].closed, true);
    assert.equal(f.requests.length, 0);
  }
});

test('麦克风停止等待期间不接收迟到的管道连接', async () => {
  const f = microphoneBridge(); await startMicrophoneBridge(f);
  const stopping = f.capture.stop('voice-session');
  const socket = connectMicrophonePipe(f);
  try {
    assert.equal(socket.destroyed, true);
    assert.equal(f.capture.sessionId, 'voice-session');
  } finally {
    f.stopped(); await stopping;
  }
});

test('已有三块待确认时，麦克风总积压仍保留最新十三块以内', async () => {
  const f = microphoneBridge(); await startMicrophoneBridge(f);
  const socket = connectMicrophonePipe(f);
  try {
    const send = (first, count) =>
      socket.emit('data', Buffer.concat(Array.from({ length: count }, (_, i) => microphonePacket(first + i))));
    send(1, 3);
    send(4, 12);
    assert.equal(f.messages.length, 3);
    const delivery = (await f.capture.diagnostics()).microphoneDelivery;
    assert.equal(delivery.queuedChunks, 10);
    assert.equal(delivery.deliveryDroppedChunks, 2);
    assert.equal(delivery.acknowledgedChunks, 0);
    assert.equal(delivery.maxAckMs, null);
    assert.equal(delivery.lastDropBatchChunks, 12);
    assert.ok(Number.isFinite(delivery.lastDropPipeGapMs));
    f.acknowledge('voice-session', 2, 0);
    assert.equal(f.messages[3][1].transmissionEpoch, 6);
  } finally {
    const stopping = f.capture.stop('voice-session');
    f.stopped(); await stopping;
  }
});

test('启动时管道先关闭，保留宿主的具体失败原因', async () => {
  const diagnostics = [];
  const f = microphoneBridge({ writeDiagnostic: event => diagnostics.push(event) });
  const failed = assert.rejects(f.capture.start('voice-session', settings, 'default', false), /microphoneCaptureStartTimedOut/);
  f.listen(); await delay(0);
  const pipe = connectMicrophonePipe(f);
  try {
    pipe.destroy();
    assert.deepEqual(f.requests, [['start', 'voice-session']]);
    assert.deepEqual(f.messages, []);
  } finally {
    f.failStart('microphoneCaptureStartTimedOut');
    await delay(0);
    f.stopped();
    await failed;
  }
  assert.deepEqual(diagnostics.map(({ stage, code }) => [stage, code]), [
    ['microphoneStartFailed', 'microphoneCaptureStartTimedOut'],
  ]);
  assert.equal(f.capture.sessionId, undefined);
});

test('管道在启动中关闭后，即使宿主报告就绪也拒绝开麦', async () => {
  const f = microphoneBridge();
  const failed = assert.rejects(f.capture.start('voice-session', settings, 'default', false), /microphoneCapturePipeClosed/);
  f.listen(); await delay(0);
  connectMicrophonePipe(f).destroy();
  f.ready(); await delay(0);
  f.stopped();
  await failed;
  assert.equal(f.capture.sessionId, undefined);
});

test('宿主在就绪前意外退出只拒绝启动，避免同时发送运行中断通知', async context => {
  const f = fixture(context);
  const failed = assert.rejects(f.start(), /microphoneCaptureFailed/);
  f.children[0].emit('close', 1);
  await failed;
  assert.deepEqual(f.failures, []);
  assert.equal(f.manager.state, undefined);
});

test('管道恢复与故障快照保留主循环停顿和清理前的队列', async () => {
  const events = [];
  const f = microphoneBridge({ writeDiagnostic: value => events.push(value) });
  await startMicrophoneBridge(f);
  const socket = connectMicrophonePipe(f);
  try {
    socket.emit('data', Buffer.concat([microphonePacket(), microphonePacket(), microphonePacket()]));
    // 只阻塞独立 Node 测试进程，覆盖心跳回调尚未执行就收到数据或故障的顺序。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 620);
    socket.emit('data', microphonePacket());
    socket.emit('error', new Error('pipe'));
    assert.deepEqual(events.map(event => event.stage), ['microphonePipeReadResumed', 'microphoneCaptureFailed']);
    assert.ok(events[0].lastPipeReadAgeMs >= 500);
    assert.ok(events[0].lastMainStallMs >= 300);
    assert.ok(events[0].mainStallWindowMs >= 620);
    if (process.threadCpuUsage) assert.ok(events[0].mainStallThreadCpuMs < 100);
    assert.equal(events[1].pipeReadPackets, 4);
    assert.equal(events[1].queuedChunks, 1);
    assert.equal(events[1].hostDroppedChunks, null);
  } finally {
    const stopping = f.capture.stop('voice-session');
    f.stopped(); await stopping;
  }
});

test('250 毫秒停顿保留当时的窗口与采集状态，后续恢复不改写旧现场', async context => {
  let clock = 1000;
  context.mock.method(performance, 'now', () => clock);
  const video = { startedAt: 500, suspended: true, suspensionChangedAt: 1190, sourceId: 'private-window',
    lastSlowTextureSync: { stage: 'import', at: 1230, durationMs: 150 },
    lastSlowTextureAck: { stage: 'ack', at: 1001, durationMs: 60 } };
  const f = microphoneBridge({ stallContext: () => ({ video, lastWindowChangeAt: 1100 }) });
  await startMicrophoneBridge(f);
  try {
    clock = 1250;
    await delay(120);
    video.suspended = false;
    video.lastSlowTextureSync.stage = 'release';
    clock = 1300;
    const delivery = (await f.capture.diagnostics()).microphoneDelivery;
    assert.equal(delivery.lastMainStallMs, 150);
    assert.equal(delivery.lastMainStallAgeMs, 50);
    assert.deepEqual(delivery.mainStallContext, {
      windowChangeAgeMs: 150, captureStartAgeMs: 750, suspensionChangeAgeMs: 60, suspended: true,
      textureSyncStage: 'import', textureSyncMs: 150, textureSyncAgeMs: 20, textureAckMs: 60, textureAckAgeMs: 249,
    });
  } finally {
    const stopping = f.capture.stop('voice-session'); f.stopped(); await stopping;
  }
});

test('主循环心跳已恢复后仍保留 CPU 忙等的时间窗口', { skip: !process.threadCpuUsage }, async () => {
  const events = [];
  const f = microphoneBridge({ writeDiagnostic: value => events.push(value) });
  await startMicrophoneBridge(f);
  const socket = connectMicrophonePipe(f);
  try {
    socket.emit('data', microphonePacket());
    const until = performance.now() + 550;
    while (performance.now() < until) { /* 模拟同步主线程任务 */ }
    await delay(0);
    socket.emit('data', microphonePacket());
    const resumed = events.find(event => event.stage === 'microphonePipeReadResumed');
    assert.ok(resumed.mainStallWindowMs >= 550);
    assert.ok(resumed.mainStallThreadCpuMs >= 100);
    assert.ok(resumed.mainStallThreadCpuMs <= resumed.mainStallWindowMs + 20);
  } finally {
    const stopping = f.capture.stop('voice-session');
    f.stopped(); await stopping;
  }
});

test('非法音频包只报告一次错误并停止宿主，旧会话通知不能影响新会话', async () => {
  const diagnostics = [];
  const f = microphoneBridge({ writeDiagnostic: async value => diagnostics.push(value) }); await startMicrophoneBridge(f);
  const socket = connectMicrophonePipe(f);
  const invalid = microphonePacket(); invalid.writeUInt32LE(0, 0);
  socket.emit('data', invalid);
  f.capture.notifyFailure('voice-session', 'private/path');
  assert.equal(socket.destroyed, true);
  assert.deepEqual(f.messages, [['media:native-microphone-error', { sessionId: 'voice-session', code: 'microphoneCaptureInvalidPacket' }]]);
  assert.equal(diagnostics.length, 1);
  f.stopped(); await delay(0);
  await startMicrophoneBridge(f, 'new-session');
  f.capture.notifyFailure('voice-session', 'microphoneCaptureFailed');
  assert.equal(f.capture.sessionId, 'new-session');
  await f.capture.stop('new-session');
});

test('停止及换会话期间迟到的诊断不冒充当前采集，统计失败保留未知值', async () => {
  const f = microphoneBridge(); await startMicrophoneBridge(f);
  let finish;
  f.host.getDiagnostics = () => new Promise(resolve => { finish = resolve; });
  const diagnostic = f.capture.diagnostics();
  const stopping = f.capture.stop('voice-session'); f.stopped(); await stopping;
  await startMicrophoneBridge(f, 'new-session');
  finish({ droppedChunks: 100 });
  assert.deepEqual(await diagnostic, { microphoneCapture: null, microphoneCaptureDroppedChunks: null });
  f.host.getDiagnostics = async () => { throw new Error('missing'); };
  const unknown = await f.capture.diagnostics();
  assert.equal(unknown.microphoneCapture, null);
  assert.equal(unknown.microphoneCaptureDroppedChunks, null);
  assert.equal(unknown.microphoneDelivery.hostDroppedChunks, null);
  assert.equal(unknown.microphoneDelivery.lastPipeReadAgeMs, null);
  await f.capture.stop('new-session');
});

test('按键发言只路由当前会话，停止后不再传递新的允许发言命令', async () => {
  const f = microphoneBridge(); await startMicrophoneBridge(f);
  const calls = [];
  f.host.setTransmission = (...args) => calls.push(args);
  f.host.cancelTransmission = (...args) => calls.push(['cancel', ...args]);
  f.host.configure = async (...args) => { calls.push(['configure', ...args]); return { changed: true }; };
  f.capture.setTransmission('other', true, true, 1);
  f.capture.setTransmission('voice-session', true, true, 2);
  f.capture.cancelTransmission();
  await f.capture.configure('voice-session', settings);
  assert.deepEqual(calls, [['voice-session', true, true, 2], ['cancel', 'voice-session'], ['configure', 'voice-session', settings]]);
  const stopping = f.capture.stop('voice-session');
  f.capture.setTransmission('voice-session', true, true, 3);
  assert.equal(calls.length, 3);
  f.stopped(); await stopping;
});

test('创建进程后立即取消，迟到的启动事件只回收原进程', async () => {
  const f = microphoneBridge();
  const canceled = assert.rejects(f.capture.start('voice-session', settings), /microphoneCaptureSessionStopped/);
  const old = f.deliveries[0];
  old.pid = undefined;
  let exits = 0;
  old.on('exit', () => { exits++; });
  await f.capture.stop('voice-session');
  await canceled;
  assert.equal(exits, 0);
  await startMicrophoneBridge(f);
  old.pid = 2;
  old.emit('spawn');
  assert.equal(exits, 1);
  assert.equal(f.capture.sessionId, 'voice-session');
  assert.equal(f.messages.length, 0);
  const stopping = f.capture.stop('voice-session'); f.stopped(); await stopping;
});

test('主进程在管道尚未监听时撤销，迟到监听会自行关闭且不会创建音频宿主', async () => {
  const f = microphoneBridge();
  const starting = f.capture.start('voice-session', settings);
  const rejected = assert.rejects(starting, /microphoneCaptureSessionStopped/);
  await f.capture.stop('voice-session');
  f.listen(); await rejected;
  assert.equal(f.requests.length, 0);
  assert.equal(f.servers[0].closed, true);
});

test('主进程并发开始复用完整就绪结果，停止不会在宿主退出前关闭管道', async () => {
  const f = microphoneBridge();
  const first = f.capture.start('voice-session', settings);
  const second = f.capture.start('voice-session', settings);
  f.listen(); await delay(0); f.ready();
  assert.equal((await first).channels, 1); assert.equal((await second).channels, 1);
  assert.equal(f.requests.length, 1);
  const stopped = f.capture.stop('voice-session');
  assert.equal(f.servers[0].closed, undefined);
  f.stopped(); await stopped;
  assert.equal(f.servers[0].closed, true);
  assert.equal(f.capture.sessionId, undefined);
});

test('主进程取消启动中的设备时立即向宿主停止，迟到就绪不能保留会话', async () => {
  const f = microphoneBridge();
  const starting = f.capture.start('voice-session', settings);
  const rejected = assert.rejects(starting, /microphoneCaptureSessionStopped/);
  f.listen(); await delay(0);
  const stopped = f.capture.stop('voice-session');
  assert.deepEqual(f.requests.map(request => request[0]), ['start', 'stop']);
  f.ready(); f.stopped(); await stopped; await rejected;
  assert.equal(f.capture.sessionId, undefined);
});

test('停止未确认时保留会话身份，重复停止不能返回虚假成功，确认后才允许重开', async context => {
  const f = microphoneBridge();
  const starting = f.capture.start('voice-session', settings);
  f.listen(); await delay(0); f.ready(); await starting;
  let confirmed = false;
  const clear = context.mock.method(global, 'clearInterval');
  f.host.stop = async () => {
    if (!confirmed) throw new Error('microphoneCaptureStopFailed');
    return { changed: false };
  };
  await assert.rejects(f.capture.stop('voice-session'), /microphoneCaptureStopFailed/);
  assert.equal(f.capture.sessionId, 'voice-session');
  await assert.rejects(f.capture.stop('voice-session'), /microphoneCaptureStopFailed/);
  await assert.rejects(f.capture.start('new-session', settings), /microphoneCaptureAlreadyRunning/);
  confirmed = true;
  assert.deepEqual(await f.capture.stop('voice-session'), { changed: false });
  assert.equal(clear.mock.callCount(), 1);
  assert.equal(f.capture.sessionId, undefined);
});

for (const reason of ['explicit', 'failure', 'startFailure', 'cancelStartup']) test(`宿主退出未确认时 ${reason} 保留身份，迟到 close 后自动回收`, async context => {
  // 显式推进两段停止计时，避免假进程无系统句柄时依赖墙钟等待保活。
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(context, { stopHang: true, killHang: true });
  const bridge = microphoneBridge({ host: f.manager });
  f.manager.onFailure = (sessionId, code) => bridge.capture.notifyFailure(sessionId, code);
  const starting = bridge.capture.start('voice-session', settings);
  const rejectedStart = reason === 'startFailure' ? assert.rejects(starting, /microphoneCaptureStartFailed/)
    : reason === 'cancelStartup' ? assert.rejects(starting, /microphoneCaptureSessionStopped/) : null;
  bridge.listen(); await new Promise(resolve => setImmediate(resolve));
  if (reason === 'startFailure') f.children[0].send({ event: 'failed', code: 'microphoneCaptureStartFailed' });
  else if (!rejectedStart) { f.children[0].send(ready); await starting; }
  let rejectedStop;
  if (reason === 'explicit' || reason === 'cancelStartup') {
    rejectedStop = assert.rejects(bridge.capture.stop('voice-session', 'microphoneButton'), /microphoneCaptureStopFailed/);
  }
  if (reason === 'failure') f.children[0].send({ event: 'failed', code: 'microphoneCapturePipeFailed' });
  context.mock.timers.tick(20);
  assert.equal(f.children[0].kills, 1);
  context.mock.timers.tick(20);
  await rejectedStart; await rejectedStop;
  assert.equal(bridge.capture.sessionId, 'voice-session');
  assert.equal(f.manager.state.alive, true);
  const timeout = f.diagnostics.find(entry => entry.stage === 'microphoneStopFailed');
  assert.equal(timeout.hostReady, !rejectedStart);
  assert.equal(timeout.stopSource, rejectedStop ? 'microphoneButton' : 'hostFailure');
  assert.equal(timeout.stopAcknowledged, false);
  assert.ok(timeout.forceAfterMs >= 0);
  assert.equal(timeout.sinceExitMs, undefined);
  await assert.rejects(bridge.capture.stop('voice-session', 'leave'), /microphoneCaptureStopFailed/);
  await assert.rejects(bridge.capture.start('new-session', settings), /microphoneCaptureAlreadyRunning/);
  f.children[0].emit('exit', 1);
  assert.equal(bridge.capture.sessionId, 'voice-session');
  f.children[0].emit('close', 1);
  assert.equal(bridge.capture.sessionId, undefined);
  const exited = f.diagnostics.find(entry => entry.stage === 'microphoneHostExited');
  assert.ok(exited.sinceExitMs >= 0);
  assert.equal(exited.stopSource, timeout.stopSource);
  assert.equal(f.children.length, 1);
  assert.deepEqual(await bridge.capture.stop('voice-session'), { changed: false });
  const retry = bridge.capture.start('new-session', settings);
  bridge.listen(); await new Promise(resolve => setImmediate(resolve));
  f.children[1].send(ready); await retry;
  await assert.rejects(bridge.capture.stop('voice-session'), /microphoneCaptureSessionMismatch/);
  assert.equal(bridge.capture.sessionId, 'new-session');
  const stop = bridge.capture.stop('new-session');
  f.children[1].send({ event: 'stopped' });
  f.children[1].emit('close', 0); await stop;
});

test('宿主启动前参数拒绝不遗留占用，已停止的旧启动结果不停止新会话', async () => {
  const host = { start: async () => { throw new Error('invalidMicrophoneCaptureStart'); },
    stop: async () => { throw new Error('microphoneCaptureSessionMismatch'); } };
  const first = microphoneBridge({ host });
  const invalid = assert.rejects(first.capture.start('voice-session', settings), /invalidMicrophoneCaptureStart/);
  first.listen(); await invalid;
  assert.equal(first.capture.sessionId, undefined);

  const f = microphoneBridge();
  const starting = f.capture.start('voice-session', settings);
  const oldStart = assert.rejects(starting, /microphoneCaptureSessionStopped/);
  f.listen(); await delay(0);
  const oldReady = f.ready;
  // 单独保存旧 resolve；新会话可以使用同一个页面会话 ID。
  let finishNew;
  f.host.start = () => new Promise(resolve => { finishNew = resolve; });
  const stopping = f.capture.stop('voice-session'); f.stopped(); await stopping;
  let newStopCalls = 0;
  f.host.stop = async () => { newStopCalls++; return { changed: true }; };
  const restarting = f.capture.start('voice-session', settings);
  f.listen(); await delay(0);
  oldReady(); await oldStart;
  assert.equal(f.capture.sessionId, 'voice-session');
  assert.equal(newStopCalls, 0);
  finishNew({ sampleRate: 48000, channels: 1 }); await restarting;
  await f.capture.stop('voice-session');
});

test('来源创建失败保留固定原因和 HRESULT，不输出设备或异常正文', async context => {
  const { children, diagnostics, start } = fixture(context);
  const pending = assert.rejects(start(), /microphoneCaptureStartFailed/);
  children[0].send({ event: 'failed', code: 'microphoneCaptureStartFailed', hresult: '0x80070005',
    device: 'private-device', message: 'private-error' });
  await pending; await delay(0);
  assert.deepEqual(diagnostics[0], { stage: 'microphoneSourceFailed', code: 'microphoneCaptureStartFailed', message: '0x80070005' });
  assert.doesNotMatch(JSON.stringify(diagnostics), /private-/);
  assert.equal(diagnostics.find(entry => entry.stage === 'microphoneHostExited').exitCode, 0);
});

test('主进程和宿主同时收尾时强制退出仍确认停止，退出后可重新开麦', async context => {
  const f = fixture(context, { stopHang: true });
  const bridge = microphoneBridge({ host: f.manager, writeDiagnostic: async entry => { f.diagnostics.push(entry); } });
  f.manager.onFailure = (_sessionId, code) => {
    bridge.capture.notifyFailure('voice-session', code);
  };
  const starting = bridge.capture.start('voice-session', settings);
  bridge.listen(); await delay(0); f.children[0].send(ready); await starting;
  f.children[0].send({ event: 'failed', code: 'microphoneCapturePipeFailed' });
  await delay(70);
  assert.equal(f.diagnostics.filter(entry => entry.stage === 'microphoneStopFailed').length, 0);
  assert.equal(f.diagnostics.find(entry => entry.stage === 'microphoneHostExited').stopMode, 'forced');
  assert.equal(f.manager.state, undefined);
  assert.equal(bridge.capture.sessionId, undefined);
  const restarting = bridge.capture.start('new-session', settings);
  bridge.listen(); await delay(0); f.children[1].send(ready); await restarting;
  const stopping = bridge.capture.stop('new-session');
  f.children[1].send({ event: 'stopped' }); f.children[1].emit('close', 0); await stopping;
  assert.equal(f.children.length, 2);
});

test('进程已退出但标准流未关时继续禁发，区分退出耗时与等待关闭耗时', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(context, { stopHang: true });
  await f.started();
  const stopping = assert.rejects(f.manager.stop('voice-session'), /microphoneCaptureStopFailed/);
  const child = f.children[0];
  child.send({ event: 'stopped' });
  child.emit('exit', 0);
  context.mock.timers.tick(20);
  context.mock.timers.tick(20);
  await stopping;
  const timeout = f.diagnostics.at(-1);
  assert.equal(timeout.stopAcknowledged, true);
  assert.ok(timeout.sinceExitMs >= 0);
  assert.equal(timeout.forceAfterMs, undefined);
  assert.equal(child.kills, 0);
  await assert.rejects(f.start(), /microphoneCaptureAlreadyRunning/);
  child.emit('close', 0);
  assert.equal(f.diagnostics.at(-1).stopMode, 'graceful');
});

test('管道故障保留固定阶段和 Win32 错误，不透传设备或任意阶段', async context => {
  const f = fixture(context);
  await f.started();
  f.children[0].send({ event: 'failed', code: 'microphoneCapturePipeFailed', pipePhase: 'writeWait',
    win32Error: 258, hostDroppedChunks: 104, device: 'private-device', message: 'private-message' });
  await delay(0);
  assert.deepEqual(f.diagnostics[1], { stage: 'microphoneSourceFailed', code: 'microphoneCapturePipeFailed',
    pipePhase: 'writeWait', stopRequested: false, win32Error: 258, hostDroppedChunks: 104 });
  const second = fixture(context);
  await second.started();
  second.children[0].send({ event: 'failed', code: 'microphoneCapturePipeFailed', pipePhase: 'private-path', win32Error: -1 });
  await delay(0);
  assert.deepEqual(second.diagnostics[1], { stage: 'microphoneSourceFailed', code: 'microphoneCapturePipeFailed' });
  assert.doesNotMatch(JSON.stringify([f.diagnostics, second.diagnostics]), /private-/);
  const third = fixture(context);
  await third.started();
  const stopped = third.manager.stop('voice-session');
  third.children[0].send({ event: 'failed', code: 'microphoneCapturePipeFailed', pipePhase: 'write', win32Error: 232 });
  await stopped;
  assert.equal(third.diagnostics[1].stopRequested, true);
});


test('回声参考失败只记录诊断，不终止麦克风；停止后的状态不再记录', async context => {
  const f = fixture(context);
  await f.started();
  f.children[0].send({ event: 'echo', status: 'unavailable' });
  assert.deepEqual(f.diagnostics.at(-1), { stage: 'microphoneEchoState', status: 'unavailable' });
  assert.equal(f.failures.length, 0);
  assert.equal(f.children[0].commands.includes('stop'), false);
  f.children[0].send({ event: 'echo', status: 'ready' });
  assert.deepEqual(f.diagnostics.at(-1), { stage: 'microphoneEchoState', status: 'ready' });
  await f.manager.stop('voice-session');
  f.children[0].send({ event: 'echo', status: 'unavailable' });
  assert.equal(f.diagnostics.filter(entry => entry.stage === 'microphoneEchoState').length, 2);
});

test('启动期间改变输出设备，首块就绪后同步最新参考，不重启采集', async context => {
  const f = fixture(context);
  await f.manager.setReference('name:扬声器一');
  const pending = f.start();
  assert.equal(f.spawns[0][1].at(-1), 'name:扬声器一');
  await f.manager.setReference('name:扬声器二');
  f.children[0].send(ready);
  await pending;
  await delay(1);
  assert.equal(f.children.length, 1);
  assert.ok(f.children[0].commands.some(command => command.endsWith('|name:扬声器二')));
  await assert.rejects(f.manager.setReference('name:bad\nstop'), /invalidMicrophoneEchoOutput/);
});


test('回声诊断只保留状态、帧数和延迟，不传出参考内容或设备标识', async context => {
  const metrics = { enabled: true, active: true, referenceFrames: 960, resets: 1, delayMs: 20 };
  const mode = { echoMetrics: { ...metrics, deviceId: 'private-device', pcm: 'private-audio' } };
  const f = fixture(context, mode);
  await f.started();
  assert.deepEqual((await f.manager.getDiagnostics('voice-session')).echoMetrics, metrics);
  mode.echoMetrics.delayMs = 501;
  assert.equal((await f.manager.getDiagnostics('voice-session')).echoMetrics, null);
  assert.equal(f.failures.length, 0);
});
