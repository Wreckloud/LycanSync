import { effectScope, shallowRef } from 'vue';
import { DisconnectReason, Track, type Participant, type Room } from 'livekit-client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MediaDiagnosticsSnapshot } from './mediaDiagnostics';
import { diagnosticReportSample, useDiagnosticReport } from './useDiagnosticReport';
import { readAudioQuality } from './audioQuality';
import type { CustomScreenShareQuality } from '../rtc/screenShareQuality';

const { collect, yieldSerialization } = vi.hoisted(() => ({ collect: vi.fn(), yieldSerialization: vi.fn<() => Promise<void>>() }));
vi.mock('./mediaDiagnostics', () => ({ createMediaDiagnosticsSampler: () => ({ collect }) }));
vi.mock('./serializeDiagnosticReport', async importOriginal => {
  const actual = await importOriginal<typeof import('./serializeDiagnosticReport')>();
  return { serializeDiagnosticReport: (report: Parameters<typeof actual.serializeDiagnosticReport>[0]) =>
    actual.serializeDiagnosticReport(report, yieldSerialization) };
});
const scopes: ReturnType<typeof effectScope>[] = [];
function snapshot(): MediaDiagnosticsSnapshot {
  return { time: new Date().toISOString(), pageVisible: true, participantCount: 1, omittedParticipants: 0,
    remoteParticipantCount: 0, roomState: 'connected', dynacast: true,
    nativeInterval: null, obsRenderInterval: null,
    streams: [{ identity: 'private-user-id', name: '私人昵称', direction: '发送', target: null,
      nativeInput: null, subscription: { subscribed: null, enabled: null, muted: false },
      sourceFrames: 200, sourceFps: 59, sourceIntervalMs: 2000, playbackFrames: null,
      playbackFps: null, playbackIntervalMs: null, playbackDrops: null,
      nativeInputInterval: { elapsedMs: 2000, receivedFrames: 200, submittedFrames: 150,
        backpressureDroppedFrames: 50, receivedFps: 100, submittedFps: 75, backpressureDropRate: 25 },
      sessionKey: null, viewing: null, layers: [{ id: 'private-track-id', active: true, size: '1920×1080', frameCount: 180,
        fps: 58, intervalMs: 2000, bitrateKbps: 8000, codec: 'H264', limitation: null, lostPackets: null, encoder: 'testEncoder',
        averageEncodeMs: 2, droppedFrames: null, powerEfficientEncoder: true,
        decoder: null, powerEfficientDecoder: null, averageDecodeMs: null, freezeCount: null, totalFreezeDurationMs: null,
        roundTripMs: 25, transportRoundTripMs: 5, receiverReportedLossPercent: 1.5, feedbackAgeMs: 20,
        receiveLossPercent: null, jitterBufferMs: null }] }],
    audio: [], process: null, native: null, failures: [] };
}
function setup(automaticDefault = false, participants: Participant[] = [],
  voice?: Parameters<typeof useDiagnosticReport>[0]['voice']) {
  const scope = effectScope(); scopes.push(scope);
  const room = shallowRef<Room | null>({} as Room);
  const settings = { quality: 'standard', customQuality: { resolution: 1080, fps: 60 } as CustomScreenShareQuality,
    inputGain: 1, outputVolume: 1, screenShareVolume: 1,
    voiceVolumeBalance: false, lowLatency: true,
    noiseSuppression: true, autoGainControl: true, voiceEnhancement: true, echoCancellation: false,
    viewerCount: 1 };
  const exportDiagnosticReport = vi.fn(async (_text: string) => ({ saved: true }));
  vi.stubGlobal('window', { lycanDesktop: { exportDiagnosticReport } });
  const report = scope.run(() => useDiagnosticReport({ room: () => room.value, participants: () => participants,
    automaticDefault, voice, settings: () => ({ ...settings }) }))!;
  return { scope, room, settings, report, exportDiagnosticReport };
}

it('导出仅包含校验后的共享诊断编号，保留旧报告的可选字段格式', () => {
  const sample = snapshot();
  const share = sample.streams[0];
  share.shareReference = '0123456789abcdef01234567';
  share.sessionKey = 'private-capture-session';
  const exported = diagnosticReportSample(sample, new Map()).streams[0];
  expect(exported.shareReference).toBe(share.shareReference);
  expect(exported).not.toHaveProperty('sessionKey');
  share.shareReference = 'private-track-sid';
  expect(diagnosticReportSample(sample, new Map()).streams[0]).not.toHaveProperty('shareReference');
});

it('仅在完整报告的发送轨保留服务端累计丢包，迟到修正值原样导出', () => {
  const sample = snapshot();
  const stream = sample.streams[0];
  stream.layers[0].receiverReportedLostPackets = -1;
  const exported = () => diagnosticReportSample(sample, new Map()).streams[0].layers[0];
  expect(exported().receiverReportedLostPackets).toBe(-1);
  stream.layers[0].receiverReportedLostPackets = null;
  expect(exported().receiverReportedLostPackets).toBeNull();
  stream.direction = '接收';
  expect(exported()).not.toHaveProperty('receiverReportedLostPackets');
});

it('完整报告仅导出发送层提供的压缩强度和目标码率', () => {
  const sample = snapshot();
  const stream = sample.streams[0];
  const layer = stream.layers[0];
  const exported = () => diagnosticReportSample(sample, new Map()).streams[0].layers[0];
  expect(exported()).not.toHaveProperty('averageEncodeQp');
  layer.averageEncodeQp = 35;
  layer.targetEncodeKbps = 1550;
  expect(exported()).toMatchObject({ averageEncodeQp: 35, targetEncodeKbps: 1550, bitrateKbps: 8000 });
  stream.direction = '接收';
  expect(exported()).not.toHaveProperty('averageEncodeQp');
  expect(exported()).not.toHaveProperty('targetEncodeKbps');
});

it('完整报告对收发两端只导出有效的 H.264 格式编号', () => {
  const sample = snapshot();
  const stream = sample.streams[0];
  const layer = Object.assign(stream.layers[0], { sdpFmtpLine: 'profile-level-id=42001f;packetization-mode=1' });
  const exported = () => diagnosticReportSample(sample, new Map()).streams[0].layers[0];
  expect(exported()).not.toHaveProperty('h264ProfileLevelId');
  layer.h264ProfileLevelId = '42001f';
  expect(exported()).toHaveProperty('h264ProfileLevelId', '42001f');
  stream.direction = '接收';
  expect(exported()).toHaveProperty('h264ProfileLevelId', '42001f');
  expect(exported()).not.toHaveProperty('sdpFmtpLine');
  layer.h264ProfileLevelId = layer.sdpFmtpLine;
  expect(exported()).not.toHaveProperty('h264ProfileLevelId');
  layer.h264ProfileLevelId = '42001f';
  layer.codec = 'VP8';
  expect(exported()).not.toHaveProperty('h264ProfileLevelId');
});

it('完整报告只导出 ICE 协议，不导出候选地址或端口', () => {
  const sample = snapshot();
  const stream = sample.streams[0];
  stream.layers[0] = Object.assign(stream.layers[0], {
    iceProtocol: 'tcp' as const, address: '192.0.2.1', port: 7991,
  });
  const exported = () => diagnosticReportSample(sample, new Map()).streams[0].layers[0];
  expect(exported()).toHaveProperty('iceProtocol', 'tcp');
  expect(exported()).not.toHaveProperty('address');
  expect(exported()).not.toHaveProperty('port');
  stream.layers[0].iceProtocol = undefined;
  expect(exported()).not.toHaveProperty('iceProtocol');
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', { hidden: false });
  const preferences = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => preferences.get(key) ?? null,
    setItem: (key: string, value: string) => { preferences.set(key, value); } });
  collect.mockReset().mockImplementation(async () => snapshot());
  yieldSerialization.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { scopes.splice(0).forEach((scope) => scope.stop()); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('直连和恢复探测分别记录播放状态，切换保留准确时刻和匿名成员，退出后可导出', async () => {
  const identity = 'private-peer';
  const mic = { isSubscribed: true, isMuted: false, isEnabled: false };
  const member = { identity, getTrackPublication: (source: Track.Source) =>
    source === Track.Source.Microphone ? mic : undefined } as Participant;
  const start = Date.now();
  const { room, report, exportDiagnosticReport } = setup(true, [member], () => ({
    state: mic.isEnabled ? 'recovering' : 'direct',
    inbound: { id: 'private-stats-id', address: '192.0.2.10', timestamp: Date.now(),
      packetsReceived: Date.now() === start ? 100 : 190, packetsLost: Date.now() === start ? 0 : 10,
      jitter: 0.018 } as unknown as RTCInboundRtpStreamStats,
  }));
  await vi.advanceTimersByTimeAsync(310);
  const event = { identity, from: 'p2p', to: 'livekit', reason: 'packet-gap', received: 111, lost: 0, packetAgeMs: 310 } as const;
  report.recordVoiceChange(event);
  mic.isEnabled = true;
  await vi.advanceTimersByTimeAsync(1690);
  room.value = null;
  await report.save('');
  const text = exportDiagnosticReport.mock.lastCall![0];
  const result = JSON.parse(text);
  expect(text).not.toMatch(/private-peer|private-stats-id|192\.0\.2\.10/);
  const first = result.samples[0].voice[0];
  expect(first).toMatchObject({ route: 'p2p', p2p: { interval: null, jitterMs: 18 } });
  expect(result.samples[1].voice[0]).toMatchObject({ member: first.member, route: 'livekit', state: 'recovering',
    p2p: { interval: { ms: 2000, received: 90, lost: 10, lossPercent: 10 } } });
  expect(result.voiceEvents).toEqual([{ member: first.member, time: new Date(start + 310).toISOString(),
    from: 'p2p', to: 'livekit', reason: 'packet-gap', received: 111, lost: 0, packetAgeMs: 310 }]);
});

it('停止诊断后不保留新切换，重新手动记录清空旧事件并限制高频切换数量', async () => {
  const { report, exportDiagnosticReport } = setup(false, [], () => ({ state: 'off' }));
  const event = { identity: 'peer', from: 'livekit', to: 'p2p', reason: 'media-ready', received: 12, lost: 1, packetAgeMs: 0 } as const;
  report.start();
  await vi.advanceTimersByTimeAsync(10);
  for (let i = 0; i < 515; i++) report.recordVoiceChange(event);
  await report.stop();
  report.recordVoiceChange(event);
  await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.lastCall![0]);
  expect(result.voiceEvents).toHaveLength(512);
  expect(result.discardedVoiceEvents).toBe(3);
  report.start();
  await vi.advanceTimersByTimeAsync(10);
  await report.save('');
  expect(JSON.parse(exportDiagnosticReport.mock.lastCall![0]).voiceEvents).toEqual([]);
});

it('房间清理后仍能导出 SDK 断开原因，关闭记录和新报告隔离', async () => {
  const { room, report, exportDiagnosticReport } = setup();
  report.start();
  await vi.advanceTimersByTimeAsync(2_000);
  report.recordRoomDisconnect(DisconnectReason.SIGNAL_CLOSE);
  const time = new Date().toISOString();
  room.value = null;
  report.recordRoomDisconnect(DisconnectReason.CLIENT_INITIATED);
  await report.save('');
  expect(JSON.parse(exportDiagnosticReport.mock.lastCall![0]).lastRoomDisconnect).toEqual({ time, reason: 'SIGNAL_CLOSE' });
  room.value = {} as Room;
  report.start();
  await vi.advanceTimersByTimeAsync(2_000);
  await report.save('');
  expect(JSON.parse(exportDiagnosticReport.mock.lastCall![0]).lastRoomDisconnect).toBeNull();
  report.recordRoomDisconnect();
  await report.save('');
  expect(JSON.parse(exportDiagnosticReport.mock.lastCall![0]).lastRoomDisconnect.reason).toBe('UNKNOWN_REASON');
});

function persistenceBridge() {
  const bridge = window.lycanDesktop!;
  bridge.saveDiagnosticSnapshot = vi.fn(async () => 2048);
  bridge.getSavedDiagnosticReport = vi.fn(async () => ({ startedAt: '2026-10-25T00:00:00Z',
    endedAt: '2026-10-25T00:01:00Z', savedAt: '2026-10-25T00:01:00Z', clientVersion: '0.1.18', bytes: 4096 }));
  bridge.clearSavedDiagnosticReports = vi.fn(async () => {});
  return bridge;
}

it('同一次快照写入期间的多个问题标记只补存一次，并保留全部标记', async () => {
  const { report } = setup(true);
  const bridge = persistenceBridge();
  const saves = vi.mocked(bridge.saveDiagnosticSnapshot);
  let finishFirst!: (bytes: number) => void;
  saves.mockReturnValueOnce(new Promise(resolve => { finishFirst = resolve; }));
  await vi.advanceTimersByTimeAsync(0);
  expect(saves).toHaveBeenCalledOnce();
  report.markProblem('audio-breakup');
  report.markProblem('no-audio');
  report.markProblem('other');
  finishFirst(2048);
  await vi.advanceTimersByTimeAsync(0);
  expect(saves).toHaveBeenCalledTimes(2);
  expect(JSON.parse(saves.mock.lastCall![0]).problemMarkers.map((marker: { category: string }) => marker.category))
    .toEqual(['audio-breakup', 'no-audio', 'other']);
});

it('补存启动后记下的新标记在退出时继续保存，清除等待最终写入', async () => {
  const { report } = setup(true);
  const bridge = persistenceBridge();
  const saves = vi.mocked(bridge.saveDiagnosticSnapshot);
  let failActive!: (error: Error) => void;
  saves.mockReturnValueOnce(new Promise((_resolve, reject) => { failActive = reject; }));
  await vi.advanceTimersByTimeAsync(0);
  report.markProblem('audio-breakup');
  let finishQueued!: (bytes: number) => void;
  saves.mockReturnValueOnce(new Promise(resolve => { finishQueued = resolve; }));
  failActive(new Error('disk busy'));
  await vi.advanceTimersByTimeAsync(0);
  expect(saves).toHaveBeenCalledTimes(2);
  expect(report.persistenceError.value).toContain('自动保存失败');
  report.markProblem('no-audio');
  report.beginClose();
  const flushing = report.flush();
  const clearing = report.clearSaved();
  expect(bridge.clearSavedDiagnosticReports).not.toHaveBeenCalled();
  finishQueued(2048);
  await Promise.all([flushing, clearing]);
  expect(saves).toHaveBeenCalledTimes(3);
  expect(JSON.parse(saves.mock.lastCall![0])).toMatchObject({
    stopReason: 'closed',
    problemMarkers: [{ category: 'audio-breakup' }, { category: 'no-audio' }],
  });
  expect(bridge.clearSavedDiagnosticReports).toHaveBeenCalledAfter(saves);
  expect(report.problemMarkers.value).toHaveLength(0);
  expect(report.persistenceError.value).toBe('');
});

it.each(['desktop', 'browser'])('%s 手动上传关联采样成员，导出与浏览器副本保留别名和问题说明', async platform => {
  const userId = '11111111-1111-1111-1111-111111111111';
  const identity = 'user-' + userId + ':22222222-2222-2222-2222-222222222222';
  const sample = snapshot();
  sample.streams[0].identity = identity;
  const speakerId = '33333333-3333-3333-3333-333333333333';
  sample.audio.push({ identity: 'user-' + speakerId, source: 'microphone', direction: '接收',
    sampleRate: 48000, channels: 1, packetsLost: 1, jitterMs: 5 });
  collect.mockResolvedValue(sample);
  const { report, exportDiagnosticReport } = setup(true, [
    { identity, name: '测试队友' }, { identity: 'user-' + speakerId, name: '语音成员' },
    { identity: 'user-44444444-4444-4444-4444-444444444444', name: '未采样成员' },
  ] as Participant[]);
  const bridge = persistenceBridge();
  const prepare = vi.fn(async (_text: string) => ({ gzip: new Uint8Array([1]), filePath: '/report.json' }));
  bridge.prepareDiagnosticUpload = prepare;
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  const downloads: Blob[] = [];
  if (platform === 'browser') {
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', { hidden: false, createElement: () => ({ click: vi.fn() }) });
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL(blob: Blob) { downloads.push(blob); return 'blob:test'; }
      static revokeObjectURL() {}
    });
  }
  await vi.advanceTimersByTimeAsync(0);
  await report.upload('说明');
  expect(report.error.value).toBe('');
  const text = platform === 'desktop' ? prepare.mock.calls[0][0]
    : await new Response(fetch.mock.calls[0][1].body.stream().pipeThrough(new DecompressionStream('gzip'))).text();
  const body = JSON.parse(text);
  expect(body.members).toEqual({
    [body.samples[0].streams[0].member]: { userId, nickname: '测试队友' },
    [body.samples[0].audio[0].member]: { userId: speakerId, nickname: '语音成员' },
  });
  expect(text).not.toContain('22222222');
  await report.save('说明');
  const copies = platform === 'desktop' ? [exportDiagnosticReport.mock.calls[0][0]] : await Promise.all(downloads.map(blob => blob.text()));
  expect(copies).toHaveLength(platform === 'desktop' ? 1 : 2);
  for (const copy of copies) {
    expect(copy).not.toMatch(/测试队友|语音成员|11111111|22222222|33333333|"members"/);
    expect(JSON.parse(copy)).toMatchObject({ notes: '说明', samples: body.samples });
  }
});

it('只在用户点击时上传诊断，失败后保留本机报告并允许重试', async () => {
  const { report } = setup(true);
  const bridge = persistenceBridge();
  bridge.prepareDiagnosticUpload = vi.fn(async () => ({ gzip: new Uint8Array([1, 2]), filePath: '/exports/report.json', unavailableCount: 0 }));
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ message: '服务暂忙' }, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  report.markProblem('video-stutter');
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).not.toHaveBeenCalled();
  await report.upload();
  expect(report.error.value).toBe('服务暂忙');
  expect(report.exportStatus.value).toContain('/exports/report.json');
  await report.upload();
  expect(fetch).toHaveBeenLastCalledWith('/api/diagnostics/reports', expect.objectContaining({ method: 'POST', body: expect.any(Blob) }));
  expect(report.exportStatus.value).toBe('日志已上传给服主。 本机副本：/exports/report.json');
  expect(bridge.clearSavedDiagnosticReports).not.toHaveBeenCalled();
});

it('问题标记即时持久化并随导出保留，关闭记录不伪造之前的采样', async () => {
  const { report, exportDiagnosticReport } = setup();
  const bridge = persistenceBridge();
  report.markProblem('no-audio');
  expect(report.problemMarkers.value).toHaveLength(0);
  report.setAutomatic(true);
  await vi.advanceTimersByTimeAsync(0);
  report.markProblem('audio-breakup');
  await vi.advanceTimersByTimeAsync(0);
  const saved = JSON.parse(vi.mocked(bridge.saveDiagnosticSnapshot).mock.calls.at(-1)![0]);
  expect(saved.problemMarkers).toEqual([{ time: expect.any(String), category: 'audio-breakup', recording: true }]);
  await report.save('声音短暂断续');
  expect(JSON.parse(exportDiagnosticReport.mock.calls.at(-1)![0]).problemMarkers).toEqual(saved.problemMarkers);
  report.setAutomatic(false);
  report.markProblem('other');
  expect(report.problemMarkers.value).toHaveLength(1);
  await report.clearSaved();
  expect(report.problemMarkers.value).toHaveLength(0);
});

it('采样失败明确留缺口，恢复后的报告保留问题时间而不制造正常样本', async () => {
  const { report, exportDiagnosticReport } = setup();
  report.setAutomatic(true);
  await vi.advanceTimersByTimeAsync(0);
  collect.mockRejectedValueOnce(new Error('simulated-disconnect'));
  await vi.advanceTimersByTimeAsync(2000);
  expect(report.error.value).toContain('缺口');
  report.markProblem('no-audio');
  await vi.advanceTimersByTimeAsync(2000);
  await report.save('');
  const exported = JSON.parse(exportDiagnosticReport.mock.calls.at(-1)![0]);
  expect(exported.samples).toHaveLength(2);
  expect(exported.samples[1].actualIntervalMs).toBe(4000);
  expect(exported.problemMarkers).toHaveLength(1);
});

it('画面消失立即复用现有流程补存，空闲采样继续，不增加第二个采样器', async () => {
  const { report } = setup();
  const bridge = persistenceBridge();
  report.setAutomatic(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(1);
  collect.mockImplementation(async () => ({ ...snapshot(), streams: [] }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(2);
  const retained = JSON.parse(vi.mocked(bridge.saveDiagnosticSnapshot).mock.calls[1]![0]);
  expect(retained.samples[0].streams).toHaveLength(1);
  expect(retained.samples[1].streams).toEqual([]);
  expect(collect).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(collect).toHaveBeenCalledTimes(3);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(2);
});

it('后台已停收但轨道仍存在时，立即补存前台观看的统计', async () => {
  const sample = snapshot();
  const stream = sample.streams[0];
  stream.direction = '接收';
  stream.subscription = { subscribed: true, enabled: true, muted: false };
  stream.viewing = { revision: 1, registeredViews: 1, visibleViews: 1, inactiveViews: 0,
    hiddenWindowViews: 0, offscreenViews: 0, requestedQuality: 'high' };
  collect.mockImplementation(async () => structuredClone(sample));
  const { report } = setup();
  const bridge = persistenceBridge();
  report.setAutomatic(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledOnce();
  sample.pageVisible = false;
  stream.subscription.enabled = false;
  stream.viewing = { ...stream.viewing, revision: 2, visibleViews: 0, hiddenWindowViews: 1, requestedQuality: null };
  await vi.advanceTimersByTimeAsync(2000);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(2);
});

it('资源阶段只导出状态与所选声音，不把录制路径或身份带入报告', () => {
  const input = snapshot();
  input.native = { state: 'running', recording: { phase: 'recording', holdingResources: true,
    applicationAudio: true, microphone: false, friends: true } } as NativeCaptureDiagnostics;
  Object.assign(input.native.recording!, { path: 'private-recording-path', recordingId: 'private-recording-id' });
  const exported = diagnosticReportSample(input, new Map());
  expect(exported.activity).toMatchObject({ localCapture: 'running', publishedVideo: true, subscribedVideo: false,
    localRecording: 'recording' });
  expect(exported.native?.recording).toEqual({ phase: 'recording', holdingResources: true,
    applicationAudio: true, microphone: false, friends: true });
  expect(JSON.stringify(exported)).not.toMatch(/private-recording/);
  Object.assign(input.native.recording!, { phase: 'private-recording-path' });
  const invalid = diagnosticReportSample(input, new Map());
  expect(invalid.activity.localRecording).toBeNull();
  expect(invalid.native?.recording?.phase).toBeNull();
});

it('复用现有采样低频保存脱敏报告，正常关闭补存，体验说明不自动落盘', async () => {
  const { report } = setup(true);
  const bridge = persistenceBridge();
  report.notes.value = 'private feedback';
  await vi.advanceTimersByTimeAsync(0);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledOnce();
  expect(report.savedSizeBytes.value).toBe(2048);
  await vi.advanceTimersByTimeAsync(14000);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2000);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(2);
  const reads = vi.mocked(bridge.getSavedDiagnosticReport).mock.calls.length;
  report.beginClose();
  await report.flush();
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(3);
  expect(bridge.getSavedDiagnosticReport).toHaveBeenCalledTimes(reads);
  const text = vi.mocked(bridge.saveDiagnosticSnapshot).mock.calls.at(-1)![0];
  const stored = JSON.parse(text);
  expect(stored.stopReason).toBe('closed');
  expect(stored.notes).toBe('');
  expect(stored.samples.length).toBeGreaterThan(1);
  expect(text).not.toMatch(/private feedback|private-user-id|私人昵称|private-track-id/);
  expect(report.recording.value).toBe(false);
});

it('关闭补存等待分批序列化，随后清除不会被迟到的报告回写', async () => {
  const { report, scope } = setup(true);
  const bridge = persistenceBridge();
  await vi.advanceTimersByTimeAsync(130000);
  expect(report.sampleCount.value).toBeGreaterThan(64);
  let resume!: () => void;
  yieldSerialization.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
  const writes = vi.mocked(bridge.saveDiagnosticSnapshot).mock.calls.length;
  const closing = report.flush();
  expect(report.recording.value).toBe(false);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(writes);
  const clearing = report.clearSaved();
  expect(bridge.clearSavedDiagnosticReports).not.toHaveBeenCalled();
  resume();
  await Promise.all([closing, clearing]);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(writes + 1);
  expect(JSON.parse(vi.mocked(bridge.saveDiagnosticSnapshot).mock.calls.at(-1)![0]).stopReason).toBe('closed');
  expect(bridge.clearSavedDiagnosticReports).toHaveBeenCalledOnce();
  expect(report.sampleCount.value).toBe(0);
  scope.stop();
  const collected = collect.mock.calls.length;
  await vi.advanceTimersByTimeAsync(20000);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(writes + 1);
  expect(collect).toHaveBeenCalledTimes(collected);
});

it.each(['desktop', 'browser'])('%s 页面销毁后不执行仍在分批序列化的手动导出', async (platform) => {
  const { report, scope, exportDiagnosticReport } = setup(true);
  await vi.advanceTimersByTimeAsync(130000);
  const click = vi.fn();
  if (platform === 'browser') {
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', { hidden: false, createElement: () => ({ click }) });
  }
  let resume!: () => void;
  yieldSerialization.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
  const saving = report.save('关闭前请求的导出');
  expect(resume).toBeTypeOf('function');
  scope.stop();
  resume();
  await saving;
  expect(exportDiagnosticReport).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
});

it('清除等待补存期间页面销毁，不再发起迟到的文件清理', async () => {
  const { report, scope } = setup(true);
  const bridge = persistenceBridge();
  await vi.advanceTimersByTimeAsync(130000);
  let resume!: () => void;
  yieldSerialization.mockImplementationOnce(() => new Promise(resolve => { resume = resolve; }));
  report.setAutomatic(false);
  const clearing = report.clearSaved();
  expect(resume).toBeTypeOf('function');
  expect(bridge.clearSavedDiagnosticReports).not.toHaveBeenCalled();
  scope.stop();
  resume();
  await clearing;
  expect(bridge.clearSavedDiagnosticReports).not.toHaveBeenCalled();
});

it('无媒体使用只读取进程的启动不覆盖上次报告，恢复入口仍可导出', async () => {
  const { report, room } = setup(true);
  const bridge = persistenceBridge();
  room.value = null;
  collect.mockImplementation(async () => ({ ...snapshot(), roomState: null, participantCount: 0, streams: [] }));
  await vi.advanceTimersByTimeAsync(32000);
  expect(bridge.saveDiagnosticSnapshot).not.toHaveBeenCalled();
  expect(report.savedSizeBytes.value).toBeNull();
  await report.flush();
  expect(bridge.saveDiagnosticSnapshot).not.toHaveBeenCalled();
  report.notes.value = '上次使用卡顿';
  await report.save(report.notes.value);
  expect(bridge.exportDiagnosticReport).toHaveBeenCalledWith(expect.stringContaining('上次使用卡顿'));
});

it('持久化失败明确提示且保留内存导出；关闭开关后才可清除，旧样本不回写', async () => {
  const { report, exportDiagnosticReport } = setup(true);
  const bridge = persistenceBridge();
  vi.mocked(bridge.saveDiagnosticSnapshot).mockRejectedValueOnce(new Error('disk full'));
  await vi.advanceTimersByTimeAsync(0);
  expect(report.persistenceError.value).toContain('自动保存失败');
  expect(report.savedSizeBytes.value).toBeNull();
  await report.save('仍可导出');
  expect(exportDiagnosticReport).toHaveBeenCalledOnce();
  await report.clearSaved();
  expect(bridge.clearSavedDiagnosticReports).not.toHaveBeenCalled();
  report.setAutomatic(false);
  await report.clearSaved();
  expect(bridge.clearSavedDiagnosticReports).toHaveBeenCalledOnce();
  expect(report.sampleCount.value).toBe(0);
  expect(report.savedSizeBytes.value).toBeNull();
  const writes = vi.mocked(bridge.saveDiagnosticSnapshot).mock.calls.length;
  await vi.advanceTimersByTimeAsync(20000);
  expect(bridge.saveDiagnosticSnapshot).toHaveBeenCalledTimes(writes);
});

it('桌面首次进入默认自动记录，显式保存的关闭选择优先于默认值', async () => {
  const { scope, room, settings } = setup();
  scope.stop();
  const enter = () => {
    const next = effectScope(); scopes.push(next);
    return next.run(() => useDiagnosticReport({ room: () => room.value, participants: () => [], settings: () => settings }))!;
  };
  const first = enter();
  expect(first.automaticEnabled.value).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(first.sampleCount.value).toBe(1);
  first.setAutomatic(false);
  expect(enter().automaticEnabled.value).toBe(false);
});

it('自动记录在进入页面时开始，未入房、离房、再次入房和后台均继续，共用一个采样定时器', async () => {
  const { report, room, scope } = setup(true);
  expect(report.automaticEnabled.value).toBe(true);
  expect(report.recording.value).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(report.sampleCount.value).toBe(1);
  room.value = null;
  await vi.advanceTimersByTimeAsync(2000);
  expect(collect).toHaveBeenLastCalledWith(null, []);
  expect(report.recording.value).toBe(true);
  const timers = vi.getTimerCount();
  report.setViewing(true); report.setViewing(false);
  expect(vi.getTimerCount()).toBe(timers);
  vi.stubGlobal('document', { hidden: true });
  await vi.advanceTimersByTimeAsync(2000);
  expect(report.sampleCount.value).toBeGreaterThan(2);
  room.value = {} as Room;
  await vi.advanceTimersByTimeAsync(2000);
  expect(report.recording.value).toBe(true);
  scope.stop();
  const count = collect.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10000);
  expect(collect).toHaveBeenCalledTimes(count);
});

it('手动记录中也可导出，报告标明是进行中的快照', async () => {
  const { report, exportDiagnosticReport } = setup();
  report.start();
  await vi.advanceTimersByTimeAsync(2000);
  await report.save('刚才声音断续');
  expect(report.recording.value).toBe(true);
  expect(JSON.parse(exportDiagnosticReport.mock.calls[0][0])).toMatchObject({
    stopReason: 'manualSnapshot', recordingMode: 'manual', notes: '刚才声音断续',
  });
});

it('自动记录中导出快照不停止、不重置样本；保存等待期间继续记录，重复导出不并发', async () => {
  const { report, exportDiagnosticReport } = setup(true);
  await vi.advanceTimersByTimeAsync(2000);
  let complete!: (result: { saved: boolean }) => void;
  exportDiagnosticReport.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  const saving = report.save('自动记录');
  await Promise.resolve();
  const frozen = exportDiagnosticReport.mock.calls[0][0];
  const exported = JSON.parse(frozen);
  expect(exported.stopReason).toBe('automaticSnapshot');
  expect(exported.recordingMode).toBe('automatic');
  expect(exported.samples).toHaveLength(2);
  await report.save('重复');
  await vi.advanceTimersByTimeAsync(4000);
  expect(report.recording.value).toBe(true);
  expect(report.sampleCount.value).toBe(4);
  expect(exportDiagnosticReport).toHaveBeenCalledOnce();
  expect(exportDiagnosticReport.mock.calls[0][0]).toBe(frozen);
  complete({ saved: false }); await saving;
  expect(report.sampleCount.value).toBe(4);
  await report.save('再次导出');
  expect(JSON.parse(exportDiagnosticReport.mock.calls[1][0]).samples).toHaveLength(4);
});

it('自动开关保存选择，关闭时保留记录并丢弃在途结果，重新开启继续；新页面尊重关闭选择', async () => {
  const { report } = setup(true);
  await vi.advanceTimersByTimeAsync(0);
  let finish!: (value: MediaDiagnosticsSnapshot) => void;
  collect.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(2000);
  report.setAutomatic(false);
  expect(report.recording.value).toBe(false);
  finish(snapshot()); await vi.advanceTimersByTimeAsync(0);
  expect(report.sampleCount.value).toBe(1);
  await vi.advanceTimersByTimeAsync(2000);
  expect(report.sampleCount.value).toBe(1);
  const next = setup(true);
  expect(next.report.automaticEnabled.value).toBe(false);
  report.setAutomatic(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(report.recording.value).toBe(true);
  expect(report.sampleCount.value).toBe(2);
});

it('设置读取失败保守停用；写入失败仍允许本次关闭并说明未记住，不影响导出', async () => {
  vi.spyOn(localStorage, 'getItem').mockImplementationOnce(() => { throw new Error('read unavailable'); });
  const { report, exportDiagnosticReport } = setup(true);
  expect(report.automaticEnabled.value).toBe(false);
  expect(report.error.value).toContain('无法读取');
  report.setAutomatic(true); await vi.advanceTimersByTimeAsync(0);
  vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('write unavailable'); });
  report.setAutomatic(false);
  expect(report.recording.value).toBe(false);
  expect(report.error.value).toContain('本次自动诊断选择已生效');
  await report.save('');
  expect(exportDiagnosticReport).toHaveBeenCalledOnce();
});

it('语音报告只保存有效配对摘要和区间丢弃计数', () => {
  const next = snapshot();
  const before = { id: 'audio', timestamp: 1000, packetsDiscarded: 8 };
  const microphone = { identity: 'private-microphone-owner', source: 'microphone' as const, direction: '接收' as const,
    sampleRate: 48000, channels: 1, packetsLost: null, jitterMs: null,
    microphoneReference: '1234567890abcdef12345678', iceProtocol: 'udp' as const, address: '192.0.2.1',
    quality: readAudioQuality({ ...before, timestamp: 3000, packetsDiscarded: 11 }, before) };
  next.audio.push(microphone, { ...microphone, microphoneReference: 'TR_AMabcdefgh1234' });
  const report = diagnosticReportSample(next, new Map());
  expect(report.audio[0]).toMatchObject({ microphoneReference: microphone.microphoneReference, iceProtocol: 'udp',
    quality: { discardedPackets: 3 } });
  expect(report.audio[0]).not.toHaveProperty('address');
  expect(report.audio[1]).not.toHaveProperty('microphoneReference');
  expect(JSON.stringify(report)).not.toContain(microphone.identity);
});

it('自动记录超过三十分钟持续滚动且不超过900份，导出窗口首样本不混入窗外基线', async () => {
  const uplink = { sentPackets: 72, packetSendDelayMs: 1.3, intervalMs: 2000, receiverReportedLossPercent: 0, receiverReportedLostPackets: 30, feedbackAgeMs: 230 };
  collect.mockImplementation(async () => {
    const next = snapshot();
    next.streams[0].layers[0].averageEncodeQp = 35;
    next.streams[0].layers[0].targetEncodeKbps = 1550;
    next.audio.push({ identity: 'local', source: 'microphone', direction: '发送', sampleRate: 48000, channels: 1,
      packetsLost: null, jitterMs: null, uplink });
    return next;
  });
  const { report, exportDiagnosticReport } = setup(true);
  await vi.advanceTimersByTimeAsync(35 * 60_000);
  expect(report.recording.value).toBe(true);
  expect(report.sampleCount.value).toBe(900);
  expect(report.discardedSamples.value).toBeGreaterThan(0);
  await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(result.samples).toHaveLength(900);
  expect(result.samples[0]).toMatchObject({ elapsedMs: 0, actualIntervalMs: null, nativeInterval: null, obsRenderInterval: null });
  expect(result.samples[0].streams[0]).toMatchObject({ segmentReason: 'retained-window', sourceFps: null, layers: [{ fps: null, bitrateKbps: null }] });
  expect(result.samples[0].streams[0].layers[0]).not.toHaveProperty('averageEncodeQp');
  expect(result.samples[0].streams[0].layers[0].targetEncodeKbps).toBe(1550);
  expect(result.samples[1].streams[0].layers[0].averageEncodeQp).toBe(35);
  expect(result.samples[0].audio[0].uplink).toEqual({ ...uplink, intervalMs: null, sentPackets: null, packetSendDelayMs: null });
  expect(result.samples[1].audio[0].uplink).toEqual(uplink);
  expect(result.samples.at(-1).streams[0].segmentReason).toBe('continuation');
  expect(result.samples.at(-1).elapsedMs).toBeLessThanOrEqual(30 * 60_000);
  expect(result.startedAt).toBe(result.samples[0].time);
});

it('滚动淘汰后仍区分新旧成员编号，换房另起来源段', async () => {
  collect.mockImplementation(async () => {
    const next = snapshot();
    next.streams[0].identity = `person-${collect.mock.calls.length}`;
    return next;
  });
  const { report, exportDiagnosticReport, room } = setup(true);
  await vi.advanceTimersByTimeAsync(31 * 60_000);
  room.value = null;
  await vi.advanceTimersByTimeAsync(2000);
  room.value = {} as Room;
  await vi.advanceTimersByTimeAsync(2000);
  await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  const members = result.samples.flatMap((sample: { streams: { member: string }[] }) => sample.streams.map((stream) => stream.member));
  expect(new Set(members).size).toBe(members.length);
  expect(result.samples.at(-1).streams[0].segmentReason).toBe('initial');
});

it.each(['发送', '接收'] as const)('摘要按%s方向区分编码和解码，不把观看端当作发送端', async (direction) => {
  collect.mockImplementation(async () => {
    const next = snapshot();
    next.streams[0].direction = direction;
    return next;
  });
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(2000); report.stop(); await report.save('');
  const segment = JSON.parse(exportDiagnosticReport.mock.calls[0][0]).summary.segments[0];
  const expected = direction === '发送' ? '编码' : '解码';
  const unexpected = direction === '发送' ? '解码' : '编码';
  expect(segment.observations).toContain(`${expected}层 FPS 分别记录为 第 1 层 58，不跨层相加。`);
  expect(segment.observations.some((text: string) => text.startsWith(`${unexpected}层 FPS`))).toBe(false);
});

it('未入房或开始记录也能导出自动事件，不启动媒体采样', async () => {
  const { report, room, exportDiagnosticReport } = setup();
  room.value = null;
  await report.save('停止后不能再次共享');
  expect(collect).not.toHaveBeenCalled();
  const exported = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(exported.stopReason).toBe('automaticEvents');
  expect(exported.samples).toEqual([]);
  expect(Number.isFinite(Date.parse(exported.startedAt))).toBe(true);
  expect(Date.parse(exported.endedAt)).toBeGreaterThanOrEqual(Date.parse(exported.startedAt));
});

it('报告只导出诊断字段，摘要包含各阶段证据和编码网络统计，不推断硬件编码或端到端延迟', async () => {
  const next = snapshot();
  next.streams[0].layers[0].averageEncodeMs = 2.4;
  Object.assign(next.streams[0].layers[0], { receiveLossPercent: 3, jitterBufferMs: 18.5, packetSendDelayMs: 2.6 });
  Object.assign(next.streams[0].layers[0], { address: 'private-ip-address', remoteId: 'private-remote-id' });
  collect.mockResolvedValueOnce(structuredClone(next)).mockResolvedValueOnce(next);
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(2000); report.stop(); await report.save('');
  const text = exportDiagnosticReport.mock.calls[0][0];
  const result = JSON.parse(text);
  expect(result.samples[1].streams[0].layers[0]).toMatchObject({ powerEfficientEncoder: true,
    packetSendDelayMs: 2.6,
    roundTripMs: 25, transportRoundTripMs: 5, receiverReportedLossPercent: 1.5, receiveLossPercent: 3, jitterBufferMs: 18.5 });
  const segment = result.summary.segments[0];
  expect(segment.typicalFps.encodingLayers[0]).toMatchObject({ typicalBitrateKbps: 8000, typicalEncodeMs: 2.4,
    encoderImplementations: ['testEncoder'], powerEfficientEncoderValues: [true],
    network: { typicalRoundTripMs: 25, typicalTransportRoundTripMs: 5, typicalPacketSendDelayMs: 2.6,
      typicalReceiverReportedLossPercent: 1.5, typicalReceiveLossPercent: 3,
      typicalJitterBufferMs: 18.5, validSamples: { receiveLoss: 1, jitterBuffer: 1 } } });
  expect(segment.evidence).toContainEqual({ stage: '网络反馈', available: true });
  expect(segment.evidence).toContainEqual({ stage: '本机播放', available: false });
  expect(result.measurements.powerEfficientEncoder).toContain('not-proof');
  expect(text).not.toMatch(/private-ip-address|private-remote-id/);
  expect(result.samples[0].streams[0].layers[0]).toMatchObject({ receiveLossPercent: null, jitterBufferMs: null, packetSendDelayMs: null });
});

it('通话中切换低延迟只划分接收段，跨模式的音视频区间不算入新样本', async () => {
  const { report, settings, exportDiagnosticReport } = setup();
  collect.mockImplementation(async () => {
    const next = snapshot();
    const playoutPreference = settings.lowLatency ? 0 : 'auto';
    next.streams.push({ ...next.streams[0], direction: '接收', playoutPreference });
    next.audio.push({ identity: 'friend', direction: '接收', source: 'microphone', playoutPreference,
      channels: 1, sampleRate: 48000, jitterMs: 2, packetsLost: 0,
      quality: { intervalMs: 2000, receivedPackets: 100, lostPackets: 0, lossPercent: 0, discardedPackets: 0,
        concealedSamples: 0, silentConcealedSamples: 0, concealmentEvents: 0, concealmentPercent: 0,
        jitterBufferMs: 30, jitterBufferMinimumMs: 15, jitterBufferTargetMs: 20 } });
    return next;
  });
  report.start(); await vi.advanceTimersByTimeAsync(2000);
  settings.lowLatency = false;
  await vi.advanceTimersByTimeAsync(4000);
  report.stop(); await report.save('');
  const { samples, summary } = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(samples[1].streams[1].playoutPreference).toBe(0);
  expect(samples[2].streams[0].segmentReason).toBe('continuation');
  expect(samples[2].streams[1]).toMatchObject({ segmentReason: 'latency-mode-change', playoutPreference: 'auto', layers: [{ jitterBufferMs: null }] });
  expect(samples[2].audio[0].quality).toBeNull();
  expect(samples[3].audio[0]).toMatchObject({ playoutPreference: 'auto', quality: { jitterBufferMinimumMs: 15, jitterBufferTargetMs: 20 } });
  expect(summary.segments).toMatchObject([{}, { lowLatency: true }, { lowLatency: false }]);
});

it('接收帧时序和缓冲目标不跨画质边界，导出不包含原始时间戳', async () => {
  const sample = snapshot();
  const stream = sample.streams[0];
  stream.direction = '接收';
  stream.frameTiming = { received: 50, captured: 40, receiveToDisplayMs: 62, estimatedCaptureToDisplayMs: 121 };
  Object.assign(stream.frameTiming, { captureTime: 12345 });
  Object.assign(stream.layers[0], { jitterBufferMinimumMs: 31, jitterBufferTargetMs: 57 });
  const changed = structuredClone(sample);
  changed.streams[0].layers[0].size = '320×180';
  collect.mockResolvedValueOnce(sample).mockResolvedValueOnce(sample).mockResolvedValueOnce(changed);
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(4000); report.stop(); await report.save('');
  const { samples, summary } = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(summary.segments[0]).toMatchObject({ typicalFrameTimingMs: { receiveToDisplay: 62, estimatedCaptureToDisplay: 121 },
    typicalFps: { encodingLayers: [{ network: { typicalJitterBufferMinimumMs: 31, typicalJitterBufferTargetMs: 57 } }] } });
  expect(samples[0].streams[0].frameTiming).toBeNull();
  expect(samples[1].streams[0].frameTiming).toEqual({
    received: 50, captured: 40, receiveToDisplayMs: 62, estimatedCaptureToDisplayMs: 121 });
  expect(samples[1].streams[0].layers[0]).toMatchObject({ jitterBufferMinimumMs: 31, jitterBufferTargetMs: 57 });
  expect(samples[2].streams[0]).toMatchObject({ frameTiming: null,
    layers: [{ jitterBufferMinimumMs: null, jitterBufferTargetMs: null }] });
});

it('分进程内存只导出角色、状态和数值，不泄露PID、路径或任意进程字段', () => {
  const next = snapshot();
  next.process = { cpuPercent: 2, memoryMb: 100, entries: [
    { role: 'obs', state: 'running', workingSetMiB: 20, privateCommitMiB: 30 },
    { role: 'obs-audio', state: 'running', workingSetMiB: 12, privateCommitMiB: 22 },
    { role: 'activity', state: 'unavailable', workingSetMiB: null, privateCommitMiB: null },
  ] };
  Object.assign(next.process.entries[0], { pid: 987654, path: 'private-process-path', commandLine: 'private-command' });
  Object.assign(next.process, { clientCpuCorePercent: 80, clientCpuMachinePercent: 10, logicalProcessors: 8 });
  Object.assign(next.process.entries[0], { cpuCorePercent: 40, intervalMs: 2000, ioReadBytesPerSecond: 200, ioWriteBytesPerSecond: 400 });
  const exported = diagnosticReportSample(next, new Map());
  expect(exported.process).toMatchObject({ cpuPercent: 2, memoryMb: 100, entries: [
    { role: 'obs', state: 'running', workingSetMiB: 20, privateCommitMiB: 30 },
    { role: 'obs-audio', state: 'running', workingSetMiB: 12, privateCommitMiB: 22 },
    { role: 'activity', state: 'unavailable', workingSetMiB: null, privateCommitMiB: null },
  ] });
  expect(JSON.stringify(exported)).not.toMatch(/987654|private-process-path|private-command/);
  expect(exported.process).toMatchObject({ clientCpuCorePercent: 80, clientCpuMachinePercent: 10, logicalProcessors: 8 });
  expect(exported.process!.entries[0]).toMatchObject({ cpuCorePercent: 40, intervalMs: 2000, ioReadBytesPerSecond: 200, ioWriteBytesPerSecond: 400 });
});

it('暂停、停层与恢复边界不进入诊断摘要，缺失网络反馈不当作正常网络', async () => {
  const paused = snapshot(); paused.streams[0].subscription.muted = true;
  Object.assign(paused.streams[0].layers[0], { roundTripMs: 999, receiverReportedLossPercent: 99 });
  const resumed = snapshot(); Object.assign(resumed.streams[0].layers[0], { roundTripMs: 888 });
  const active = snapshot(); Object.assign(active.streams[0].layers[0], { roundTripMs: null, receiverReportedLossPercent: null });
  collect.mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(paused).mockResolvedValueOnce(resumed).mockResolvedValueOnce(active);
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(6000); report.stop(); await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  // 初始接收报告仍是有效快照，但暂停与恢复时的极端值不得污染摘要。
  expect(result.summary.segments[0].typicalFps.encodingLayers[0].network.typicalRoundTripMs).toBe(25);
  const unavailable = snapshot(); Object.assign(unavailable.streams[0].layers[0], {
    roundTripMs: null, transportRoundTripMs: null, receiverReportedLossPercent: null,
  });
  collect.mockResolvedValue(unavailable);
  report.start(); await vi.advanceTimersByTimeAsync(2000); report.stop(); await report.save('');
  const missing = JSON.parse(exportDiagnosticReport.mock.calls[1][0]).summary.segments[0];
  expect(missing.evidence).toContainEqual({ stage: '网络反馈', available: false });
  expect(missing.warnings).toContain('没有有效的新接收报告，不能据此判断发送网络正常或异常。');
});

it('默认不采样；查看时读取，隐藏后停止；主动记录返回应用后继续', async () => {
  const { report } = setup();
  await vi.advanceTimersByTimeAsync(4000);
  expect(collect).not.toHaveBeenCalled();
  report.setViewing(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(collect).toHaveBeenCalledOnce();
  report.setViewing(false);
  await vi.advanceTimersByTimeAsync(4000);
  expect(collect).toHaveBeenCalledOnce();
  report.start();
  await vi.advanceTimersByTimeAsync(0);
  vi.stubGlobal('document', { hidden: true });
  await vi.advanceTimersByTimeAsync(2000);
  expect(report.sampleCount.value).toBe(2);
  report.stop();
  await vi.advanceTimersByTimeAsync(4000);
  expect(report.sampleCount.value).toBe(2);
});

it('切房停止本次记录，旧房间迟到结果不进入新快照或报告', async () => {
  let finish!: (sample: MediaDiagnosticsSnapshot) => void;
  collect.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const { report, room, exportDiagnosticReport } = setup();
  report.start();
  room.value = {} as Room;
  expect(report.recording.value).toBe(false);
  expect(report.reason.value).toBe('roomChanged');
  finish(snapshot());
  await vi.advanceTimersByTimeAsync(0);
  expect(report.latest.value).toBeNull();
  expect(report.sampleCount.value).toBe(0);
  await report.save('未读到统计也可导出故障阶段');
  expect(JSON.parse(exportDiagnosticReport.mock.calls[0][0]).samples).toEqual([]);
});

it('结束及销毁后不追加迟到采样，重新开始不能混入上一轮', async () => {
  let finish!: (sample: MediaDiagnosticsSnapshot) => void;
  collect.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const { report, scope } = setup();
  report.start(); report.stop();
  finish(snapshot());
  await vi.advanceTimersByTimeAsync(0);
  expect(report.sampleCount.value).toBe(0);
  report.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(report.sampleCount.value).toBe(1);
  scope.stop();
  await vi.advanceTimersByTimeAsync(6000);
  expect(report.sampleCount.value).toBe(1);
});

it('上限自动结束，停止后不再增加采样；保存取消保留报告并可重试', async () => {
  const { report, exportDiagnosticReport } = setup();
  report.start();
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(report.recording.value).toBe(false);
  expect(report.reason.value).toBe('limit');
  expect(report.sampleCount.value).toBe(900);
  exportDiagnosticReport.mockResolvedValueOnce({ saved: false });
  await report.save('卡顿');
  expect(report.error.value).toBe('');
  await report.save('卡顿');
  expect(exportDiagnosticReport).toHaveBeenCalledTimes(2);
});

it('导出按记录时参数保存，匿名化身份/轨道ID，不使用导出时的新参数', async () => {
  const { report, settings, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(0);
  settings.quality = 'economy';
  settings.voiceVolumeBalance = true;
  await vi.advanceTimersByTimeAsync(2000);
  report.stop(); settings.quality = 'custom';
  await report.save('四路略卡');
  const text = exportDiagnosticReport.mock.calls[0][0];
  expect(text).not.toContain('private-user-id'); expect(text).not.toContain('private-track-id');
  expect(text).not.toContain('私人昵称');
  const result = JSON.parse(text);
  expect(result.schemaVersion).toBe(15);
  expect(result.measurements.process).toMatchObject({ scope: 'electron-and-owned-native-processes', memoryUnit: 'MiB',
    memoryMb: 'electron-only-sum-working-set', nativeMemory: 'GetProcessMemoryInfo; private-commit-not-resident',
    sharedPagesMayBeCountedMoreThanOnce: true, includesGpuMemory: false, includesNativeCpu: true });
  expect(result.samples[0]).toMatchObject({ remoteParticipantCount: 0, roomState: 'connected', dynacast: true });
  expect(result.startSettings.quality).toBe('standard'); expect(result.endSettings.quality).toBe('economy');
  expect(result.startSettings.voiceVolumeBalance).toBe(false);
  expect(result.endSettings.voiceVolumeBalance).toBe(true);
  expect(result.startSettings.preset).toEqual({ width: 1920, height: 1080, maxFrameRate: 60, maxBitrate: 10_000_000 });
  expect(result.endSettings.preset).toEqual({ width: 1280, height: 720, maxFrameRate: 30, maxBitrate: 2_000_000 });
  expect(result.samples.map((sample: { requestedSettings: { quality: string } }) => sample.requestedSettings.quality)).toEqual(['standard', 'economy']);
  expect(result.samples[0].actualIntervalMs).toBeNull();
  expect(result.samples[1].actualIntervalMs).toBeGreaterThan(0);
  expect(result.samples[0].streams[0].segmentId).not.toBe(result.samples[1].streams[0].segmentId);
  expect(result.samples[1].streams[0].segmentReason).toBe('quality-change');
  expect(result.summary.segments).toHaveLength(2);
  expect(result.summary.segments[0]).toMatchObject({ clientVersion: expect.any(String), quality: 'standard',
    sampleCount: 1, validSampleCounts: { sourceFps: 0 }, pageBackpressureDropRate: null,
    typicalFps: { pageReceived: null, pageSubmitted: null } });
  expect(result.samples[0].streams[0].member).toBe('member-1');
});

it.each(['framesReceived', 'keyFrames', 'nackCount', 'retransmittedPacketsReceived'] as const)(
  '导出接收链的累计帧数，%s 计数回退时重新分段', async (field) => {
    const first = snapshot();
    first.streams[0].direction = '接收';
    Object.assign(first.streams[0].layers[0], { framesReceived: 210, jitterBufferEmittedCount: 190,
      keyFrames: 4, pliCount: 0, nackCount: 23, retransmittedPacketsReceived: 19 });
    const next = structuredClone(first);
    next.streams[0].layers[0][field] = 0;
    collect.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const { report, exportDiagnosticReport } = setup();
    report.start(); await vi.advanceTimersByTimeAsync(2000);
    await report.stop(); await report.save('');
    const { samples } = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
    expect(samples[0].streams[0].layers[0]).toMatchObject({ framesReceived: 210, jitterBufferEmittedCount: 190,
      frameCount: 180, keyFrames: 4, pliCount: 0, nackCount: 23, retransmittedPacketsReceived: 19 });
    expect(samples[1].streams[0]).toMatchObject({ segmentReason: 'counter-reset', layers: [{ [field]: 0, fps: null }] });
  });

it('累计帧计数重置后另起匿名分段，不把前后区间合并', async () => {
  const first = snapshot();
  const reset = snapshot();
  reset.streams[0].sourceFrames = 10;
  reset.streams[0].layers[0].frameCount = 20;
  collect.mockResolvedValueOnce(first).mockResolvedValueOnce(reset);
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(2000);
  report.stop(); await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(result.samples[1].streams[0].segmentReason).toBe('counter-reset');
  expect(result.samples[0].streams[0].segmentId).not.toBe(result.samples[1].streams[0].segmentId);
  expect(result.summary.segments).toHaveLength(2);
  expect(result.summary.segments[1].warnings).toContain('计数器重置后已另起分段。');
  expect(result.samples[1].streams[0]).toMatchObject({ sourceFrames: 10, sourceFps: null,
    nativeInputInterval: null, layers: [{ frameCount: 20, fps: null, intervalMs: null }] });
});

it.each(['quality-change', 'dimensions-change', 'source-change', 'sampling-gap'])(
  '%s 后首样本只保留累计计数，下一完整区间才进入摘要', async (change) => {
    const initial = snapshot();
    const boundary = snapshot();
    boundary.nativeInterval = { elapsedMs: 2000, framesReceived: 180, framesProcessed: 180,
      receivedFps: 90, processedFps: 90 };
    if (change === 'dimensions-change') boundary.streams[0].layers[0].size = '1280×720';
    if (change === 'source-change') boundary.streams[0].sessionKey = 'private-new-session';
    boundary.streams[0].layers[0].averageEncodeQp = 35;
    boundary.streams[0].layers[0].targetEncodeKbps = 1550;
    const following = structuredClone(boundary);
    collect.mockResolvedValueOnce(initial);
    if (change === 'sampling-gap') collect.mockResolvedValueOnce({ ...snapshot(), streams: [] });
    collect.mockResolvedValueOnce(boundary).mockResolvedValueOnce(following);
    const { report, settings, exportDiagnosticReport } = setup();
    report.start(); await vi.advanceTimersByTimeAsync(0);
    if (change === 'quality-change') settings.quality = 'highFrameRate';
    if (change === 'sampling-gap') await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(2000);
    report.stop(); await report.save('');
    const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
    const boundaryIndex = change === 'sampling-gap' ? 2 : 1;
    expect(result.samples[boundaryIndex].nativeInterval).toBeNull();
    expect(result.samples[boundaryIndex].streams[0]).toMatchObject({ segmentReason: change,
      sourceFrames: 200, sourceFps: null, sourceIntervalMs: null, nativeInputInterval: null,
      layers: [{ frameCount: 180, fps: null, intervalMs: null, bitrateKbps: null, averageEncodeMs: null }] });
    expect(result.samples[boundaryIndex].streams[0].layers[0]).not.toHaveProperty('averageEncodeQp');
    expect(result.samples[boundaryIndex].streams[0].layers[0].targetEncodeKbps).toBe(1550);
    expect(result.samples[boundaryIndex + 1].streams[0]).toMatchObject({ segmentReason: 'continuation',
      sourceFps: 59, nativeInputInterval: { receivedFrames: 200, submittedFrames: 150 } });
    expect(result.summary.segments[1]).toMatchObject({ sampleCount: 2, validSampleCounts: { sourceFps: 1 },
      typicalFps: { source: 59, pageReceived: 100, pageSubmitted: 75 },
      pageReceivedFrames: 200, pageBackpressureDroppedFrames: 50, pageBackpressureDropRate: 25 });
  });

it('自定义同模式切换帧率时另起分段，摘要记录确认参数而非默认 1080p60', async () => {
  const { report, settings, exportDiagnosticReport } = setup();
  settings.quality = 'custom';
  settings.customQuality = { resolution: 1440, fps: 120 };
  report.start(); await vi.advanceTimersByTimeAsync(0);
  settings.customQuality.fps = 60;
  await vi.advanceTimersByTimeAsync(2000);
  report.stop(); await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(result.startSettings.preset).toEqual({ width: 2560, height: 1440, maxFrameRate: 120, maxBitrate: 36_000_000 });
  expect(result.samples[1].streams[0].segmentReason).toBe('quality-change');
  expect(result.summary.segments).toHaveLength(2);
  expect(result.summary.segments[0].preset.maxFrameRate).toBe(120);
  expect(result.summary.segments[1].preset.maxFrameRate).toBe(60);
  expect(result.samples[1].streams[0].sourceFps).toBeNull();
});

it('手动码率变化及恢复推荐另起分段，报告同时记录来源与实际配置上限', async () => {
  const { report, settings, exportDiagnosticReport } = setup();
  settings.quality = 'custom';
  settings.customQuality = { resolution: 1080, fps: 60, bitrateMbps: 6 };
  report.start(); await vi.advanceTimersByTimeAsync(0);
  settings.customQuality.bitrateMbps = 10;
  await vi.advanceTimersByTimeAsync(2000);
  settings.customQuality = { resolution: 1080, fps: 60 };
  await vi.advanceTimersByTimeAsync(2000);
  report.stop(); await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(result.startSettings).toMatchObject({ bitrateMode: 'manual', preset: { maxBitrate: 6_000_000 } });
  expect(result.summary.segments.map((segment: { bitrateMode: string; preset: { maxBitrate: number } }) =>
    [segment.bitrateMode, segment.preset.maxBitrate])).toEqual([['manual', 6_000_000], ['manual', 10_000_000], ['recommended', 12_000_000]]);
  expect(result.samples[1].streams[0].segmentReason).toBe('quality-change');
  expect(result.samples[2].streams[0].segmentReason).toBe('quality-change');
});

it('发送层改变顺序、暂停和恢复时按 RID 比较，尺寸变化仍另起区间', async () => {
  const { report, exportDiagnosticReport } = setup();
  const next = snapshot();
  const base = next.streams[0].layers[0];
  const h = { ...base, rid: 'h' as const, size: '1280×720', fps: 30, frameCount: 5 };
  const f = { ...base, rid: 'f' as const, size: '1920×1080', fps: 60, frameCount: 400 };
  next.streams[0].layers = [h, f];
  collect.mockResolvedValue(next);
  report.start(); await vi.advanceTimersByTimeAsync(0);
  next.streams[0].layers = [f, h];
  h.active = false;
  await vi.advanceTimersByTimeAsync(2000);
  h.active = true; h.frameCount += 60;
  await vi.advanceTimersByTimeAsync(2000);
  h.size = '960×540';
  await vi.advanceTimersByTimeAsync(2000);
  report.stop(); await report.save('');
  const exported = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(exported.samples.map((s: { streams: { segmentReason: string }[] }) => s.streams[0].segmentReason))
    .toEqual(['initial', 'continuation', 'continuation', 'dimensions-change']);
  expect(exported.samples[1].streams[0].layers).toMatchObject([{ layer: 1, rid: 'f' }, { layer: 2, rid: 'h', active: false }]);
  expect(exported.summary.segments[0].typicalFps.encodingLayers).toMatchObject([
    { rid: 'h', typicalFps: 30, validSamples: 1 }, { rid: 'f', typicalFps: 60, validSamples: 2 },
  ]);
});

it.each(['capture', 'unsubscribed', 'disabled', 'muted'])(
  '%s 暂停及恢复边界不计入摘要，原始区间与累计数仍保留', async (pause) => {
    const normal = snapshot();
    normal.native = { state: 'running', sessionId: 'private-native-session', captureSuspended: false } as NativeCaptureDiagnostics;
    normal.nativeInterval = { elapsedMs: 2000, framesReceived: 120, framesProcessed: 100, receivedFps: 60, processedFps: 50 };
    normal.streams[0].nativeInput = { sessionId: 'private-native-session', receivedFrames: 200, submittedFrames: 150,
      totalPendingMs: 125, totalWriteMs: 225,
      backpressureDroppedFrames: 50, suspendedDroppedFrames: 0, completedWrites: 150, writeFailures: 0,
      pendingWrite: false, firstFrameMs: 20,
      requestedFrameRate: 120, captureFrameRate: 30, deliveryFrameRate: 30, frameRateAdjustmentFailed: false };
    if (pause !== 'capture') normal.streams[0].direction = '接收';
    normal.streams[0].playbackFps = 60;
    normal.streams[0].playbackIntervalMs = 2000;
    const paused = structuredClone(normal);
    paused.nativeInterval = { elapsedMs: 2000, framesReceived: 0, framesProcessed: 0, receivedFps: 0, processedFps: 0 };
    paused.streams[0].sourceFps = 0;
    paused.streams[0].playbackFps = 0;
    paused.streams[0].layers[0].fps = 0;
    Object.assign(paused.streams[0].nativeInputInterval!, { receivedFps: 0, submittedFps: 0,
      receivedFrames: 100, submittedFrames: 0, backpressureDroppedFrames: 100 });
    if (pause === 'capture') paused.native!.captureSuspended = true;
    if (pause === 'unsubscribed') paused.streams[0].subscription.subscribed = false;
    if (pause === 'disabled') paused.streams[0].subscription.enabled = false;
    if (pause === 'muted') paused.streams[0].subscription.muted = true;
    const resumed = structuredClone(paused);
    resumed.native!.captureSuspended = false;
    resumed.streams[0].subscription = normal.streams[0].subscription;
    collect.mockResolvedValueOnce(normal).mockResolvedValueOnce(normal).mockResolvedValueOnce(paused)
      .mockResolvedValueOnce(paused).mockResolvedValueOnce(resumed).mockResolvedValueOnce(normal);
    const { report, exportDiagnosticReport } = setup();
    report.start(); await vi.advanceTimersByTimeAsync(10_000);
    report.stop(); await report.save('');
    const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
    expect(result.summary.segments).toHaveLength(1);
    expect(result.summary.segments[0]).toMatchObject({ sampleCount: 6, validSampleCounts: { sourceFps: 2, playbackFps: 2 },
      typicalFps: { source: 59, pageReceived: 100, pageSubmitted: 75, playback: 60,
        encodingLayers: [{ typicalFps: 58, validSamples: 2 }] },
      pageReceivedFrames: 400, pageBackpressureDroppedFrames: 100, pageBackpressureDropRate: 25 });
    if (pause === 'capture') expect(result.summary.segments[0]).toMatchObject({
      validSampleCounts: { nativeCaptureFps: 2, nativeProcessedFps: 2 }, typicalFps: { nativeCapture: 60, nativeProcessed: 50 } });
    expect(result.samples[2].streams[0]).toMatchObject({ sourceFrames: 200, sourceFps: 0,
      nativeInputInterval: { submittedFps: 0, backpressureDroppedFrames: 100 } });
    expect(result.summary.segments[0].warnings.length).toBeGreaterThan(0);
  });

it('正常运行的零帧区间仍计入摘要，本机采集暂停不能排除远端播放', async () => {
  const zero = snapshot();
  zero.streams[0].direction = '接收';
  zero.streams[0].playbackFps = 0;
  zero.streams[0].playbackIntervalMs = 2000;
  zero.native = { captureSuspended: true } as NativeCaptureDiagnostics;
  collect.mockResolvedValueOnce(zero).mockResolvedValueOnce(zero);
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(2000);
  report.stop(); await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(result.summary.segments[0]).toMatchObject({ validSampleCounts: { playbackFps: 1 }, typicalFps: { playback: 0 } });
  expect(result.summary.segments[0].warnings).not.toContain('记录期间存在暂停或静音状态。');
});

it('正常发送时的零帧与背压仍计入摘要，不把卡顿过滤掉', async () => {
  const zero = snapshot();
  zero.streams[0].sourceFps = 0;
  zero.streams[0].layers[0].fps = 0;
  Object.assign(zero.streams[0].nativeInputInterval!, { receivedFrames: 100, submittedFrames: 0,
    backpressureDroppedFrames: 100, receivedFps: 50, submittedFps: 0, backpressureDropRate: 100 });
  collect.mockResolvedValueOnce(zero).mockResolvedValueOnce(zero);
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(2000);
  report.stop(); await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(result.summary.segments[0]).toMatchObject({ validSampleCounts: { sourceFps: 1, pageSubmittedFps: 1 },
    typicalFps: { source: 0, pageSubmitted: 0, encodingLayers: [{ typicalFps: 0 }] }, pageBackpressureDropRate: 100 });
});

it('未知指标保留null，不把非有限数值或原始异常当成有效统计', () => {
  const input = snapshot(); input.streams[0].sourceFps = NaN;
  input.streams[0].layers[0].encoder = 'https://private/path?token=secret';
  const exported = diagnosticReportSample(input, new Map());
  expect(exported.streams[0].sourceFps).toBeNull();
  expect(exported.streams[0].layers[0].encoder).toBeNull();
  expect(exported.native).toBeNull();
});

it('新增诊断只导出版本、后端和计数，不导出会话、帧对象或附加身份字段', () => {
  const input = snapshot();
  input.native = { helperVersion: '32.2.2', captureBackend: 'obsLibobs', state: 'running',
    sessionId: 'private-native-session', available: true, sourceKind: 'window' } as NativeCaptureDiagnostics;
  input.streams[0].nativeInput = { sessionId: 'private-session', receivedFrames: 10, submittedFrames: 7, completedWrites: 6,
    totalPendingMs: 14, totalWriteMs: 60,
    backpressureDroppedFrames: 2, suspendedDroppedFrames: 1, writeFailures: 0,
    pendingWrite: true, firstFrameMs: 20, requestedFrameRate: 120, captureFrameRate: 30, deliveryFrameRate: 30, frameRateAdjustmentFailed: true };
  Object.assign(input.streams[0].nativeInput!, { frame: { secret: 'private-frame' }, sessionId: 'private-session' });
  Object.assign(input.streams[0].subscription, { identity: 'private-identity' });
  const exported = diagnosticReportSample(input, new Map());
  expect(exported.native).toMatchObject({ helperVersion: '32.2.2', captureBackend: 'obsLibobs' });
  expect(exported.streams[0].nativeInput).toEqual({ receivedFrames: 10, submittedFrames: 7, completedWrites: 6,
    backpressureDroppedFrames: 2, suspendedDroppedFrames: 1, writeFailures: 0,
    pendingWrite: true, firstFrameMs: 20, requestedFrameRate: 120, captureFrameRate: 30, deliveryFrameRate: 30, frameRateAdjustmentFailed: true });
  expect(exported.streams[0].layers[0].active).toBe(true);
  expect(JSON.stringify(exported)).not.toMatch(/private|secret|sessionId/);
});

it('观看需求变化会分段，短暂暂停再恢复不混入平均帧率，导出不包含内部标识', async () => {
  const sample = snapshot();
  sample.streams[0].direction = '接收';
  Object.assign(sample.streams[0].layers[0], { decoder: 'D3D11VideoDecoder', powerEfficientDecoder: false,
    averageDecodeMs: 0.5, freezeCount: 2, totalFreezeDurationMs: 500 });
  sample.streams[0].viewing = { revision: 1, registeredViews: 1, visibleViews: 1, inactiveViews: 0,
    hiddenWindowViews: 0, offscreenViews: 0, requestedQuality: 'high' };
  collect.mockImplementation(async () => structuredClone(sample));
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(2000);
  sample.streams[0].viewing.revision = 3;
  sample.streams[0].viewing.recoveryRefreshes = 1;
  await vi.advanceTimersByTimeAsync(2000);
  sample.streams[0].viewing = { ...sample.streams[0].viewing, revision: 4, visibleViews: 0,
    hiddenWindowViews: 1, requestedQuality: null };
  await vi.advanceTimersByTimeAsync(2000);
  report.stop(); await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  const resumed = result.samples[2].streams[0];
  expect(result.samples[1].streams[0].layers[0]).toMatchObject({ decoder: 'D3D11VideoDecoder',
    powerEfficientDecoder: false, averageDecodeMs: 0.5, freezeCount: 2, totalFreezeDurationMs: 500 });
  expect(result.summary.segments[0].typicalFps.encodingLayers[0]).toMatchObject({ typicalDecodeMs: 0.5,
    decoderImplementations: ['D3D11VideoDecoder'], powerEfficientDecoderValues: [false] });
  expect(resumed.segmentReason).toBe('viewing-change');
  expect(resumed.layers[0].fps).toBeNull();
  expect(resumed.layers[0].averageDecodeMs).toBeNull();
  expect(result.samples[1].streams[0].viewing).not.toHaveProperty('recoveryRefreshes');
  expect(resumed.viewing).toMatchObject({ visibleViews: 1, requestedQuality: 'high', recoveryRefreshes: 1 });
  expect(resumed.viewing).not.toHaveProperty('revision');
  expect(result.summary.segments.at(-1).warnings).toContain('本机没有可见观看位置，主动暂停接收，不作为卡顿。');
});

it('自动恢复失败保留最后确认帧率并在摘要提示，不把用户目标当作已应用', async () => {
  const next = snapshot();
  next.streams[0].nativeInput = { sessionId: 'session', receivedFrames: 10, submittedFrames: 7, completedWrites: 6,
    totalPendingMs: 14, totalWriteMs: 60,
    backpressureDroppedFrames: 2, suspendedDroppedFrames: 1, writeFailures: 0,
    pendingWrite: false, firstFrameMs: 20, requestedFrameRate: 120, captureFrameRate: 30, deliveryFrameRate: 30, frameRateAdjustmentFailed: true };
  collect.mockResolvedValue(next);
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(2000); report.stop(); await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(result.schemaVersion).toBe(15);
  expect(result.samples[1].streams[0].nativeInput).toMatchObject({ requestedFrameRate: 120, captureFrameRate: 30, frameRateAdjustmentFailed: true });
  expect(result.summary.segments[0].warnings).toContain('采集帧率自动调整失败，保留最后确认的运行目标；不代表已恢复用户帧率。');
});

it('OBS 摘要分开记录宿主、页面和编码帧率，纹理桥丢帧只取本段增量', async () => {
  const first = snapshot();
  first.native = { helperVersion: '32.2.2', captureBackend: 'obsLibobs', state: 'running',
    sessionId: 'private-obs-session', captureSuspended: false, frameWidth: 1920, frameHeight: 1080,
    framesReceived: 200, framesProcessed: 180, obsBridgeDroppedFrames: 20 } as NativeCaptureDiagnostics;
  first.native.microphoneCapture = { sourceState: 1, sourceFrames: 48000, framesReceived: 47040, pushToTalk: true, transmissionAllowed: false };
  Object.assign(first.native.microphoneCapture, { device: 'private-device' });
  first.native.microphoneDelivery = { pipeReadPackets: 120, lastPipeReadAgeMs: 8, maxPipeReadGapMs: 1250,
    lastMainStallMs: 1100, lastMainStallAgeMs: 35, mainStallWindowMs: 1350, mainStallThreadCpuMs: 0,
    mainStallContext: { windowChangeAgeMs: 40, captureStartAgeMs: 12300, suspensionChangeAgeMs: 0, suspended: true,
      textureSyncStage: 'import', textureSyncMs: 115, textureSyncAgeMs: 12, textureAckMs: 250, textureAckAgeMs: 5 },
    hostDroppedChunks: 95, hostDropSampleAgeMs: 0,
    lastDropAgeMs: 18, lastDropPipeGapMs: 9, lastDropBatchChunks: 1, lastDropAckWaitMs: 320,
    acknowledgedChunks: 100, maxAckMs: 330, deliveryDroppedChunks: 16, rendererDroppedChunks: 3, workletDroppedChunks: 1, queuedChunks: 2, recoveredAudioMs: 75,
    workletUnderrunEvents: 2, workletUnderrunMs: 50, maxWorkletUnderrunMs: 40 };
  Object.assign(first.native.microphoneDelivery, { device: 'private-device' });
  Object.assign(first.native.microphoneDelivery.mainStallContext!, { title: 'private-title' });
  first.native.obsRender = { configuration: 1, elapsedMs: 2000, totalFrames: 120, laggedFrames: 0,
    activeFps: 60, averageRenderMs: 1 };
  Object.assign(first.native.obsRender, { windowTitle: 'private-title', luid: 'private-device' });
  first.streams[0].sessionKey = 'private-obs-session';
  first.streams[0].nativeInput = { sessionId: 'private-obs-session', receivedFrames: 180, submittedFrames: 160,
    totalPendingMs: 320, totalWriteMs: 1600,
    backpressureDroppedFrames: 20, suspendedDroppedFrames: 0, completedWrites: 160, writeFailures: 0,
    pendingWrite: false, firstFrameMs: 30,
    requestedFrameRate: 120, captureFrameRate: 30, deliveryFrameRate: 30, frameRateAdjustmentFailed: false };
  const next = structuredClone(first);
  Object.assign(next.native!, { framesReceived: 320, framesProcessed: 270, obsBridgeDroppedFrames: 50 });
  Object.assign(next.native!.obsRender!, { elapsedMs: 4000, totalFrames: 240, laggedFrames: 4, averageRenderMs: 2 });
  next.obsRenderInterval = { elapsedMs: 2000, totalFrames: 120, laggedFrames: 4, renderedFps: 58, laggedPercent: 3.33 };
  next.nativeInterval = { elapsedMs: 2000, framesReceived: 120, framesProcessed: 90, receivedFps: 60, processedFps: 45,
    averageGpuCopyMs: 1.3, averageTextureTransferMs: 0.8 };
  next.streams[0].sourceFps = 40;
  Object.assign(next.streams[0].nativeInput!, { receivedFrames: 264, submittedFrames: 240, backpressureDroppedFrames: 24 });
  next.streams[0].nativeInputInterval = { elapsedMs: 2000, receivedFrames: 84, submittedFrames: 80,
    averagePendingMs: 1.2, averageWriteMs: 1.9,
    backpressureDroppedFrames: 4, receivedFps: 42, submittedFps: 40, backpressureDropRate: 4.8 };
  next.streams[0].layers[0].fps = 39;
  collect.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(2000);
  report.stop(); await report.save('');
  const text = exportDiagnosticReport.mock.calls[0][0];
  const result = JSON.parse(text);
  expect(result.schemaVersion).toBe(15);
  expect(result.summary.segments).toHaveLength(1);
  expect(result.samples[0].native).toMatchObject({ helperVersion: '32.2.2', captureBackend: 'obsLibobs' });
  expect(result.samples[0].native.microphoneCapture).toEqual({ sourceState: 1, sourceFrames: 48000, framesReceived: 47040, pushToTalk: true, transmissionAllowed: false, processingMetrics: null });
  expect(result.samples[0].native.microphoneDelivery).toMatchObject({ lastMainStallMs: 1100,
    mainStallWindowMs: 1350, mainStallThreadCpuMs: 0,
    lastDropAgeMs: 18, lastDropPipeGapMs: 9, lastDropBatchChunks: 1, lastDropAckWaitMs: 320,
    acknowledgedChunks: 100, maxAckMs: 330, hostDroppedChunks: 95, deliveryDroppedChunks: 16, rendererDroppedChunks: 3, workletDroppedChunks: 1, recoveredAudioMs: 75,
    workletUnderrunEvents: 2, workletUnderrunMs: 50, maxWorkletUnderrunMs: 40 });
  expect(result.samples[0].native.microphoneDelivery.mainStallContext).toEqual({
    windowChangeAgeMs: 40, captureStartAgeMs: 12300, suspensionChangeAgeMs: 0, suspended: true,
    textureSyncStage: 'import', textureSyncMs: 115, textureSyncAgeMs: 12, textureAckMs: 250, textureAckAgeMs: 5,
  });
  expect(result.samples[0].native.microphoneDelivery).not.toHaveProperty('device');
  expect(result.summary.segments[0]).toMatchObject({ captureMode: 'obsLibobs',
    typicalFrameTimingMs: { gpuCopy: 1.3, textureTransfer: 0.8, pending: 1.2, write: 1.9 },
    typicalFps: { nativeCapture: 60, nativeProcessed: 45, pageReceived: 42, pageSubmitted: 40,
      encodingLayers: [{ typicalFps: 39 }] } });
  expect(result.summary.segments[0].observations).toContain('记录期间 OBS 纹理桥累计丢帧 30（槽位忙或 GPU 等待跳过）。');
  expect(result.summary.segments[0].warnings).toContain('OBS 帧计数截至宿主事件发出，不代表 Electron 已成功导入纹理或 LiveKit 已编码。');
  expect(result.samples.map((sample: { native: { obsBridgeDroppedFrames: number } }) => sample.native.obsBridgeDroppedFrames))
    .toEqual([20, 50]);
  expect(text).not.toContain('private-obs-session');
  expect(text).not.toMatch(/private-title|private-device|windowTitle|luid/);
  expect(result.samples[1].obsRenderInterval).toEqual(next.obsRenderInterval);
  expect(result.samples[1].native.obsRender).toEqual({ configuration: 1, elapsedMs: 4000, totalFrames: 240,
    laggedFrames: 4, activeFps: 60, averageRenderMs: 2 });
  expect(result.summary.segments[0].obsRender).toEqual({ typicalFps: 58, typicalRenderMs: 1.5, validSamples: 1,
    averageValidSamples: 2, totalFrames: 120, laggedFrames: 4, laggedPercent: 3.33 });
  expect(result.summary.segments[0].evidence).toContainEqual({ stage: 'OBS 渲染', available: true });
});

it('相同来源与画质的 OBS 重设也另起分段，首区间及无法匹配的本机统计不混入摘要', async () => {
  const first = snapshot();
  first.native = { state: 'running', sessionId: 'private-session', captureBackend: 'obsLibobs',
    obsRender: { configuration: 1, elapsedMs: 4000, totalFrames: 240, laggedFrames: 0,
      activeFps: 60, averageRenderMs: 1 } } as NativeCaptureDiagnostics;
  first.streams[0].nativeInput = { sessionId: 'private-session' } as NonNullable<typeof first.streams[0]['nativeInput']>;
  first.obsRenderInterval = { elapsedMs: 2000, totalFrames: 120, laggedFrames: 0, renderedFps: 60, laggedPercent: 0 };
  const second = structuredClone(first);
  second.native!.obsRender!.configuration = 2;
  second.obsRenderInterval!.renderedFps = 999;
  const third = structuredClone(second);
  third.native!.sessionId = 'another-session';
  const { report, exportDiagnosticReport } = setup();
  collect.mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
  report.start(); await vi.advanceTimersByTimeAsync(4000); report.stop(); await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(result.samples[1].streams[0].segmentReason).toBe('render-configuration-change');
  expect(result.samples[1].obsRenderInterval).toBeNull();
  expect(result.samples[2].nativeVideoSessionMatched).toBe(false);
  expect(result.summary.segments.every((segment: { obsRender: { typicalFps: number | null; totalFrames: number | null } }) =>
    segment.obsRender.typicalFps === null && segment.obsRender.totalFrames === null)).toBe(true);
});

it('首样本缺失的 OBS 配置在可用后补记，暂时缺失不分段也不抹掉已知编号', async () => {
  const first = snapshot();
  first.native = { state: 'running', sessionId: 'private-session', captureBackend: 'obsLibobs',
    obsRender: null } as NativeCaptureDiagnostics;
  first.streams[0].nativeInput = { sessionId: 'private-session' } as NonNullable<typeof first.streams[0]['nativeInput']>;
  const known = structuredClone(first);
  known.native!.obsRender = { configuration: 1, elapsedMs: 4000, totalFrames: 240, laggedFrames: 0,
    activeFps: 60, averageRenderMs: 1 };
  const reset = structuredClone(known);
  reset.native!.obsRender!.configuration = 2;
  reset.obsRenderInterval = { elapsedMs: 2000, totalFrames: 120, laggedFrames: 0, renderedFps: 999, laggedPercent: 0 };
  collect.mockResolvedValueOnce(first).mockResolvedValueOnce(known).mockResolvedValueOnce(structuredClone(first))
    .mockResolvedValueOnce(reset);
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(6000); report.stop(); await report.save('');
  const result = JSON.parse(exportDiagnosticReport.mock.calls[0][0]);
  expect(result.samples.map((sample: { streams: { segmentReason: string }[] }) => sample.streams[0].segmentReason))
    .toEqual(['initial', 'continuation', 'continuation', 'render-configuration-change']);
  expect(result.summary.segments).toHaveLength(2);
  expect(result.samples[3].obsRenderInterval).toBeNull();
  expect(result.summary.segments[1].obsRender.typicalFps).toBeNull();
});

it('导出失败保留原记录，采样处理中不会重复启动或积压任务', async () => {
  const { report, exportDiagnosticReport } = setup();
  report.start(); await vi.advanceTimersByTimeAsync(0); report.stop();
  exportDiagnosticReport.mockRejectedValueOnce(new Error('disk full'));
  await report.save('');
  expect(report.error.value).toContain('无法导出'); expect(report.sampleCount.value).toBe(1);
  let finish!: (sample: MediaDiagnosticsSnapshot) => void;
  collect.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  report.start();
  const count = collect.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000); report.start();
  expect(collect).toHaveBeenCalledTimes(count);
  report.stop(); finish(snapshot()); await vi.advanceTimersByTimeAsync(0);
});

it('自动记录达到体积预算时淘汰旧样本而不停采样，导出仍在容量限制内', async () => {
  collect.mockImplementation(async () => {
    const result = snapshot();
    result.streams[0].layers = Array.from({ length: 1000 }, () => result.streams[0].layers[0]);
    return result;
  });
  const { report, exportDiagnosticReport } = setup(true);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(report.recording.value).toBe(true);
  expect(report.discardedSamples.value).toBeGreaterThan(0);
  expect(report.sampleCount.value).toBeGreaterThan(0);
  expect(report.sampleCount.value).toBeLessThan(60);
  await report.save('');
  expect(new TextEncoder().encode(exportDiagnosticReport.mock.calls[0][0]).byteLength).toBeLessThan(8 * 1024 * 1024);
});

it('自动记录跨房间时相同身份不继承上个房间的统计区间', async () => {
  const { report, room, exportDiagnosticReport } = setup(true);
  await vi.advanceTimersByTimeAsync(2000);
  room.value = {} as Room;
  await vi.advanceTimersByTimeAsync(0);
  await report.save('');
  const samples = JSON.parse(exportDiagnosticReport.mock.calls[0][0]).samples;
  expect(samples.at(-1).streams[0].member).toBe(samples[0].streams[0].member);
  expect(samples.at(-1).streams[0].segmentReason).toBe('initial');
  expect(samples.at(-1).streams[0].segmentId).not.toBe(samples[0].streams[0].segmentId);
  expect(samples.at(-1).streams[0].sourceFps).toBeNull();
  expect(samples.at(-1).streams[0].nativeInputInterval).toBeNull();
});

it('统计体积达到预算时结束，保留已收集的报告供导出', async () => {
  collect.mockImplementation(async () => {
    const result = snapshot();
    result.streams[0].layers = Array.from({ length: 1000 }, () => result.streams[0].layers[0]);
    return result;
  });
  const { report, exportDiagnosticReport } = setup();
  report.start();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(report.reason.value).toBe('limit');
  expect(report.sampleCount.value).toBeGreaterThan(0);
  expect(report.sampleCount.value).toBeLessThan(60);
  await report.save('');
  expect(new TextEncoder().encode(exportDiagnosticReport.mock.calls[0][0]).byteLength).toBeLessThan(8 * 1024 * 1024);
});
