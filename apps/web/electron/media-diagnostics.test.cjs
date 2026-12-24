const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { createMediaDiagnostics, readDiagnosticEvents, createProcessMetricsReader, observeVoiceSignalFailures } = require('./media-diagnostics.cjs');
const { EventEmitter } = require('node:events');
const { diagnosticScope, withoutMemberDetails, compactSavedSamples, parseDiagnosticReport } = require('./diagnostic-reports.cjs');

test('缩略图诊断保留覆盖率与失败，不导出窗口身份或画面', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-thumbnail-diagnostics-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl'), time = new Date().toISOString();
  await writeFile(path, [
    { time, stage: 'screenPickerClosed', pickerId: 4, sourceCount: 5, readyCount: 3, confirmed: false, durationMs: 1200,
      title: 'private-title', sourceId: 'private-source', thumbnail: 'private-image' },
    { time, stage: 'sourceWindowThumbnail', outcome: 'timeout', sourceCount: 1, durationMs: 1200, windowId: 'private-handle' },
  ].map(event => JSON.stringify(event)).join('\n'));
  const events = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.equal(events[0].sourceCount, 5); assert.equal(events[0].readyCount, 3); assert.equal(events[0].confirmed, false);
  assert.equal(events[1].outcome, 'timeout');
  assert.doesNotMatch(JSON.stringify(events), /private-/);
});

test('录制摘要保留真实输出数和固定故障，排除文件名及原始声音信息', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-recording-diagnostics-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl');
  const time = new Date().toISOString();
  await writeFile(path, JSON.stringify({ time, stage: 'recordingStopped', code: 'recordingDiskFull',
    bytes: 4096, outputFrames: 60, durationMs: 1000, saved: false, operationId: 3, startupMs: 12, stopMs: 30,
    path: 'private-recording.mkv', recordingId: 'private-id', pcm: 'private-audio', message: 'private-error' }));
  const [event] = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.equal(event.outputFrames, 60); assert.equal(event.bytes, 4096);
  assert.equal(event.code, 'recordingDiskFull'); assert.equal(event.saved, false);
  assert.equal(event.operationId, 3); assert.equal(event.startupMs, 12); assert.equal(event.stopMs, 30);
  assert.doesNotMatch(JSON.stringify(event), /private-/);
  await writeFile(path, JSON.stringify({ time, stage: 'recordingFailed', code: 'recordingLibraryUnavailable', path: 'private-path' }));
  const [failure] = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.equal(failure.code, 'recordingLibraryUnavailable');
  assert.doesNotMatch(JSON.stringify(failure), /private-/);
  await writeFile(path, JSON.stringify({ time, stage: 'recordingStarted', encoder: 'nvenc', configuredRateControl: 'CQP',
    configuredLookahead: false, configuredFrameRate: 60, seconds: 60, memoryBudgetMb: 512, replayId: 'private-id', path: 'private-path' }));
  const [recording] = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.equal(recording.encoder, 'nvenc'); assert.equal(recording.configuredLookahead, false);
  assert.equal(recording.configuredRateControl, 'CQP'); assert.equal(recording.configuredFrameRate, 60);
  assert.equal(recording.memoryBudgetMb, undefined);
  assert.doesNotMatch(JSON.stringify(recording), /private-/);
});

test('语音分段耗时可导出，旧服务器缺少的计时保持缺省', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-startup-timing-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl'), time = new Date().toISOString();
  await writeFile(path, [
    { stage: 'microphoneStartupTiming', source: 'input', attempts: 2, failedPhase: 'openDevice', afterFailureMs: 3010,
      hresult: '0x88890004', outcome: 'firstPacket', deviceId: 'private-device' },
    { stage: 'voiceTokenRequest', prepareMs: 5, upstreamHeadersMs: 400, serverAuthMs: 280,
      httpStatus: 200, outcome: 'response', token: 'private-token' },
  ].map(entry => JSON.stringify({ time, ...entry })).join('\n'));
  const events = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.deepEqual(events, [
    { time, stage: 'microphoneStartupTiming', hresults: ['0x88890004'], source: 'input', attempts: 2,
      failedPhase: 'openDevice', afterFailureMs: 3010, outcome: 'firstPacket' },
    { time, stage: 'voiceTokenRequest', hresults: [], prepareMs: 5, upstreamHeadersMs: 400, serverAuthMs: 280,
      httpStatus: 200, outcome: 'response' },
  ]);
});

test('OBS 麦克风导出处理实现和固定故障，不泄露设备或异常正文', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-voice-diagnostics-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl');
  const time = new Date().toISOString();
  await writeFile(path, [
    { stage: 'microphoneReady', backend: 'obsLibobs', processing: 'aec3+rnnoise-obs32.2.2+sonora-0.2.0', device: 'private-device', firstCaptureWaitMs: 16, captureToDeliveryMs: 51 },
    ...['microphoneDeviceUnavailable', 'microphoneProcessingFailed', 'microphoneCaptureStopFailed', 'private-path']
      .map(code => ({ stage: 'microphoneCaptureFailed', code, message: 'private-device-error' })),
    { stage: 'microphoneEchoState', status: 'unavailable', device: 'private-device' },
    { stage: 'microphoneReady', backend: 'obsLibobs', processing: 'sonora-0.2.0', coreReadyMs: 12 },
  ].map(entry => JSON.stringify({ time, ...entry })).join('\n'));
  const events = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.equal(events[0].backend, 'obsLibobs');
  assert.equal(events[0].firstCaptureWaitMs, 16);
  assert.equal(events[0].captureToDeliveryMs, 51);
  assert.equal(events[0].processing, 'aec3+rnnoise-obs32.2.2+sonora-0.2.0');
  assert.deepEqual(events.slice(1, 4).map(event => event.code),
    ['microphoneDeviceUnavailable', 'microphoneProcessingFailed', 'microphoneCaptureStopFailed']);
  assert.doesNotMatch(JSON.stringify(events), /private-device|private-path/);
  assert.equal(events.at(-2).status, 'unavailable');
  assert.equal(events.at(-1).processing, 'sonora-0.2.0');
  assert.equal(events.at(-1).coreReadyMs, 12);
});

test('麦克风来源故障保留 HRESULT 和退出码，丢弃设备与异常正文', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-voice-source-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl'), time = new Date().toISOString();
  await writeFile(path, [
    { stage: 'microphoneSourceFailed', code: 'microphoneCaptureStartFailed', message: '0x80070005 private-device' },
    { stage: 'microphoneHostExited', exitCode: 1, device: 'private-device' },
  ].map(entry => JSON.stringify({ time, ...entry })).join('\n'));
  const events = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.deepEqual(events[0].hresults, ['0x80070005']);
  assert.equal(events[0].code, 'microphoneCaptureStartFailed');
  assert.equal(events[1].exitCode, 1);
  assert.doesNotMatch(JSON.stringify(events), /private-device/);
});

test('导出保留 DXGI、显卡匹配及停止方式证据，丢弃窗口名和设备标识', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-dxgi-diagnostics-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl');
  const time = new Date().toISOString();
  await writeFile(path, [
    { stage: 'obsSourceReady', captureMethod: 'dxgi', captureApi: 'DuplicateOutput', adapterIndex: 1,
      adapterMatched: true, sourceWidth: 1920, sourceHeight: 1080, monitorName: 'private-screen', luid: 'private-device' },
    { stage: 'obsHostExited', stopMode: 'forced', stopReason: 'stopTimeout', exitCode: 1 },
    { stage: 'obsCaptureHost', code: 'obsGameTargetMismatch', message: 'private-window-name' },
    { stage: 'obsCaptureConfigured', captureMethod: 'unknown-private', captureApi: 'private-api', stopMode: 'fake' },
  ].map(entry => JSON.stringify({ time, ...entry })).join('\n'));
  assert.deepEqual(await readDiagnosticEvents(path, Date.parse(time) - 1, Date.parse(time) + 1), [
    { time, stage: 'obsSourceReady', hresults: [], captureMethod: 'dxgi', captureApi: 'DuplicateOutput', adapterIndex: 1,
      adapterMatched: true, sourceWidth: 1920, sourceHeight: 1080 },
    { time, stage: 'obsHostExited', hresults: [], stopMode: 'forced', stopReason: 'stopTimeout', exitCode: 1 },
    { time, stage: 'obsCaptureHost', hresults: [], code: 'obsGameTargetMismatch' },
    { time, stage: 'obsCaptureConfigured', hresults: [] },
  ]);
});

test('权限导致的采集选择只导出布尔原因，不导出生命周期或进程身份', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-window-permission-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl');
  const time = new Date().toISOString();
  await writeFile(path, JSON.stringify({ time, stage: 'screenSourceReserved', requiresWindowCapture: true, preparationReused: true,
    lifetimeName: 'private-lifetime', processId: 12345, processCreationTime: 'private-process',
    message: 'private-window' }));
  assert.deepEqual(await readDiagnosticEvents(path, 0, Date.parse(time)), [
    { time, stage: 'screenSourceReserved', hresults: [], requiresWindowCapture: true, preparationReused: true },
  ]);
});

test('采集方式导出保留用户选择和历史值，不泄露窗口身份', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-capture-method-diagnostics-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl'), time = new Date().toISOString();
  const methods = ['auto', 'game', 'window', 'bitblt', 'wgc'];
  await writeFile(path, [...methods, 'private-method'].map(requestedMethod => JSON.stringify({
    time, stage: 'screenVideoStartRequested', sourceKind: 'window', requestedMethod,
    executable: 'private.exe', windowId: 'private-handle', message: 'private-title',
  })).join('\n'));
  const events = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.deepEqual(events.slice(0, methods.length).map(event => event.requestedMethod), methods);
  assert.equal(events.at(-1).requestedMethod, undefined);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test('选窗准备与设置拒绝只导出阶段耗时和固定原因', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-source-preparation-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl');
  const time = new Date().toISOString();
  await writeFile(path, [
    { stage: 'screenSourcePrepared', sourceKind: 'window', durationMs: 12,
      executable: 'private.exe', windowId: '12345' },
    { stage: 'obsCaptureRejected', code: 'captureBorderUnsupported', message: 'private-error' },
    { stage: 'screenCaptureSelectionUnavailable', code: 'captureBorderAccessDenied', windowTitle: 'private-title' },
  ].map(entry => JSON.stringify({ time, ...entry })).join('\n'));
  assert.deepEqual(await readDiagnosticEvents(path, 0, Date.parse(time)), [
    { time, stage: 'screenSourcePrepared', hresults: [], sourceKind: 'window', durationMs: 12 },
    { time, stage: 'obsCaptureRejected', hresults: [], code: 'captureBorderUnsupported' },
    { time, stage: 'screenCaptureSelectionUnavailable', hresults: [], code: 'captureBorderAccessDenied' },
  ]);
});

test('采集设置、边框授权和正常目标退出保留固定原因，不放行任意错误正文', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-capture-error-codes-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl');
  const time = new Date().toISOString();
  const codes = ['captureMethodNotIsolated', 'captureSettingsUnsupported', 'captureBorderUnsupported', 'captureBorderAccessDenied', 'obsCaptureHostFailed',
    'nativeGameFollowFailed', 'nativeGameFollowUnavailable', 'nativeGameFollowTargetInvalid', 'nativeGameFollowTargetAmbiguous', 'nativeGameFollowBusy',
    'sharedTextureTransferTimedOut', 'sharedTextureReceiverUnavailable',
    'obsStartupFailed', 'obsWindowRuntimeUnavailable', 'sharedTextureGpuWaitFailed', 'obsCaptureProtocolJsonInvalid',
    'captureTargetClosed', 'obsWindowBindingUnavailable', 'obsWindowTargetMismatch',
    'sharedTextureGpuStalled', 'sharedTextureReleaseFailed'];
  await writeFile(path, [...codes, 'private-code'].map(code => JSON.stringify({ time,
    stage: code === 'captureTargetClosed' ? 'screenTargetClosed' : 'screenVideoStartFailed',
    code, message: 'private-window-title-and-path' })).join('\n'));
  const events = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.deepEqual(events.slice(0, codes.length).map(entry => entry.code), codes);
  assert.equal(events.find(entry => entry.code === 'captureTargetClosed').stage, 'screenTargetClosed');
  assert.equal(events.at(-1).code, undefined);
  assert.doesNotMatch(JSON.stringify(events), /private-code|private-window/);
});

test('纹理交付故障只导出页面与窗口状态，不导出 URL、标题或异常正文', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-transfer-diagnostics-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl');
  const time = new Date().toISOString();
  await writeFile(path, JSON.stringify({ time, stage: 'sendTexture', code: 'sharedTextureTransferTimedOut',
    rendererAlive: true, rendererLoading: false, backgroundThrottling: false, windowMinimized: true,
    windowVisible: false, importedCount: 2, pendingReleaseCount: 1,
    url: 'private-url', title: 'private-title', message: 'private-error' }));
  assert.deepEqual(await readDiagnosticEvents(path, 0, Date.parse(time)), [{ time, stage: 'sendTexture',
    hresults: [], code: 'sharedTextureTransferTimedOut', rendererAlive: true, rendererLoading: false,
    backgroundThrottling: false, windowMinimized: true, windowVisible: false, importedCount: 2, pendingReleaseCount: 1 }]);
});

test('慢纹理只导出各阶段非负耗时，不包含传输标识和原始时间戳', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-transfer-diagnostics-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl');
  const event = { time: new Date().toISOString(), stage: 'screenTextureDelayed', durationMs: 1500,
    rendererQueueMs: 1498, rendererCopyMs: 2, rendererReleaseMs: 0 };
  await writeFile(path, JSON.stringify({ ...event, mainAckMs: -1, transferId: 'private-id', receivedAt: Date.now() }));
  assert.deepEqual(await readDiagnosticEvents(path, 0, Date.now()), [{ ...event, hresults: [] }]);
});

test('快照保存失败只导出固定的存储错误，不导出路径或未知错误正文', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-storage-diagnostics-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl');
  const time = new Date().toISOString();
  await writeFile(path, ['ENOSPC', 'private-path'].map(storageError =>
    JSON.stringify({ time, stage: 'diagnosticSnapshotFailed', storageError, message: 'private-path' })).join('\n'));
  const events = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.equal(events[0].storageError, 'ENOSPC');
  assert.equal(events[1].storageError, undefined);
  assert.doesNotMatch(JSON.stringify(events), /private-path/);
});

test('分进程内存复用校验后的句柄，进程退出释放，不导出PID或路径，不重复计算原生工作集', () => {
  const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null });
  let opens = 0, releases = 0, reads = 0;
  const collect = createProcessMetricsReader((pid, path) => {
    assert.equal(pid, 123); assert.equal(path, 'owned.exe'); opens++;
    return { readMetrics: () => { reads++; return { workingSetBytes: 4 * 1024 ** 2, privateCommitBytes: 8 * 1024 ** 2 }; },
      release: () => { releases++; } };
  });
  const metrics = [{ type: 'GPU', pid: 999, memory: { workingSetSize: 2048, privateBytes: 1024 }, cpu: { percentCPUUsage: 2.1 } }];
  const helpers = [{ role: 'obs', children: [child], executablePath: 'owned.exe' }, { role: 'media', children: [] }];
  const first = collect(metrics, helpers, true);
  const memoryOnly = value => ({ cpuPercent: value.cpuPercent, memoryMb: value.memoryMb, entries: value.entries.map(({ role, state, workingSetMiB, privateCommitMiB }) => ({ role, state, workingSetMiB, privateCommitMiB })) });
  assert.deepEqual(memoryOnly(first), { cpuPercent: 2.1, memoryMb: 2, entries: [
    { role: 'electron-GPU', state: 'running', workingSetMiB: 2, privateCommitMiB: 1 },
    { role: 'obs', state: 'running', workingSetMiB: 4, privateCommitMiB: 8 },
    { role: 'media', state: 'stopped', workingSetMiB: null, privateCommitMiB: null },
  ] });
  collect(metrics, helpers, true);
  assert.equal(opens, 1); assert.equal(reads, 2);
  child.exitCode = 0; child.emit('close');
  assert.equal(releases, 1);
  assert.equal(collect(metrics, helpers, true).entries[1].state, 'stopped');
  assert.equal(opens, 1);
  assert.ok(!JSON.stringify(first).includes('pid'));
  assert.ok(!JSON.stringify(first).includes('owned.exe'));
});

test('原生读取失败和平台不支持均为不可用，不伪报未运行或零内存，不会启动进程', () => {
  let opens = 0;
  const collect = createProcessMetricsReader(() => { opens++; throw new Error('identity mismatch'); });
  const helpers = [{ role: 'activity', children: [Object.assign(new EventEmitter(), { pid: 12 })], executablePath: 'activity.exe' }];
  const result = collect([], helpers, true);
  assert.equal(result.entries[0].state, 'unavailable');
  assert.equal(result.entries[0].cpuCorePercent, null);
  assert.equal(result.clientCpuMachinePercent, null);
  collect([], helpers, false);
  assert.equal(opens, 1);
  const invalid = createProcessMetricsReader(() => ({ readMetrics: () => ({ workingSetBytes: NaN, privateCommitBytes: -1 }), release() {} }));
  assert.equal(invalid([], helpers, true).entries[0].state, 'unavailable');
});

test('单客户端CPU按统一计数归一，首样本、重启和缺失不伪报零，I/O只表示进程传输', () => {
  let time = 0, cpuSeconds = 1, ioWriteBytes = 100;
  const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null });
  const collect = createProcessMetricsReader(() => ({ readMetrics: () => ({ workingSetBytes: 1024, privateCommitBytes: 2048,
    cpuSeconds, ioReadBytes: 50, ioWriteBytes }), release() {} }), { now: () => time, logicalProcessors: 8 });
  const electron = { type: 'Tab', pid: 1, creationTime: 10, cpu: { cumulativeCPUUsage: 2 } };
  const helpers = [{ role: 'obs', children: [child, child], executablePath: 'owned.exe' }];
  assert.equal(collect([electron], helpers, true).clientCpuMachinePercent, null);
  time = 2000; cpuSeconds = 2; ioWriteBytes = 1100; electron.cpu.cumulativeCPUUsage = 3;
  const sample = collect([electron], helpers, true);
  assert.equal(sample.entries.length, 2);
  assert.equal(sample.clientCpuCorePercent, 100);
  assert.equal(sample.clientCpuMachinePercent, 12.5);
  assert.equal(sample.entries[1].ioWriteBytesPerSecond, 500);
  time = 4000; cpuSeconds = 0;
  assert.equal(collect([electron], helpers, true).clientCpuMachinePercent, null);
  time = 6000; cpuSeconds = 1; electron.creationTime = 20;
  assert.equal(collect([electron], helpers, true).entries[0].cpuCorePercent, null);
  time = 8000; cpuSeconds = undefined;
  assert.equal(collect([electron], helpers, true).clientCpuMachinePercent, null);
  child.emit('close');
});

test('诊断IPC只读取现存的四类子进程，不接受页面指定PID和不可信来源', () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.handle('diagnostics:process-metrics'");
  const end = main.indexOf("ipcMain.handle('diagnostics:checkpoint'", start);
  let handler, captured;
  let clock = 0;
  const slowCalls = [];
  const scope = {
    performance: { now: () => clock },
    writeMediaDiagnostic: entry => slowCalls.push({ ...entry }),
    ipcMain: { handle: (_name, callback) => { handler = callback; } }, trustedSender: (event) => event.trusted,
    app: { getAppMetrics: () => ['electron'] }, obsCaptureHost: { state: { child: 'obs-child' } },
    applicationHost: { state: { child: 'music-child' } },
    obsHostSettings: { executablePath: 'obs.exe' }, obsAudioHost: { state: { child: 'audio-child' } },
    obsAudioSettings: { executablePath: 'audio.exe' }, mediaHelper: { children: new Set([{ child: 'media-child' }]) },
    mediaHelperPath: () => 'media.exe', activityMonitor: { diagnosticProcesses: () => ['activity-child'] },
    activityHelperPath: () => 'activity.exe', process: { platform: 'win32' },
    readProcessMetrics: (...args) => { captured = JSON.parse(JSON.stringify(args)); return 'result'; },
  };
  runInNewContext(main.slice(main.indexOf('function measureMainSync('), main.indexOf('const readProcessMetrics =')), scope);
  runInNewContext(main.slice(start, end), scope);
  assert.throws(() => handler({ trusted: false }, 12345), /无效/);
  assert.equal(handler({ trusted: true }, 12345), 'result');
  assert.deepEqual(captured, [['electron'], [
    { role: 'obs', children: ['obs-child', 'music-child'], executablePath: 'obs.exe' },
    { role: 'obs-audio', children: ['audio-child'], executablePath: 'audio.exe' },
    { role: 'media', children: ['media-child'], executablePath: 'media.exe' },
    { role: 'activity', children: ['activity-child'], executablePath: 'activity.exe' },
  ], true]);
  assert.deepEqual(slowCalls, []);
  scope.app.getAppMetrics = () => { clock += 6_690; return ['private-process']; };
  scope.readProcessMetrics = () => { clock += 1_000; throw new Error('private-error'); };
  assert.throws(() => handler({ trusted: true }), /private-error/);
  assert.deepEqual(slowCalls, [
    { stage: 'electronMetricsDelayed', durationMs: 6690 },
    { stage: 'processMetricsDelayed', durationMs: 1000 },
  ]);
});

test('启动计时只接受当前可信采集会话和固定阶段，每阶段只记录一次', () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.on('media:screen-share-startup'");
  const end = main.indexOf("ipcMain.handle('media:native-video:stop'", start);
  assert.ok(start >= 0 && end > start);
  let handler;
  const entries = [];
  const state = { closing: false, nativeVideo: { current: { sessionId: 'current', starting: false, stopping: false } },
    trustedSender: event => event.trusted, writeMediaDiagnostic: async entry => entries.push(entry),
    ipcMain: { on: (_name, callback) => { handler = callback; } } };
  runInNewContext(main.slice(start, end), state);
  const send = (sessionId = 'current', stage = 'screenVideoFirstFrame', duration = 551.7, trusted = true, audioTiming) =>
    handler({ trusted }, sessionId, stage, duration, audioTiming);
  send('old');
  send('current', 'arbitraryLog');
  send('current', 'screenVideoFirstFrame', 10, false);
  for (const duration of [-1, Infinity, NaN, 300001, '500', {}]) send('current', 'screenVideoFirstFrame', duration);
  state.nativeVideo.current.starting = true;
  send();
  state.nativeVideo.current.starting = false;
  state.nativeVideo.current.stopping = true;
  send();
  state.nativeVideo.current.stopping = false;
  state.closing = true;
  send();
  assert.equal(entries.length, 0);
  state.closing = false;
  send();
  send('current', 'screenVideoFirstFrame', 999);
  send('current', 'screenVideoPublished', 630.2);
  const audioTiming = { outcome: 'published', phase: 'publish', pluginLoadMs: 12.4, captureReadyMs: 340,
    graphReadyMs: 20, publishMs: 50, windowTitle: 'private-window' };
  send('current', 'screenAudioReady', 2120.4);
  send('current', 'screenAudioStartup', 500);
  send('current', 'screenAudioStartup', 500, true, { ...audioTiming, outcome: 'unknown' });
  for (const value of [NaN, -1, Infinity, 300001, '5']) {
    send('current', 'screenAudioStartup', 500, true, { ...audioTiming, graphReadyMs: value });
  }
  send('current', 'screenAudioStartup', 500.4, true, audioTiming);
  send('current', 'screenAudioStartup', 700, true, { outcome: 'failed', phase: 'capture' });
  assert.deepEqual(JSON.parse(JSON.stringify(entries)), [
    { stage: 'screenVideoFirstFrame', durationMs: 552 },
    { stage: 'screenVideoPublished', durationMs: 630 },
    { stage: 'screenAudioStartup', durationMs: 500, outcome: 'published', phase: 'publish',
      pluginLoadMs: 12, captureReadyMs: 340, graphReadyMs: 20, publishMs: 50 },
  ]);
  state.nativeVideo.current = { sessionId: 'next', starting: false, stopping: false };
  send();
  send('next');
  assert.equal(entries.length, 4);
  assert.doesNotMatch(JSON.stringify(entries), /current|next|sessionId|private-window|windowTitle/);
  send('next', 'screenAudioStartup', 100, true, { outcome: 'failed', phase: 'graph', pluginLoadMs: 0, captureReadyMs: 10 });
  assert.deepEqual(JSON.parse(JSON.stringify(entries.at(-1))), { stage: 'screenAudioStartup', durationMs: 100,
    outcome: 'failed', phase: 'graph', pluginLoadMs: 0, captureReadyMs: 10 });
  const beforeFailure = entries.length;
  send('old', 'screenVideoStartupFailed', 100, true, { code: 'nativeVideoFirstFrameTimeout' });
  send('next', 'screenVideoStartupFailed', 100, true, { code: 'private-body' });
  assert.equal(entries.length, beforeFailure);
  send('next', 'screenVideoStartupFailed', 100, true, { code: 'nativeVideoFirstFrameTimeout', message: 'private-body' });
  send('next', 'screenVideoStartupFailed', 200, true, { code: 'nativeVideoFirstFrameTimeout' });
  assert.equal(entries.length, beforeFailure + 1);
  assert.deepEqual(JSON.parse(JSON.stringify(entries.at(-1))), { stage: 'screenVideoStartupFailed',
    durationMs: 100, code: 'nativeVideoFirstFrameTimeout' });
  handler({ trusted: true }, 'next', 'screenVideoRuntimeFailed', undefined, { code: 'private-body' });
  handler({ trusted: true }, 'next', 'screenVideoRuntimeFailed', undefined, { code: 'nativeVideoTrackWriteFailed', message: 'private-body' });
  handler({ trusted: true }, 'next', 'screenVideoRuntimeFailed', undefined, { code: 'nativeVideoTrackWriteFailed' });
  assert.equal(entries.length, beforeFailure + 2);
  assert.deepEqual(JSON.parse(JSON.stringify(entries.at(-1))), { stage: 'screenVideoRuntimeFailed', code: 'nativeVideoTrackWriteFailed' });
});

test('preload 的启动计时只转发固定 IPC，不向页面开放任意日志通道', () => {
  let desktop;
  const calls = [];
  runInNewContext(readFileSync(join(__dirname, 'preload.cjs'), 'utf8'), {
    process: { platform: 'win32' },
    require: () => ({ contextBridge: { exposeInMainWorld: (name, value) => {
      if (name === 'lycanDesktop') desktop = value;
    } }, ipcRenderer: { on() {}, send: (...args) => calls.push(args) } }),
  });
  desktop.recordScreenShareStartupTiming('capture', 'screenVideoPublished', 630);
  const timing = { outcome: 'failed', phase: 'capture' };
  desktop.recordScreenShareStartupTiming('capture', 'screenAudioStartup', 400, timing);
  assert.deepEqual(calls, [['media:screen-share-startup', 'capture', 'screenVideoPublished', 630, undefined],
    ['media:screen-share-startup', 'capture', 'screenAudioStartup', 400, timing]]);
});

test('启动前桥接或来源失败也记录终止阶段，不泄露来源，并保留失败而不报成功', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.handle('media:native-video:start'");
  const end = main.indexOf("ipcMain.on('media:screen-share-startup'", start);
  let handler;
  const entries = [];
  const failure = new Error('nativeVideoBridgeUnavailable');
  const sandbox = { performance, closing: false, trustedSender: event => event.trusted,
    nativeVideo: { start: async () => { throw failure; } }, writeMediaDiagnostic: async entry => entries.push(entry),
    ipcMain: { handle: (_name, callback) => { handler = callback; } } };
  runInNewContext(main.slice(start, end), sandbox);
  assert.throws(() => handler({ trusted: false }, 'private-window'), /无效/);
  assert.equal(entries.length, 0);
  await assert.rejects(handler({ trusted: true }, 'private-window'), error => error === failure);
  assert.equal(entries[0].stage, 'screenVideoStartFailed');
  assert.equal(entries[0].code, 'nativeVideoBridgeUnavailable');
  assert.doesNotMatch(JSON.stringify(entries), /private-window/);
});

test('声音启动只导出固定摘要字段，缺失阶段不补零，不泄露附加正文', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lycansync-audio-startup-'));
  try {
    const path = join(directory, 'error.log');
    const time = '2026-10-20T00:00:01.000Z';
    const base = { time, stage: 'screenAudioStartup', durationMs: 500, outcome: 'failed', phase: 'graph',
      pluginLoadMs: 12, captureReadyMs: 340, graphReadyMs: -1, publishMs: 'not measured',
      title: 'private-window', error: 'private-message' };
    await writeFile(path, JSON.stringify(base));
    assert.deepEqual(await readDiagnosticEvents(path, 0, Date.parse(time)), [{ time, stage: 'screenAudioStartup',
      durationMs: 500, hresults: [], outcome: 'failed', phase: 'graph', pluginLoadMs: 12, captureReadyMs: 340 }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('信令握手与校验只记录主窗口的网络错误或 HTTP 失败状态', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lycansync-voice-signal-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl');
  const write = createMediaDiagnostics(path);
  let failed, completed;
  observeVoiceSignalFailures({ id: 3, session: { webRequest: {
    onErrorOccurred: (_filter, listener) => { failed = listener; },
    onCompleted: (_filter, listener) => { completed = listener; },
  } } }, write);
  const socket = { method: 'GET', webContentsId: 3, url: 'wss://private-host/rtc/v1?access_token=private-token' };
  const validate = { ...socket, url: 'https://private-host/rtc/validate?access_token=private-token' };
  failed({ ...socket, error: 'net::ERR_CONNECTION_TIMED_OUT' });
  completed({ ...validate, statusCode: 403 });
  completed({ ...validate, statusCode: 200 });
  failed({ ...socket, error: 'private-message' });
  failed({ ...socket, webContentsId: 5, error: 'net::ERR_FAILED' });
  failed({ ...validate, url: 'https://private-host/api/rtc/token', error: 'net::ERR_FAILED' });
  await write.flush();
  const raw = await readFile(path, 'utf8');
  assert.doesNotMatch(raw, /private-|access_token/);
  const events = await readDiagnosticEvents(path, 0, Date.now());
  assert.deepEqual(events.map(({ time, hresults, ...event }) => event), [
    { stage: 'voiceSignalRequestFailed', requestKind: 'websocket', networkError: 'net::ERR_CONNECTION_TIMED_OUT' },
    { stage: 'voiceSignalRequestFailed', requestKind: 'validate', httpStatus: 403 },
  ]);
});

test('开关麦摘要仅保留状态和有效耗时，关麦不附带开麦字段', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.on('media:microphone-timing'");
  const entries = [];
  let receive;
  runInNewContext(main.slice(start, main.indexOf("ipcMain.on('media:voice-join-timing'", start)), {
    closing: false, trustedSender: event => event.trusted,
    ipcMain: { on: (_channel, listener) => { receive = listener; } },
    writeMediaDiagnostic: entry => entries.push(entry),
  });
  const timing = { durationMs: 357, microphoneEnabled: true, captureMs: 120, publishMs: 230 };
  receive({ trusted: false }, timing);
  receive({ trusted: true }, { ...timing, publishMs: NaN });
  receive({ trusted: true }, { ...timing, deviceId: 'ignored' });
  receive({ trusted: true }, { ...timing, durationMs: 27, microphoneEnabled: false });
  assert.deepEqual(JSON.parse(JSON.stringify(entries)), [
    { stage: 'microphoneChangeReady', ...timing },
    { stage: 'microphoneChangeReady', durationMs: 27, microphoneEnabled: false },
  ]);
});

test('语音入房摘要校验阶段耗时并保留关麦状态，不记录附加字段', async () => {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("ipcMain.on('media:voice-join-timing'");
  const end = main.indexOf("ipcMain.on('window:minimize'", start);
  const entries = [];
  let receive;
  runInNewContext(main.slice(start, end), {
    closing: false, trustedSender: event => event.trusted,
    ipcMain: { on: (_channel, listener) => { receive = listener; } },
    writeMediaDiagnostic: entry => entries.push(entry),
  });
  const timing = { durationMs: 901, preflightMs: 20, tokenMs: 111, connectMs: 450, roomReadyMs: 590,
    microphoneMs: 305, listeningMs: 37, microphoneEnabled: false };
  receive({ trusted: false }, timing);
  receive({ trusted: true }, { ...timing, connectMs: -1 });
  receive({ trusted: true }, { ...timing, token: 'private-token' });
  assert.deepEqual(JSON.parse(JSON.stringify(entries)), [{ stage: 'voiceJoinReady', ...timing }]);

  const directory = await mkdtemp(join(tmpdir(), 'lycansync-voice-join-'));
  try {
    const path = join(directory, 'voice.log');
    const time = '2026-11-05T00:00:01.000Z';
    await writeFile(path, JSON.stringify({ time, ...entries[0], token: 'private-token' }));
    assert.deepEqual(await readDiagnosticEvents(path, 0, Date.parse(time)), [
      { time, stage: 'voiceJoinReady', hresults: [], ...timing },
    ]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('故障日志串行写入并轮转，保留最近一份历史', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lycansync-diagnostics-'));
  try {
    const path = join(directory, 'nested', 'screen-share-error.log');
    const write = createMediaDiagnostics(path, 200);
    await Promise.all([write({ stage: 'first', message: 'a'.repeat(80) }),
      write({ stage: 'second', message: 'b'.repeat(80) }),
      write({ stage: 'third', message: 'c'.repeat(80) })]);
    assert.equal(JSON.parse(await readFile(path, 'utf8')).stage, 'third');
    assert.equal(JSON.parse(await readFile(`${path}.previous`, 'utf8')).stage, 'second');
  } finally {
    // 写入已全部等待；Windows 删除临时目录仍可能短暂返回 ENOTEMPTY，有限重试后继续报错。
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('重复宿主警告合并计数，不新增定时器，导出前刷新且不吞掉不同错误', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lycansync-dedup-'));
  try {
    const path = join(directory, 'error.log');
    const write = createMediaDiagnostics(path);
    await Promise.all(Array.from({ length: 50 }, () => write({ stage: 'obsCaptureHostStderr', message: 'same warning' })));
    await write({ stage: 'obsCaptureHostStderr', message: 'different warning' });
    await write({ stage: 'screenVideoStartupFailed', code: 'nativeVideoFirstFrameTimeout' });
    await write.flush();
    const entries = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(entries.length, 4);
    assert.equal(entries.at(-1).repeatCount, 49);
    assert.ok(entries.some(entry => entry.code === 'nativeVideoFirstFrameTimeout'));
    const exported = await readDiagnosticEvents(path, 0, Date.now());
    assert.ok(exported.some(entry => entry.repeatCount === 49));
    assert.ok(exported.some(entry => entry.code === 'nativeVideoFirstFrameTimeout'));
    assert.doesNotMatch(JSON.stringify(exported), /same warning|different warning/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('自动启动与共享事件导出保留有效字段，附加正文和未知错误不进入报告', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lycansync-events-'));
  try {
    const path = join(directory, 'error.log');
    const write = createMediaDiagnostics(path);
    await write({ stage: 'applicationReady', appVersion: '0.1.10', electronVersion: '44.2.0', osVersion: '10.0.19045',
      platform: 'win32', arch: 'x64', account: 'private-account', durationMs: 88, processUptimeMs: 4212 });
    await write({ stage: 'screenVideoStartRequested', sourceKind: 'window', width: 1920, height: 1080, maxFps: 60,
      title: 'private-window', sessionId: 'private-session', processUptimeMs: 9999 });
    await write({ stage: 'screenVideoStopFailed', code: 'private-secret', message: 'private-message' });
    for (const stage of ['rendererReady', 'loginDataReady', 'loginReady']) await write({ stage, processUptimeMs: 5000 });
    for (const processUptimeMs of [-1, 1.5, 'private-uptime', null, Number.MAX_SAFE_INTEGER + 1]) {
      await write({ stage: 'loginReady', processUptimeMs });
    }
    await write({ stage: 'loginOptions', durationMs: 15000, outcome: 'timeout', trigger: 'startup' });
    await write({ stage: 'loginSession', durationMs: 56, outcome: 'success', trigger: 'retry' });
    await write({ stage: 'loginOptions', outcome: 'private', trigger: 'private' });
    await write({ stage: 'loginProxyFailure', requestKind: 'options', outcome: 'networkError', networkError: 'net::ERR_NAME_NOT_RESOLVED' });
    await write({ stage: 'loginProxyFailure', requestKind: 'private', outcome: 'private', networkError: 'net::ERR_FAILED private' });
    await write({ stage: 'updateCheck', durationMs: 10001, outcome: 'timeout' });
    await write({ stage: 'updateCheck', outcome: 'networkError', networkError: 'net::ERR_CONNECTION_RESET' });
    await write({ stage: 'updateCheck', outcome: 'httpError', httpStatus: 503, message: 'private' });
    await write({ stage: 'updateCheck', outcome: 'private', networkError: 'private', httpStatus: 600 });
    const events = await readDiagnosticEvents(path, 0, Date.now());
    assert.equal(events[0].appVersion, '0.1.10');
    assert.equal(events[0].durationMs, 88);
    assert.equal(events[0].processUptimeMs, 4212);
    assert.equal(events[1].width, 1920);
    assert.equal(events[1].sourceKind, 'window');
    assert.equal(events[1].processUptimeMs, undefined);
    assert.equal(events[2].code, undefined);
    assert.ok(events.slice(3, 6).every(event => event.processUptimeMs === 5000));
    assert.ok(events.slice(6).every(event => event.processUptimeMs === undefined));
    assert.deepEqual(events.filter(e => e.trigger).map(e => [e.stage, e.outcome, e.trigger]), [
      ['loginOptions', 'timeout', 'startup'], ['loginSession', 'success', 'retry'],
    ]);
    assert.deepEqual(events.filter(e => e.stage === 'loginProxyFailure').map(e => [e.requestKind, e.outcome, e.networkError]), [
      ['options', 'networkError', 'net::ERR_NAME_NOT_RESOLVED'], [undefined, undefined, undefined],
    ]);
    assert.deepEqual(events.slice(-4).map(e => [e.outcome, e.durationMs, e.networkError, e.httpStatus]), [
      ['timeout', 10001, undefined, undefined], ['networkError', undefined, 'net::ERR_CONNECTION_RESET', undefined],
      ['httpError', undefined, undefined, 503], [undefined, undefined, undefined, undefined],
    ]);
    assert.doesNotMatch(JSON.stringify(events), /private/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('报告日志只保留时间/阶段/HRESULT，忽略坏行并限制数量与时间范围', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lycansync-report-'));
  try {
    const path = join(directory, 'error.log');
    const time = '2026-10-15T00:00:01.000Z';
    const entry = { time, stage: 'helperStderr', message: 'private-user https://server/#token=secret C:\\private 0x80070005',
      sessionId: 'private-session', durationMs: 3 };
    await writeFile(path, ['null', 'invalid-json', ...Array(250).fill(JSON.stringify(entry)),
      JSON.stringify({ ...entry, time: '2026-10-14T00:00:00Z' })].join('\n'));
    const events = await readDiagnosticEvents(path, Date.parse('2026-10-15T00:00:00Z'), Date.parse('2026-10-15T00:00:02Z'));
    assert.equal(events.length, 200);
    assert.deepEqual(events[0], { time, stage: 'helperStderr', hresults: ['0x80070005'], durationMs: 3 });
    assert.doesNotMatch(JSON.stringify(events), /secret|private|token|server/);
    assert.deepEqual(await readDiagnosticEvents(join(directory, 'missing'), 0, Date.now()), []);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

function exportFixture() {
  const main = readFileSync(join(__dirname, 'main.cjs'), 'utf8');
  const start = main.indexOf("async function prepareDiagnosticReport(");
  const end = main.indexOf("ipcMain.handle('presence:system-idle-state'", start);
  assert.ok(start >= 0 && end > start);
  let exportReport;
  const calls = { read: 0, dialog: 0, writes: [], ranges: [], flushed: 0, exportDirectory: null, dialogOptions: null };
  const state = { closing: false, sessionRevision: 0, diagnosticExportPending: false, trustedSender: () => true, compactSavedSamples, parseDiagnosticReport,
    backend: { origin: 'https://one.test' }, diagnosticScope, withoutMemberDetails,
    saveDirectories: { exportDirectory: async () => join('/private', 'exports') },
    diagnosticStartedAt: Date.parse('2026-10-14T00:00:00Z'), writeMediaDiagnostic: { flush: async () => { calls.flushed++; } },
    savedDiagnosticReports: { all: async () => ({ reports: {}, unavailable: [] }) },
    Buffer, JSON, Date, Error, resolve: join, mainWindow: {}, process: { versions: { electron: 'test' }, platform: 'win32', arch: 'x64' },
    osRelease: () => 'test-os', app: { getPath: () => '/private', getVersion: () => 'test-version', getGPUFeatureStatus: () => ({ video_encode: 'enabled' }) },
    readDiagnosticEvents: async (_path, start, end) => {
      calls.read++; calls.ranges.push([start, end]); assert.ok(calls.flushed >= calls.read);
      return [{ stage: 'test' }];
    },
    mkdir: async directory => { calls.exportDirectory = directory; },
    dialog: { showSaveDialog: async (_window, options) => {
      calls.dialog++; calls.dialogOptions = options; return { canceled: false, filePath: '/selected/report.json' };
    } },
    writeFile: async (...args) => { calls.writes.push(args); },
    ipcMain: { on() {}, handle: (name, callback) => { if (name === 'diagnostics:export') exportReport = callback; } },
  };
  runInNewContext(main.slice(start, end), state);
  const text = JSON.stringify({ kind: 'lycansync-diagnostics', schemaVersion: 15,
    startedAt: '2026-10-15T00:00:00Z', endedAt: '2026-10-15T00:00:01Z', samples: [] });
  return { state, calls, text, exportReport: (...args) => exportReport(...args) };
}

test('诊断导出仅允许可信页面，验证格式并通过用户选址写入，不泄露系统路径', async () => {
  const { state, calls, text, exportReport } = exportFixture();
  state.trustedSender = () => false;
  await assert.rejects(exportReport({}, text), /不能导出/);
  assert.equal(calls.read, 0);
  state.trustedSender = () => true;
  await assert.rejects(exportReport({}, '{}'), /无效/);
  await assert.rejects(exportReport({}, text.replace('"schemaVersion":15', '"schemaVersion":8')), /无效/);
  await assert.rejects(exportReport({}, 'x'.repeat(8 * 1024 * 1024 + 1)), /过大/);
  state.saveDirectories.exportDirectory = async () => '/selected';
  await exportReport({}, text);
  assert.equal(calls.writes.length, 1);
  assert.equal(calls.exportDirectory, '/selected');
  assert.equal(calls.writes[0][0], join('/selected', require('node:path').basename(calls.writes[0][0])));
  const report = JSON.parse(calls.writes[0][1]);
  assert.equal(calls.ranges[0][0], state.diagnosticStartedAt);
  assert.ok(calls.ranges[0][1] > Date.parse(report.endedAt));
  assert.equal(Date.parse(report.eventWindow.endedAt), calls.ranges[0][1]);
  assert.equal(report.environment.appVersion, 'test-version');
  assert.equal(report.environment.gpuUtilization, null);
  assert.equal(Object.hasOwn(report.environment, 'helperVersion'), false);
  assert.doesNotMatch(calls.writes[0][1], /\/private|\/selected/);
});

test('读取目录期间关闭后不写入，保存失败后仍可重试', async () => {
  const { state, calls, text, exportReport } = exportFixture();
  state.saveDirectories.exportDirectory = async () => { state.closing = true; return '/selected'; };
  await exportReport({}, text);
  assert.equal(calls.writes.length, 0);
  state.closing = false;
  state.saveDirectories.exportDirectory = async () => '/selected';
  state.writeFile = async () => { throw new Error('disk full'); };
  await assert.rejects(exportReport({}, text), /disk full/);
  assert.equal(state.diagnosticExportPending, false);
  state.writeFile = async (...args) => { calls.writes.push(args); };
  await exportReport({}, text);
  assert.equal(calls.writes.length, 1);
});

test('默认导出目录准备期间关闭窗口，不再弹出迟到的保存对话框', async () => {
  const { state, calls, text, exportReport } = exportFixture();
  state.mkdir = async () => { state.closing = true; };
  await exportReport({}, text);
  assert.equal(calls.dialog, 0);
  assert.equal(calls.writes.length, 0);
});

test('管道故障导出固定阶段与系统错误，不将原始正文或非法值写入报告', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-voice-pipe-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl'), time = new Date().toISOString();
  await writeFile(path, [
    { stage: 'microphoneSourceFailed', code: 'microphoneCapturePipeFailed', pipePhase: 'writeWait', win32Error: 258,
      hostDroppedChunks: 73, stopRequested: true, device: 'private-device', message: 'private-message' },
    { stage: 'microphoneSourceFailed', code: 'microphoneCapturePipeFailed', pipePhase: 'private-path', win32Error: 5 },
    { stage: 'microphoneSourceFailed', code: 'microphoneCapturePipeFailed', pipePhase: 'open', win32Error: -1 },
    { stage: 'microphoneSourceFailed', code: 'microphoneDeviceUnavailable', pipePhase: 'write', win32Error: 5 },
    { stage: 'microphonePipeReadResumed', maxPipeReadGapMs: 1240, lastMainStallMs: 970, workletDroppedChunks: -1,
      mainStallWindowMs: 1220, mainStallThreadCpuMs: 24,
      mainDroppedChunks: 4, raw: 'private-audio' },
    { stage: 'microphoneStopFailed', hostReady: false, stopAcknowledged: false, stopRequestedAfterMs: 410,
      forceAfterMs: 4000, sinceExitMs: -1, stopSource: 'microphoneShortcut' },
    { stage: 'microphoneHostExited', hostReady: 'private-value', sinceExitMs: 2060, durationMs: 6081, stopSource: 'hostFailure' },
    { stage: 'microphoneCaptureFailed', code: 'microphoneWorkletClosed' },
    { stage: 'microphoneHostExited', stopSource: 'private-key' },
  ].map(entry => JSON.stringify({ time, ...entry })).join('\n'));
  const events = await readDiagnosticEvents(path, 0, Date.parse(time));
  assert.equal(events[0].pipePhase, 'writeWait'); assert.equal(events[0].win32Error, 258);
  assert.equal(events[1].pipePhase, undefined); assert.equal(events[1].win32Error, undefined);
  assert.equal(events[2].pipePhase, 'open'); assert.equal(events[2].win32Error, undefined);
  assert.equal(events[3].pipePhase, undefined); assert.equal(events[3].win32Error, undefined);
  assert.equal(events[0].hostDroppedChunks, 73);
  assert.equal(events[4].maxPipeReadGapMs, 1240); assert.equal(events[4].lastMainStallMs, 970);
  assert.equal(events[4].mainStallWindowMs, 1220); assert.equal(events[4].mainStallThreadCpuMs, 24);
  assert.equal(events[4].mainDroppedChunks, 4); assert.equal(events[4].workletDroppedChunks, undefined);
  assert.equal(events[0].stopRequested, true);
  assert.equal(events[5].hostReady, false); assert.equal(events[5].stopAcknowledged, false);
  assert.equal(events[5].stopRequestedAfterMs, 410); assert.equal(events[5].forceAfterMs, 4000);
  assert.equal(events[5].sinceExitMs, undefined);
  assert.equal(events[6].sinceExitMs, 2060); assert.equal(events[6].durationMs, 6081);
  assert.equal(events[7].code, 'microphoneWorkletClosed');
  assert.equal(events[5].stopSource, 'microphoneShortcut');
  assert.equal(events[6].stopSource, 'hostFailure');
  assert.equal(events[8].stopSource, undefined);
  assert.doesNotMatch(JSON.stringify(events), /private-/);
});

test('覆盖层诊断导出保留来源、排除捕获与启用布尔值，不导出笔迹或附加内容', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lycan-overlay-diagnostics-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'events.jsonl'), time = new Date().toISOString();
  await writeFile(path, [
    { stage: 'annotationOverlayCreated', sourceKind: 'monitor', captureExcluded: false, paths: 'private-paths', sessionId: 'private-session' },
    { stage: 'annotationOverlayShown', sourceKind: 'window', captureExcluded: false, title: 'private-title' },
    { stage: 'annotationOverlayHidden', sourceKind: 'monitor', captureExcluded: false },
    { stage: 'annotationOverlayDestroyed', sourceKind: 'window', captureExcluded: false },
    { stage: 'annotationOverlayShown', sourceKind: 'private-kind', captureExcluded: 'false' },
    { stage: 'voiceOverlayCreated', editing: false, captureExcluded: true, enabled: true, members: 'private-members' },
    { stage: 'voiceOverlayConfigured', enabled: false, captureExcluded: false, mode: 'all', scale: 100, name: 'private-name' },
  ].map(entry => JSON.stringify({ time, ...entry })).join('\n'));
  const events = await readDiagnosticEvents(path, 0, Date.parse(time));
  const fields = events.map(({ time: _time, hresults, ...event }) => event);
  assert.deepEqual(fields, [
    { stage: 'annotationOverlayCreated', sourceKind: 'monitor', captureExcluded: false },
    { stage: 'annotationOverlayShown', sourceKind: 'window', captureExcluded: false },
    { stage: 'annotationOverlayHidden', sourceKind: 'monitor', captureExcluded: false },
    { stage: 'annotationOverlayDestroyed', sourceKind: 'window', captureExcluded: false },
    { stage: 'annotationOverlayShown' },
    { stage: 'voiceOverlayCreated', captureExcluded: true, enabled: true },
    { stage: 'voiceOverlayConfigured', captureExcluded: false, enabled: false },
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});
