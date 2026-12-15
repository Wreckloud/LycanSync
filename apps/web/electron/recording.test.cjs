const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdir, mkdtemp, rm, readFile, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { createRecording } = require('./recording.cjs');

function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
async function fixture(context, overrides = {}) {
  const cache = resolve(__dirname, '../../../release/test-cache/recordings');
  await mkdir(cache, { recursive: true });
  const root = await mkdtemp(join(cache, 'recording-'));
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  let video = { sessionId: 'video-1' };
  let id = 0;
  const calls = [], events = [], diagnostics = [];
  const host = {
    setRecordingFrameRate: async () => {},
    startRecording: async (...args) => { calls.push(['start', ...args]); await writeFile(args[2], 'controlled-recorded-content'); },
    stopRecording: async (...args) => { calls.push(['stop', ...args]); return { outputFrames: 12 }; },
    ...overrides.host,
  };
  const recording = createRecording({ dataDirectory: root, host, getVideo: () => video,
    createId: () => `12345678-1234-1234-1234-${String(++id).padStart(12, '0')}`,
    ensureAudio: async (...args) => { calls.push(['audio', ...args]); },
    releaseAudio: async (...args) => { calls.push(['releaseAudio', ...args]); },
    ensureVoice: async (...args) => { calls.push(['voice', ...args]); },
    releaseVoice: async (...args) => { calls.push(['releaseVoice', ...args]); },
    onChange: state => events.push(state), onDiagnostic: entry => diagnostics.push(entry), ...overrides, host,
  });
  return { recording, root, calls, events, diagnostics, setVideo: value => { video = value; } };
}

test('录像设置保存失败保留原值并清理本次临时文件，之后仍能重试', async context => {
  const fs = require('node:fs/promises');
  let blocked = false;
  const f = await fixture(context, { io: { ...fs, async rename(from, to) {
    if (blocked) throw new Error('settings busy');
    return fs.rename(from, to);
  } } });
  const original = await f.recording.configure({ microphone: true });
  const file = join(f.root, 'recording-settings.json');
  blocked = true;
  await assert.rejects(f.recording.configure({ microphone: false }), /settings busy/);
  assert.deepEqual(await fs.readdir(f.root), ['recording-settings.json']);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), original);
  assert.deepEqual(await f.recording.load(), original);
  blocked = false;
  assert.equal((await f.recording.configure({ microphone: false })).microphone, false);
});

test('默认录入应用声音、麦克风和朋友语音，主进程生成独占文件，停止保存不停止共享', async context => {
  const f = await fixture(context);
  const settings = await f.recording.load();
  assert.equal(settings.directory, join(f.root, 'recordings'));
  assert.equal(settings.autoRecord, false);
  assert.equal(settings.applicationAudio, true); assert.equal(settings.microphone, true); assert.equal(settings.friends, true);
  assert.equal((await f.recording.start()).phase, 'recording');
  assert.deepEqual(f.calls[0], ['audio', 'video-1']);
  assert.equal(f.calls[1][0], 'voice');
  assert.deepEqual(f.calls.find(call => call[0] === 'start').slice(4, 6), [true, true]);
  const saved = await f.recording.stop();
  assert.equal(saved.saved, true); assert.equal(saved.phase, 'saved');
  assert.equal(await readFile(await f.recording.library.filePath(saved.recordingId), 'utf8'), 'controlled-recorded-content');
  assert.equal(f.calls.filter(call => call[0] === 'releaseAudio').length, 1);
  assert.doesNotMatch(JSON.stringify(f.events), /recordings[\\/]|\.mkv/);
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /recordings[\\/]|\.mkv/);
});

test('录像启动失败也归还已提高的帧率需求，不遗留额外渲染负载', async context => {
  const rates = [];
  const f = await fixture(context, { host: {
    setRecordingFrameRate: async (...args) => rates.push(args),
    startRecording: async () => { throw new Error('recordingEncoderStartFailed'); },
  } });
  await assert.rejects(f.recording.start(), /recordingEncoderStartFailed/);
  assert.deepEqual(rates, [['video-1', 60], ['video-1', 0]]);
});

test('读取旧版录制设置时保留录制偏好，忽略已退役的回放字段', async context => {
  const f = await fixture(context);
  const recordingSettings = { directory: join(f.root, 'custom'), applicationAudio: false, microphone: true,
    friends: false, videoHeight: 1440, videoFps: 30 };
  await writeFile(join(f.root, 'recording-settings.json'), JSON.stringify({
    ...recordingSettings, replayEnabled: true, replaySeconds: 120,
  }));
  assert.deepEqual(await f.recording.load(), { ...recordingSettings, autoRecord: false });
  assert.deepEqual(await f.recording.configure({ autoRecord: true }), { ...recordingSettings, autoRecord: true });
  assert.deepEqual(JSON.parse(await readFile(join(f.root, 'recording-settings.json'), 'utf8')), { ...recordingSettings, autoRecord: true });
});

test('没有共享时明确失败，不打开音频或建立录像文件', async context => {
  const f = await fixture(context); f.setVideo(undefined);
  await assert.rejects(f.recording.start(), /recordingShareUnavailable/);
  assert.equal(f.calls.length, 0);
});

test('开始日志保留宿主确认的录像尺寸，不把共享画布当作实际编码尺寸', async context => {
  const f = await fixture(context, { host: { startRecording: async () => ({ width: 1220, height: 786 }) } });
  await f.recording.start();
  const started = f.diagnostics.find(entry => entry.stage === 'recordingStarted');
  assert.equal(started.width, 1220);
  assert.equal(started.height, 786);
  await f.recording.stop();
});

test('两个可选人声开关独立保存，录制只增加一个 PCM 消费者', async context => {
  const f = await fixture(context);
  await f.recording.configure({ applicationAudio: false, microphone: false, friends: true });
  await f.recording.start();
  assert.equal(f.calls.filter(call => call[0] === 'audio').length, 0);
  assert.equal(f.calls.filter(call => call[0] === 'voice').length, 1);
  assert.equal(f.calls.find(call => call[0] === 'start')[5], true);
  await assert.rejects(f.recording.configure({ microphone: true }), /recordingBusy/);
  await f.recording.stop();
  assert.equal(f.calls.filter(call => call[0] === 'releaseVoice').length, 1);
});

test('开始过程中取消不启动输出，正常取消不记录失败', async context => {
  const preparing = deferred();
  const f = await fixture(context, { ensureAudio: () => preparing.promise });
  const starting = f.recording.start();
  const rejected = assert.rejects(starting, /recordingCancelled/);
  while (!f.recording.active?.path) await new Promise(resolve => setImmediate(resolve));
  const stopping = f.recording.stop();
  preparing.resolve(); await rejected; await stopping;
  assert.equal(f.calls.filter(call => call[0] === 'start').length, 0);
  assert.equal(f.recording.snapshot().error, null);
  assert.equal(f.diagnostics.some(entry => entry.stage === 'recordingFailed'), false);
});

test('画质变更先确认旧文件收尾，再建立新文件段', async context => {
  const f = await fixture(context);
  await f.recording.start();
  const old = f.recording.snapshot().recordingId;
  await f.recording.withVideoChange(async () => { f.calls.push(['configure']); return true; });
  assert.notEqual(f.recording.snapshot().recordingId, old);
  assert.equal(f.recording.snapshot().phase, 'recording');
  assert.deepEqual(f.calls.filter(call => ['start', 'stop', 'configure'].includes(call[0])).map(call => call[0]),
    ['start', 'stop', 'configure', 'start']);
  await f.recording.stop();
});

test('画质确认不等待新录像，新片段启动期间仍保持资源互斥', async context => {
  const entered = deferred(), release = deferred(), resumed = deferred();
  let starts = 0;
  const f = await fixture(context, {
    host: { startRecording: async (_sessionId, _id, path) => {
      await writeFile(path, 'controlled-recorded-content');
      if (++starts === 2) { entered.resolve(); await release.promise; }
    } },
    onChange: state => { if (starts === 2 && state.phase === 'recording' && !state.continuing) resumed.resolve(); },
  });
  await f.recording.start();
  const original = f.recording.snapshot().recordingId;
  const changing = f.recording.withVideoChange(async () => {
    assert.equal(f.recording.snapshot().saved, true);
    return { changed: true };
  }, { resumeInBackground: true });
  let nextChange, nextConfigured = false;
  try {
    await entered.promise;
    const completed = await Promise.race([changing, new Promise(resolve => setImmediate(() => resolve('waiting')))]);
    assert.deepEqual(completed, { changed: true });
    assert.equal(f.recording.snapshot().phase, 'starting');
    assert.equal(f.recording.snapshot().continuing, true);
    assert.notEqual(f.recording.snapshot().recordingId, original);
    await assert.rejects(f.recording.start(), /recordingBusy/);
    nextChange = f.recording.withVideoChange(async () => { nextConfigured = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(nextConfigured, false);
  } finally { release.resolve(); await changing; }
  await resumed.promise;
  await nextChange;
  assert.equal(nextConfigured, true);
  await f.recording.stop();
});

test('后台续录失败单独报告，画质已确认且原片段仍可读取', async context => {
  const entered = deferred(), release = deferred(), failed = deferred();
  let starts = 0;
  const f = await fixture(context, {
    host: { startRecording: async (_sessionId, _id, path) => {
      if (++starts === 2) {
        entered.resolve();
        await release.promise;
        throw new Error('recordingEncoderStartFailed');
      }
      await writeFile(path, 'original-segment');
    } },
    onChange: state => { if (state.phase === 'failed' && !state.continuing) failed.resolve(state); },
  });
  const original = await f.recording.start();
  const changing = f.recording.withVideoChange(async () => 'configured', { resumeInBackground: true });
  try {
    await entered.promise;
    assert.equal(await Promise.race([changing, new Promise(resolve => setImmediate(resolve))]), 'configured');
  } finally { release.resolve(); await changing; }
  const result = await failed.promise;
  assert.equal(result.error, 'recordingEncoderStartFailed');
  assert.equal(result.holdingResources, false);
  assert.equal(await readFile(await f.recording.library.filePath(original.recordingId), 'utf8'), 'original-segment');
});

test('画质已回包后主动停止，迟到的续录启动不能恢复录制', async context => {
  const entered = deferred(), release = deferred();
  let starts = 0;
  let secondId;
  const f = await fixture(context, { host: {
    startRecording: async (_sessionId, id, path) => {
      await writeFile(path, 'controlled-recorded-content');
      if (++starts === 2) { secondId = id; entered.resolve(); await release.promise; }
    },
    stopRecording: async (_sessionId, id) => {
      if (id === secondId) release.resolve();
      return { outputFrames: id === secondId ? 0 : 12 };
    },
  } });
  await f.recording.start();
  const changing = f.recording.withVideoChange(async () => true, { resumeInBackground: true });
  try {
    await entered.promise;
    assert.equal(await Promise.race([changing, new Promise(resolve => setImmediate(resolve))]), true);
  } finally {
    await f.recording.stop();
    await changing;
  }
  assert.equal(f.recording.snapshot().holdingResources, false);
  assert.equal(f.recording.snapshot().continuing, false);
  assert.notEqual(f.recording.snapshot().phase, 'recording');
  assert.equal(starts, 2);
});

test('变更期间主动停止撤销续录，迟到配置结果不能重新录制', async context => {
  const f = await fixture(context); await f.recording.start();
  const configured = deferred(); const entered = deferred();
  const changing = f.recording.withVideoChange(async () => { entered.resolve(); await configured.promise; });
  await entered.promise; await f.recording.stop(); configured.resolve(); await changing;
  assert.equal(f.calls.filter(call => call[0] === 'start').length, 1);
});

test('旧片段收尾时主动停止，仍保存旧片段并完成配置，不能启动新片段', async context => {
  const finalizing = deferred();
  const release = deferred();
  const f = await fixture(context, { host: { stopRecording: async () => {
    finalizing.resolve();
    await release.promise;
    return { outputFrames: 12 };
  } } });
  const first = await f.recording.start();
  const changing = f.recording.withVideoChange(async () => 'configured');
  await finalizing.promise;
  const stopping = f.recording.stop();
  release.resolve();
  assert.equal((await stopping).saved, true);
  assert.equal(await changing, 'configured');
  assert.equal(f.calls.filter(call => call[0] === 'start').length, 1, '停止后仍向宿主请求启动新片段');
  assert.equal(f.recording.snapshot().recordingId, first.recordingId);
  assert.equal(f.recording.snapshot().phase, 'saved');
  assert.equal(f.recording.snapshot().holdingResources, false);
});

test('续录开始读取设置时主动停止，不能登记或启动新片段', async context => {
  const video = { sessionId: 'video-1' };
  let stopBeforeStart = false;
  let stopping;
  const f = await fixture(context, { getVideo: () => {
    if (stopBeforeStart) {
      stopBeforeStart = false;
      queueMicrotask(() => { stopping = f.recording.stop(); });
    }
    return video;
  } });
  await f.recording.start();
  await f.recording.withVideoChange(async () => { stopBeforeStart = true; });
  assert.ok(stopping);
  await stopping;
  assert.equal(f.calls.filter(call => call[0] === 'start').length, 1, '停止后仍向宿主请求启动新片段');
  assert.equal(f.recording.snapshot().phase, 'saved');
  assert.equal(f.recording.snapshot().holdingResources, false);
});

test('停止未确认保留阻挡，不能叠加录制或重设画布', async context => {
  const f = await fixture(context, { host: { stopRecording: async () => { throw new Error('recordingStopUnconfirmed'); } } });
  await f.recording.start();
  await assert.rejects(f.recording.stop(), /recordingStopUnconfirmed/);
  assert.ok(f.recording.active);
  assert.equal(f.recording.snapshot().holdingResources, true);
  await assert.rejects(f.recording.start(), /recordingBusy/);
  await assert.rejects(f.recording.withVideoChange(async () => {}), /recordingBusy/);
});

test('声音和画面先后请求结束同一录像只写一次，收尾期间的磁盘错误仍反馈给页面', async context => {
  for (const error of [null, 'recordingDiskFull']) {
    const stopping = deferred();
    let stops = 0;
    const f = await fixture(context, { host: { stopRecording: async () => { stops++; return stopping.promise; } } });
    const { recordingId } = await f.recording.start();
    const audioStop = f.recording.stopAll();
    const videoStop = f.recording.stopAll();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stops, 1);
    if (error) f.recording.hostEvent({}, { event: 'recordingStopped', recordingId, code: error });
    stopping.resolve({ outputFrames: 12 });
    await Promise.all([audioStop, videoStop]);
    const state = f.events.at(-1);
    assert.equal(state.phase, error ? 'failed' : 'saved');
    assert.equal(state.error, error);
    assert.equal(state.saved, !error);
    assert.equal(state.holdingResources, false);
    if (!error) assert.equal(await readFile(await f.recording.library.filePath(recordingId), 'utf8'), 'controlled-recorded-content');
  }
});

test('输出失败保留文件，只反馈固定原因且释放录制音频', async context => {
  const f = await fixture(context); await f.recording.start();
  const id = f.recording.snapshot().recordingId;
  f.recording.hostEvent({}, { event: 'recordingStopped', recordingId: id, code: 'recordingDiskFull' });
  while (f.recording.active) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.recording.snapshot().phase, 'failed');
  assert.equal(f.recording.snapshot().error, 'recordingDiskFull');
  assert.equal(f.recording.snapshot().saved, false);
  assert.equal(f.calls.filter(call => call[0] === 'releaseAudio').length, 1);
});

test('只有容器文件头而没有编码帧，不能显示录像保存成功', async context => {
  const f = await fixture(context, { host: { stopRecording: async () => ({ outputFrames: 0 }) } });
  await f.recording.start();
  const stopped = await f.recording.stop();
  assert.equal(stopped.saved, false); assert.equal(stopped.phase, 'idle');
});

test('停止超时后仍可接受迟到确认，回收资源并解除下一次录制阻挡', async context => {
  const f = await fixture(context, { host: { stopRecording: async () => { throw new Error('recordingStopUnconfirmed'); } } });
  await f.recording.start();
  const id = f.recording.snapshot().recordingId;
  await assert.rejects(f.recording.stop(), /recordingStopUnconfirmed/);
  f.recording.hostEvent({}, { event: 'recordingStopped', recordingId: id, outputFrames: 10 });
  while (f.recording.active) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.recording.snapshot().phase, 'saved');
  assert.equal(f.calls.filter(call => call[0] === 'releaseAudio').length, 1);
});

test('旧录像故障不能停止新文件段，宿主退出则解除旧资源但不假报保存成功', async context => {
  const f = await fixture(context); await f.recording.start();
  const old = f.recording.snapshot().recordingId;
  await f.recording.withVideoChange(async () => {});
  f.recording.hostEvent({}, { event: 'recordingFailed', recordingId: old, code: 'recordingHostExited' });
  assert.equal(f.recording.snapshot().phase, 'recording');
  f.recording.hostEvent({}, { event: 'recordingFailed', recordingId: f.recording.snapshot().recordingId, code: 'recordingHostExited' });
  while (f.recording.active) await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.recording.snapshot().phase, 'failed');
  assert.equal(f.recording.snapshot().saved, false);
});

test('输出已结束后的统计读取失败应明确报错，但不能永久占住输出状态', async context => {
  const io = require('node:fs/promises');
  const failing = await fixture(context, { io: { ...io, stat: async () => { const error = new Error('private-path'); error.code = 'EIO'; throw error; } } });
  await failing.recording.start();
  await assert.rejects(failing.recording.stop(), /recordingWriteFailed/);
  assert.equal(failing.recording.snapshot().holdingResources, false);
  assert.equal(failing.recording.active, undefined);
});

test('同一批宿主消息中刚启动就停止，不得被迟到的启动结果复活', async context => {
  let recording;
  const f = await fixture(context, { host: { startRecording: async (_session, id) => {
    recording.hostEvent({}, { event: 'recordingStopped', recordingId: id, outputFrames: 0 });
  } } });
  recording = f.recording;
  await assert.rejects(recording.start(), /recordingWriteFailed/);
  assert.equal(recording.active, undefined);
  assert.equal(recording.snapshot().phase, 'failed');
  assert.equal(f.diagnostics.some(entry => entry.stage === 'recordingStarted'), false);
});

test('应用声音准备失败不冒充磁盘错误，录制中的应用声音失败只结束当前录像', async context => {
  const f = await fixture(context, { ensureAudio: async () => { throw new Error('private-device-error'); } });
  await assert.rejects(f.recording.start(), /recordingApplicationAudioUnavailable/);
  assert.equal(f.calls.some(call => call[0] === 'start'), false);
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /private-device/);
  const running = await fixture(context); await running.recording.start();
  await running.recording.failMedia(running.recording.media.id, 'recordingApplicationAudioUnavailable');
  assert.equal(running.recording.snapshot().phase, 'failed');
  assert.equal(running.recording.active, undefined);
  assert.equal(running.calls.filter(call => call[0] === 'releaseAudio').length, 1);
});

test('录像索引在重启后保留原片信息，读取列表不暴露路径或扫描未登记文件', async context => {
  const f = await fixture(context, { host: { startRecording: async (...args) => {
    await writeFile(args[2], 'recorded'); return { width: 1920, height: 1080 };
  } } });
  await f.recording.start(); await f.recording.stop();
  await writeFile(join(f.root, 'recordings', 'unregistered.mkv'), 'not-registered');
  const { createRecordingLibrary } = require('./recording-library.cjs');
  const reopened = createRecordingLibrary({ dataDirectory: f.root, isActive: () => false });
  const result = await reopened.list();
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].state, 'saved');
  assert.equal(result.items[0].availability, 'available');
  assert.equal(result.items[0].bytes, 8);
  assert.equal(result.items[0].width, 1920); assert.equal(result.items[0].height, 1080);
  assert.ok(result.items[0].durationMs >= 0);
  assert.doesNotMatch(JSON.stringify(result), /recordings[\\/]|fileIdentity/);
  assert.equal(await readFile(await reopened.filePath(result.items[0].id), 'utf8'), 'recorded');
});

test('重启时未收尾的录像显示保存未确认，不伪造成功，活动原片禁止打开或删除', async context => {
  const f = await fixture(context); await f.recording.start();
  const id = f.recording.snapshot().recordingId;
  assert.equal((await f.recording.library.list()).items[0].state, 'recording');
  await assert.rejects(f.recording.library.filePath(id), /recordingBusy/);
  await assert.rejects(f.recording.library.remove(id), /recordingBusy/);
  const { createRecordingLibrary } = require('./recording-library.cjs');
  const reopened = createRecordingLibrary({ dataDirectory: f.root, isActive: () => false });
  const entry = (await reopened.list()).items[0];
  assert.equal(entry.state, 'interrupted'); assert.equal(entry.durationMs, null);
  assert.equal(await readFile(await reopened.filePath(id), 'utf8'), 'controlled-recorded-content');
  await f.recording.stop();
});

test('画质与来源续录归为同一组，独立开始为新组，不能续接任意旧条目', async context => {
  const f = await fixture(context); await f.recording.start();
  const first = f.recording.snapshot().recordingId;
  await f.recording.withVideoChange(async () => {});
  const second = f.recording.snapshot().recordingId;
  await f.recording.stop();
  await f.recording.start(second); await f.recording.stop();
  await f.recording.start(); await f.recording.stop();
  const entries = (await f.recording.library.list()).items;
  assert.equal(entries.filter(entry => entry.sessionId === first).length, 3);
  assert.equal(new Set(entries.map(entry => entry.sessionId)).size, 2);
  await assert.rejects(f.recording.start(first), /recordingSessionMismatch/);
});

test('外部移走原片后自动清理索引，放回不恢复记录', async context => {
  const fs = require('node:fs/promises');
  const f = await fixture(context); await f.recording.start(); await f.recording.stop();
  const id = f.recording.snapshot().recordingId;
  const path = await f.recording.library.filePath(id);
  await fs.rename(path, path + '.original');
  assert.deepEqual((await f.recording.library.list()).items, []);
  await fs.rename(path + '.original', path);
  assert.deepEqual((await f.recording.library.list()).items, []);
  await assert.rejects(f.recording.library.filePath(id), /recordingEntryMissing/);
  await fs.access(path);
});

test('原片被替换后只移除索引，不删除其他文件', async context => {
  const fs = require('node:fs/promises');
  const f = await fixture(context); await f.recording.start(); await f.recording.stop();
  const id = f.recording.snapshot().recordingId;
  const path = await f.recording.library.filePath(id);
  await fs.rename(path, path + '.original');
  await fs.writeFile(path, 'other-file');
  assert.equal((await f.recording.library.list()).items[0].availability, 'changed');
  await f.recording.library.remove(id);
  assert.equal(await fs.readFile(path, 'utf8'), 'other-file');
  assert.equal((await f.recording.library.list()).items.length, 0);
  await assert.rejects(f.recording.library.remove(path), /recordingEntryMissing/);
});

test('删除指定原片后同步索引，目录变更不改变旧条目的授权路径', async context => {
  const f = await fixture(context); await f.recording.start(); await f.recording.stop();
  const id = f.recording.snapshot().recordingId;
  const path = await f.recording.library.filePath(id);
  await f.recording.configure({ directory: join(f.root, 'new-recordings') });
  assert.equal(await f.recording.library.filePath(id), path);
  await f.recording.library.remove(id);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  const stored = JSON.parse(await readFile(join(f.root, 'recording-library.json'), 'utf8'));
  assert.deepEqual(stored.entries, []);
});

test('索引损坏不覆盖为新空列表，不启动输出；修正后可重新读取', async context => {
  const f = await fixture(context);
  const path = join(f.root, 'recording-library.json');
  await writeFile(path, '{invalid');
  await assert.rejects(f.recording.start(), /recordingLibraryUnavailable/);
  assert.equal(f.calls.length, 0);
  assert.equal(await readFile(path, 'utf8'), '{invalid');
  await writeFile(path, JSON.stringify({ schemaVersion: 1, entries: [] }));
  assert.deepEqual((await f.recording.library.list()).items, []);
  await f.recording.start(); await f.recording.stop();
});

test('列表分页只检查本页已登记文件，不读取视频内容', async context => {
  const fs = require('node:fs/promises');
  const f = await fixture(context); await f.recording.start(); await f.recording.stop();
  const path = join(f.root, 'recording-library.json');
  const stored = JSON.parse(await readFile(path, 'utf8'));
  const original = stored.entries[0];
  stored.entries = await Promise.all(Array.from({ length: 55 }, async (_, index) => {
    const id = `12345678-1234-1234-1234-${String(index + 1).padStart(12, '0')}`;
    const file = join(f.root, `LycanSync-test-${id}.mkv`);
    await writeFile(file, 'test');
    const stat = await fs.stat(file, { bigint: true });
    return { ...original, id, sessionId: id, path: file, fileIdentity: `v2:${stat.dev}:${stat.ino}` };
  }));
  await writeFile(path, JSON.stringify(stored));
  let checks = 0;
  const { createRecordingLibrary } = require('./recording-library.cjs');
  const library = createRecordingLibrary({ dataDirectory: f.root, isActive: () => false,
    io: { ...fs, lstat: async (path, options) => { checks++; return fs.lstat(path, options); } } });
  assert.equal((await library.list()).items.length, 50); assert.equal(checks, 50);
  const next = await library.list(50);
  assert.equal(next.items.length, 5); assert.equal(next.hasMore, false); assert.equal(checks, 55);
  await assert.rejects(library.list(-1), /recordingEntryMissing/);
});

test('文件IPC只信任主窗口和条目ID，删除不调系统窗口且再次检查活动状态', async context => {
  const f = await fixture(context); await f.recording.start(); await f.recording.stop();
  const id = f.recording.snapshot().recordingId;
  const handlers = new Map(); const opened = [];
  const { readFileSync } = require('node:fs');
  const { runInNewContext } = require('node:vm');
  const source = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const sandbox = { ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    trustedSender: event => event.trusted === true, closing: false, mainWindow: {}, recording: f.recording,
    dialog: { showMessageBox: async () => assert.fail('删除确认由录像管理器显示') },
    shell: { openPath: async path => { opened.push(path); return ''; }, showItemInFolder: path => opened.push(path) }, Error };
  runInNewContext(source.slice(source.indexOf("ipcMain.handle('recording:library'"),
    source.indexOf("ipcMain.handle('media:remote-control:authorize'")), sandbox);
  const operation = handlers.get('recording:file');
  const trusted = { trusted: true };
  await assert.rejects(operation({}, id, 'play'), /请求来源无效/);
  await assert.rejects(operation(trusted, await f.recording.library.filePath(id), 'play'), /recordingEntryMissing/);
  await assert.rejects(operation(trusted, id, 'execute'), /请求来源无效/);
  assert.equal((await f.recording.library.list()).items.length, 1);
  await operation(trusted, id, 'play'); assert.equal(opened.length, 1);
  const starting = await f.recording.start();
  await assert.rejects(operation(trusted, starting.recordingId, 'delete'), /recordingBusy/);
  await assert.rejects(operation(trusted, starting.recordingId, 'removeRecord'), /recordingBusy/);
  await f.recording.stop();
  const savedPath = await f.recording.library.filePath(starting.recordingId);
  assert.equal(await operation(trusted, starting.recordingId, 'removeRecord'), true);
  assert.equal(await readFile(savedPath, 'utf8'), 'controlled-recorded-content');
  await assert.rejects(f.recording.library.entry(starting.recordingId), /recordingEntryMissing/);
  sandbox.closing = true;
  await assert.rejects(operation(trusted, id, 'play'), /请求来源无效/);
  sandbox.closing = false;
  assert.equal(await operation(trusted, id, 'delete'), true);
});
