import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { effectScope, shallowRef } from 'vue';
import { Track, VideoQuality, type Participant, type RemoteTrackPublication, type Room } from 'livekit-client';
import { createMediaDiagnosticsSampler, type MediaDiagnosticsSnapshot } from './mediaDiagnostics';
import { observeScreenShareView } from '../rtc/screenShareViewing';
import { observeFrameTiming } from './videoFrameTiming';
import { diagnosticReportSample, useDiagnosticReport } from './useDiagnosticReport';

const { buildTimeline } = createRequire(import.meta.url)('../../../../scripts/rtc-timeline.cjs');

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('同轮两条音轨按各自的 WebRTC 统计时刻进入导出时间线', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T04:00:00Z'));
  const start = Date.now();
  const { room, local } = setup();
  const track = (id: string, type: 'inbound-rtp' | 'outbound-rtp', delay: number) => {
    const report = () => new Map([[id, { id, type, kind: 'audio', timestamp: Date.now(),
      packetsSent: Date.now() === start ? 100 : 200, packetsReceived: Date.now() === start ? 100 : 190,
      packetsLost: Date.now() === start ? 0 : 10 }]]);
    return { mediaStreamTrack: { id, getSettings: () => ({}) }, getRTCStatsReport: vi.fn(async () => report())
      .mockImplementationOnce(async () => report())
      .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(report()), delay))) };
  };
  const inbound = track('inbound', 'inbound-rtp', 700);
  const outbound = track('outbound', 'outbound-rtp', 200);
  Object.assign(local, { getTrackPublication: (source: Track.Source) => source === Track.Source.Microphone ? { track: outbound } : undefined });
  const remote = { identity: 'remote', getTrackPublication: (source: Track.Source) =>
    source === Track.Source.Microphone ? { track: inbound } : undefined } as unknown as Participant;
  const participants = [room.localParticipant, remote];
  const sampler = createMediaDiagnosticsSampler();
  await sampler.collect(room, participants);
  await vi.advanceTimersByTimeAsync(2_000);
  const pending = sampler.collect(room, participants);
  await vi.advanceTimersByTimeAsync(700);
  const sample = diagnosticReportSample(await pending, new Map());
  expect(sample.time).toBe(new Date(start + 2_000).toISOString());
  const rows = buildTimeline({ reports: [{ label: '本机', report: { samples: [sample] } }], samples: [], events: [],
    from: -Infinity, to: Infinity });
  expect(rows).toMatchObject([
    { at: start + 2_200, span: 2_200, rtp: '发 100' },
    { at: start + 2_700, span: 2_700, rtp: '收 90 / 丢 10（10.0%）' },
  ]);
});

it('旧房间的轨道不回包时仍读取本机进程并在下一周期记录新房间', async () => {
  vi.useFakeTimers();
  const old = setup();
  const next = setup();
  vi.stubGlobal('localStorage', { getItem: () => null });
  let release!: () => void;
  old.track.getRTCStatsReport.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve(new Map());
  }));
  next.local.identity = 'next-room';
  const room = shallowRef(old.room);
  const scope = effectScope();
  const report = scope.run(() => useDiagnosticReport({ room: () => room.value, automaticDefault: false,
    participants: () => (room.value === old.room ? old : next).participants.slice(0, 1),
    settings: () => ({ quality: 'standard', customQuality: { resolution: 1080, fps: 60 }, inputGain: 1, outputVolume: 1,
      screenShareVolume: 1, voiceVolumeBalance: false, lowLatency: true, noiseSuppression: true, autoGainControl: true,
      voiceEnhancement: true, echoCancellation: false, viewerCount: 1 }) }))!;
  try {
    report.setViewing(true);
    room.value = next.room;
    await vi.advanceTimersByTimeAsync(0);
    expect(old.track.getRTCStatsReport).toHaveBeenCalledOnce();
    expect(next.bridge.getProcessMetrics).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(report.latest.value?.streams[0].identity).toBe('next-room');
    report.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(report.sampleCount.value).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(report.latest.value?.streams[0].identity).toBe('next-room');
    expect(report.sampleCount.value).toBe(1);
  } finally { scope.stop(); }
});

it('超时的轨道和进程标缺采，保留健康轨道和采集统计，原请求结束前不重发', async () => {
  vi.useFakeTimers();
  const { room, participants, local, track, bridge } = setup();
  let releaseTrack!: () => void;
  let releaseProcess!: () => void;
  track.getRTCStatsReport.mockImplementationOnce(() => new Promise(resolve => { releaseTrack = () => resolve(new Map()); }));
  const staleProcess = { cpuPercent: 99, memoryMb: 120, entries: [] };
  bridge.getProcessMetrics.mockImplementationOnce(() => new Promise(resolve => { releaseProcess = () => resolve(staleProcess); }));
  const healthy = { ...local, identity: 'healthy', getTrackPublication: (source: Track.Source) => source === Track.Source.ScreenShare
    ? { track: { ...track, mediaStreamTrack: { ...track.mediaStreamTrack, id: 'healthy' }, getRTCStatsReport: async () => new Map() } }
    : undefined } as unknown as Participant;
  const visible = [participants[0], healthy];
  const collected = vi.fn<(snapshot: MediaDiagnosticsSnapshot) => void>();
  const pending = createMediaDiagnosticsSampler().collect(room, visible).then(collected);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(collected).toHaveBeenCalledOnce();
  const result = collected.mock.calls[0][0];
  expect(result).toMatchObject({ process: null, native: { state: 'running' }, streams: [{ identity: 'healthy' }] });
  expect(result.failures).toEqual(expect.arrayContaining(['videoStatsUnavailable', 'processMetricsUnavailable']));
  await pending;
  const sampler = createMediaDiagnosticsSampler();
  const skipped = await sampler.collect(room, visible);
  expect(skipped.streams.map(stream => stream.identity)).toEqual(['healthy']);
  expect(track.getRTCStatsReport).toHaveBeenCalledOnce();
  expect(bridge.getProcessMetrics).toHaveBeenCalledOnce();
  releaseTrack(); releaseProcess();
  await vi.advanceTimersByTimeAsync(0);
  expect(result.process).toBeNull();
  expect(result.streams).toHaveLength(1);
  const recovered = await sampler.collect(room, visible);
  expect(recovered.streams).toHaveLength(2);
  expect(recovered.process?.cpuPercent).toBe(3);
});

it('未入房的自动诊断只读取进程统计，不访问旧成员轨道或启动原生诊断', async () => {
  const { bridge, participants, track } = setup();
  const result = await createMediaDiagnosticsSampler().collect(null, participants);
  expect(result.streams).toEqual([]);
  expect(result.audio).toEqual([]);
  expect(result.participantCount).toBe(0);
  expect(result.process).toEqual({ cpuPercent: 3, memoryMb: 120, entries: [] });
  expect(bridge.getProcessMetrics).toHaveBeenCalledOnce();
  expect(bridge.getNativeMediaDiagnostics).not.toHaveBeenCalled();
  expect(track.getRTCStatsReport).not.toHaveBeenCalled();
});

it('收发两端共享诊断编号相同，重新发布后更换编号', async () => {
  const { room, local, track } = setup();
  const publishing = { track, trackSid: 'TR_VSabcdefgh1234' };
  const receiving = { trackSid: publishing.trackSid, isEnabled: false, isSubscribed: false };
  local.getTrackPublication = source => source === Track.Source.ScreenShare ? publishing : undefined;
  const remote = { identity: 'remote', getTrackPublication: (source: Track.Source) =>
    source === Track.Source.ScreenShare ? receiving : undefined };
  const participants = [local, remote] as unknown as Participant[];
  const senderSampler = createMediaDiagnosticsSampler();
  const receiverSampler = createMediaDiagnosticsSampler();
  const sample = async () => {
    const [sent, received] = await Promise.all([
      senderSampler.collect(room, [participants[0]]), receiverSampler.collect(room, [participants[1]]),
    ]);
    return {
      sent: sent.streams.find(stream => stream.direction === '发送'),
      received: received.streams.find(stream => stream.direction === '接收'),
    };
  };
  const first = await sample();
  const reference = first.sent?.shareReference;
  expect(reference).toMatch(/^[0-9a-f]{24}$/);
  expect(first.received?.shareReference).toBe(reference);
  expect(first.received?.subscription.subscribed).toBe(false);

  publishing.trackSid = 'TR_VSabcdefgh5678';
  receiving.trackSid = publishing.trackSid;
  const next = await sample();
  expect(next.sent?.shareReference).toMatch(/^[0-9a-f]{24}$/);
  expect(next.sent?.shareReference).not.toBe(reference);
  expect(next.received?.shareReference).toBe(next.sent?.shareReference);
});

it('同一次麦克风发布可以跨报告配对，重新发布更换编号', async () => {
  const { room, local, track } = setup();
  const publishing = { track, trackSid: 'TR_AMabcdefgh1234' };
  const receiving = { track, trackSid: publishing.trackSid };
  local.getTrackPublication = source => source === Track.Source.Microphone ? publishing : undefined;
  const remote = { identity: 'other', getTrackPublication: (source: Track.Source) =>
    source === Track.Source.Microphone ? receiving : undefined } as unknown as Participant;
  const sender = createMediaDiagnosticsSampler();
  const receiver = createMediaDiagnosticsSampler();
  const first = (await sender.collect(room, [local] as unknown as Participant[])).audio[0].microphoneReference;
  expect(first).toMatch(/^[0-9a-f]{24}$/);
  expect((await receiver.collect(room, [remote])).audio[0].microphoneReference).toBe(first);
  receiving.trackSid = 'TR_AMabcdefgh5678';
  expect((await receiver.collect(room, [remote])).audio[0].microphoneReference).not.toBe(first);
  receiving.trackSid = 'TR_VSabcdefgh1234';
  expect((await receiver.collect(room, [remote])).audio[0].microphoneReference).toBeUndefined();
});

it('播放统计读取独立窗口的视频，不误用后台主窗口的大画面', async () => {
  const { room, local, track } = setup();
  let now = 1000, frames = 20;
  vi.stubGlobal('performance', { now: () => now });
  // 不同窗口的 video 不是主窗口 HTMLVideoElement 的实例。
  vi.stubGlobal('HTMLVideoElement', class MainWindowVideo {});
  const visible = { tagName: 'VIDEO', isConnected: true, ownerDocument: { hidden: false }, clientWidth: 640,
    getBoundingClientRect: () => ({ width: 640, height: 360 }),
    getVideoPlaybackQuality: () => ({ totalVideoFrames: frames, droppedVideoFrames: 0 }) };
  const hidden = { ...visible, ownerDocument: { hidden: true }, clientWidth: 1920,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 999, droppedVideoFrames: 0 }) };
  Object.assign(track, { attachedElements: [hidden, visible] });
  const sampler = createMediaDiagnosticsSampler();
  const first = await sampler.collect(room, [local] as unknown as Participant[]);
  expect(first.streams[0]).toMatchObject({ playbackFrames: 20, playbackFps: null });
  now = 3000; frames = 140;
  expect((await sampler.collect(room, [local] as unknown as Participant[])).streams[0]).toMatchObject({ playbackFrames: 140, playbackFps: 60 });
  visible.ownerDocument.hidden = true;
  expect((await sampler.collect(room, [local] as unknown as Participant[])).streams[0].playbackFps).toBeNull();
});

it('主窗口留在设置页时不采样其隐藏大画面，只读取仍可见的独立窗', async () => {
  const { room, track } = setup();
  const viewWindow = Object.assign(new EventTarget(), { IntersectionObserver: class { observe() {} disconnect() {} } });
  const page = Object.assign(new EventTarget(), { hidden: false, visibilityState: 'visible', defaultView: viewWindow });
  const video = (width: number, frames: number) => ({ tagName: 'VIDEO', isConnected: true, ownerDocument: page,
    clientWidth: width, getBoundingClientRect: () => ({ width, height: 360 }), getClientRects: () => [{}],
    getVideoPlaybackQuality: () => ({ totalVideoFrames: frames, droppedVideoFrames: 0 }) }) as unknown as HTMLVideoElement;
  const main = video(1920, 999), popup = video(640, 25);
  Object.assign(track, { attachedElements: [main, popup] });
  const publication = { track, isEnabled: true, setEnabled() {}, setVideoQuality() {} } as unknown as RemoteTrackPublication;
  const remote = { identity: 'remote', name: '朋友', getTrackPublication: (source: Track.Source) =>
    source === Track.Source.ScreenShare ? publication : undefined } as unknown as Participant;
  const mainView = observeScreenShareView(publication, main, VideoQuality.HIGH, false);
  const popupView = observeScreenShareView(publication, popup, VideoQuality.HIGH);
  let now = 1000;
  vi.stubGlobal('performance', { now: () => now });
  const timing = observeFrameTiming(popup);
  try {
    const sampler = createMediaDiagnosticsSampler();
    expect((await sampler.collect(room, [remote])).streams[0]).toMatchObject({ playbackFrames: 25,
      viewing: { visibleViews: 1, inactiveViews: 1 } });
    timing.record({ captureTime: 900, receiveTime: 970, expectedDisplayTime: 1020 } as VideoFrameCallbackMetadata);
    timing.record({ receiveTime: 1000, expectedDisplayTime: 1070 } as VideoFrameCallbackMetadata);
    timing.record({ receiveTime: 1200, expectedDisplayTime: 1180 } as VideoFrameCallbackMetadata);
    timing.record({ expectedDisplayTime: 1300 } as VideoFrameCallbackMetadata);
    now += 2000;
    Object.assign(popup, { getVideoPlaybackQuality: () => ({ totalVideoFrames: 29, droppedVideoFrames: 0 }) });
    const measured = await sampler.collect(room, [remote]);
    expect(diagnosticReportSample(measured, new Map()).streams[0].frameTiming).toEqual({
      received: 2, captured: 1, receiveToDisplayMs: 60, estimatedCaptureToDisplayMs: 120 });
    const rebound = observeFrameTiming(popup);
    timing.stop();
    rebound.record({ receiveTime: 3000, expectedDisplayTime: 3075 } as VideoFrameCallbackMetadata);
    now += 2000;
    Object.assign(popup, { getVideoPlaybackQuality: () => ({ totalVideoFrames: 30, droppedVideoFrames: 0 }) });
    expect((await sampler.collect(room, [remote])).streams[0].frameTiming).toBeNull();
    rebound.stop();
    popupView.setActive(false);
    expect((await sampler.collect(room, [remote])).streams[0].playbackFrames).toBeNull();
  } finally { timing.stop(); mainView.stop(); popupView.stop(); }
});

it('OBS 延误时隙不算成功渲染，使用宿主实际区间，预热均值不进入统计', async () => {
  const { room, local, bridge } = setup();
  const sampler = createMediaDiagnosticsSampler();
  const sample = async (render: ObsRenderDiagnostics) => {
    bridge.getNativeMediaDiagnostics.mockResolvedValueOnce({ state: 'running', captureBackend: 'obsLibobs',
      sessionId: 'current', obsRender: render } as NativeCaptureDiagnostics);
    return sampler.collect(room, [local] as unknown as Participant[]);
  };
  const render = { configuration: 1, elapsedMs: 500, totalFrames: 100, laggedFrames: 1,
    activeFps: null, averageRenderMs: null };
  expect((await sample(render)).obsRenderInterval).toBeNull();
  const ready = { ...render, elapsedMs: 2500, totalFrames: 250, laggedFrames: 10, activeFps: 59, averageRenderMs: 1.5 };
  expect((await sample(ready)).obsRenderInterval).toBeNull();
  vi.stubGlobal('performance', { now: () => -99999 });
  const next = await sample({ ...ready, elapsedMs: 5000, totalFrames: 400, laggedFrames: 14 });
  expect(next.obsRenderInterval).toEqual({ elapsedMs: 2500, totalFrames: 150, laggedFrames: 4,
    renderedFps: 58, laggedPercent: 2.67 });
});

it('OBS 启停、重设配置、暂停恢复、计数重置和读取缺口均重新建立基线', async () => {
  const { room, local, bridge } = setup();
  const sampler = createMediaDiagnosticsSampler();
  let native = { state: 'running', captureBackend: 'obsLibobs', sessionId: 'first', captureSuspended: false,
    obsRender: { configuration: 1, elapsedMs: 2000, totalFrames: 100, laggedFrames: 0, activeFps: 60, averageRenderMs: 1 } };
  const sample = async () => {
    bridge.getNativeMediaDiagnostics.mockResolvedValueOnce(native as NativeCaptureDiagnostics);
    return sampler.collect(room, [local] as unknown as Participant[]);
  };
  const advance = () => { native.obsRender.elapsedMs += 2000; native.obsRender.totalFrames += 120; };
  expect((await sample()).obsRenderInterval).toBeNull();
  advance(); expect((await sample()).obsRenderInterval?.renderedFps).toBe(60);
  native.obsRender.configuration++;
  advance(); expect((await sample()).obsRenderInterval).toBeNull();
  advance(); expect((await sample()).obsRenderInterval?.renderedFps).toBe(60);
  native.captureSuspended = true;
  advance(); expect((await sample()).obsRenderInterval).toBeNull();
  native.captureSuspended = false;
  advance(); expect((await sample()).obsRenderInterval).toBeNull();
  advance(); expect((await sample()).obsRenderInterval?.renderedFps).toBe(60);
  native.obsRender.totalFrames = 0;
  advance(); expect((await sample()).obsRenderInterval).toBeNull();
  native.sessionId = 'next';
  advance(); expect((await sample()).obsRenderInterval).toBeNull();
  advance(); expect((await sample()).obsRenderInterval?.renderedFps).toBe(60);
  bridge.getNativeMediaDiagnostics.mockRejectedValueOnce(new Error('unavailable'));
  expect((await sampler.collect(room, [local] as unknown as Participant[])).failures).toContain('nativeDiagnosticsUnavailable');
  advance(); expect((await sample()).obsRenderInterval).toBeNull();
  native = { ...native, state: 'idle' };
  expect((await sample()).obsRenderInterval).toBeNull();
});
function setup() {
  vi.stubGlobal('document', { hidden: false });
  const bridge = { getProcessMetrics: vi.fn(async () => ({ cpuPercent: 3, memoryMb: 120, entries: [] })),
    getNativeMediaDiagnostics: vi.fn(async () => ({ state: 'running' })) };
  vi.stubGlobal('window', { lycanDesktop: bridge });
  const track = { attachedElements: [], mediaStreamTrack: { id: 'track', getSettings: () => ({ width: 1920, height: 1080, frameRate: 60 }) },
    getRTCStatsReport: vi.fn(async () => new Map([
      ['source', { id: 'source', type: 'media-source', kind: 'video', trackIdentifier: 'track', framesPerSecond: 57 }],
      ['video', { id: 'video', type: 'outbound-rtp', kind: 'video', framesPerSecond: 55, frameWidth: 1920,
        frameHeight: 1080, framesEncoded: 100, bytesSent: 1000, timestamp: 1000, codecId: 'codec' }],
      ['codec', { id: 'codec', type: 'codec', mimeType: 'video/H264' }],
    ] as [string, Record<string, unknown>][])) };
  const local = { identity: 'self', name: '自己', isMicrophoneEnabled: false, isScreenShareEnabled: true,
    getTrackPublication: (source: Track.Source) => source === Track.Source.ScreenShare ? { track } : undefined };
  const bad = { identity: 'bad', name: '朋友', getTrackPublication: (source: Track.Source) => source === Track.Source.ScreenShare
    ? { track: { ...track, getRTCStatsReport: async () => { throw new Error('decode failed'); } } } : undefined };
  const room = { localParticipant: local, state: 'connected', options: { dynacast: true },
    remoteParticipants: new Map([['bad', bad]]) } as unknown as Room;
  return { bridge, track, local, room, participants: [local, bad] as unknown as Participant[] };
}

it('复用当前轨道统计补充网络反馈，不增加采样、连接或媒体采集', async () => {
  const { room, local, track, bridge } = setup();
  const stats = new Map([
    ['video', { id: 'video', type: 'outbound-rtp', kind: 'video', timestamp: 1000, transportId: 'transport',
      powerEfficientEncoder: false, encoderImplementation: 'OpenH264' }],
    ['transport', { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' }],
    ['pair', { id: 'pair', type: 'candidate-pair', state: 'succeeded', responsesReceived: 2, currentRoundTripTime: 0.004 }],
    ['rr', { id: 'rr', type: 'remote-inbound-rtp', localId: 'video', timestamp: 950,
      roundTripTime: 0.05, fractionLost: 0.01 }],
  ] as [string, Record<string, unknown>][]);
  track.getRTCStatsReport.mockResolvedValue(stats);
  const sampler = createMediaDiagnosticsSampler();
  const first = await sampler.collect(room, [local] as unknown as Participant[]);
  expect(first.streams[0].layers[0]).toMatchObject({ roundTripMs: 50, transportRoundTripMs: 4, receiverReportedLossPercent: 1,
    feedbackAgeMs: 50, powerEfficientEncoder: false });
  const next = await sampler.collect(room, [local] as unknown as Participant[]);
  expect(next.streams[0].layers[0]).toMatchObject({ roundTripMs: null, transportRoundTripMs: null, receiverReportedLossPercent: null });
  expect(track.getRTCStatsReport).toHaveBeenCalledTimes(2);
  expect(bridge.getNativeMediaDiagnostics).toHaveBeenCalledTimes(2);
});

it('首次样本显示等待统计，第二份样本按实际间隔计算编码前和编码FPS', async () => {
  const { room, participants, bridge } = setup();
  let now = 1000;
  vi.stubGlobal('performance', { now: () => now });
  bridge.getNativeMediaDiagnostics.mockResolvedValueOnce({ state: 'running', helperVersion: 'test',
    captureBackend: 'obsLibobs', sourceKind: 'window', frameWidth: 1920, frameHeight: 1080,
    framesReceived: 100, framesProcessed: 80 } as NativeCaptureDiagnostics)
    .mockResolvedValueOnce({ state: 'running', helperVersion: 'test',
      captureBackend: 'obsLibobs', sourceKind: 'window', frameWidth: 1920, frameHeight: 1080,
      framesReceived: 340, framesProcessed: 220 } as NativeCaptureDiagnostics);
  const track = room.localParticipant.getTrackPublication(Track.Source.ScreenShare)!.track!;
  track.getRTCStatsReport = vi.fn()
    .mockResolvedValueOnce(new Map([
      ['source', { id: 'source', type: 'media-source', kind: 'video', trackIdentifier: 'track', frames: 100, timestamp: 1000 }],
      ['video', { id: 'video', type: 'outbound-rtp', kind: 'video', frameWidth: 1920,
        frameHeight: 1080, framesEncoded: 100, bytesSent: 1000, timestamp: 1000, codecId: 'codec' }],
      ['codec', { id: 'codec', type: 'codec', mimeType: 'video/H264' }],
    ] as [string, Record<string, unknown>][]))
    .mockResolvedValueOnce(new Map([
      ['source', { id: 'source', type: 'media-source', kind: 'video', trackIdentifier: 'track', frames: 214, timestamp: 3000 }],
      ['video', { id: 'video', type: 'outbound-rtp', kind: 'video', frameWidth: 1920,
        frameHeight: 1080, framesEncoded: 210, bytesSent: 1000, timestamp: 3000, codecId: 'codec' }],
      ['codec', { id: 'codec', type: 'codec', mimeType: 'video/H264' }],
    ] as [string, Record<string, unknown>][]));
  const sampler = createMediaDiagnosticsSampler();
  const initial = await sampler.collect(room, participants);
  now = 3400;
  const result = await sampler.collect(room, participants);
  expect(result.streams).toHaveLength(1);
  expect(initial.streams[0]).toMatchObject({ sourceFps: null, layers: [{ fps: null, intervalMs: null }] });
  expect(result.streams[0]).toMatchObject({ target: { frameRate: 60 }, sourceFps: 57, sourceIntervalMs: 2000,
    playbackFps: null, layers: [{ fps: 55, intervalMs: 2000, codec: 'H264', bitrateKbps: 0 }] });
  expect(initial.nativeInterval).toBeNull();
  expect(result.nativeInterval).toMatchObject({ elapsedMs: 2400, framesReceived: 240, framesProcessed: 140,
    receivedFps: 100, processedFps: 58 });
  expect(result.failures).toContain('videoStatsUnavailable');
  expect(result).toMatchObject({ remoteParticipantCount: 1, roomState: 'connected', dynacast: true });
  expect(result.process).toEqual({ cpuPercent: 3, memoryMb: 120, entries: [] });
  expect(bridge.getNativeMediaDiagnostics).toHaveBeenCalledTimes(2);
});

it('本机没有媒体时不启动helper读取；进程统计失败明确标记，不能伪造零占用', async () => {
  const { room, local, bridge } = setup(); local.isScreenShareEnabled = false;
  bridge.getProcessMetrics.mockRejectedValueOnce(new Error('unavailable'));
  const result = await createMediaDiagnosticsSampler().collect(room, []);
  expect(bridge.getNativeMediaDiagnostics).not.toHaveBeenCalled();
  expect(result.native).toBeNull(); expect(result.process).toBeNull();
  expect(result.failures).toContain('processMetricsUnavailable');
});

it('同尺寸的新原生会话重新建立基线，不与旧会话计数相减', async () => {
  const { room, local, bridge } = setup();
  let now = 1000;
  vi.stubGlobal('performance', { now: () => now });
  const native = { state: 'running', helperVersion: 'test', captureBackend: 'obsLibobs',
    sourceKind: 'window', frameWidth: 1920, frameHeight: 1080 } as NativeCaptureDiagnostics;
  bridge.getNativeMediaDiagnostics.mockResolvedValueOnce({ ...native, sessionId: 'old', framesReceived: 20, framesProcessed: 10 } as NativeCaptureDiagnostics)
    .mockResolvedValueOnce({ ...native, sessionId: 'new', framesReceived: 100, framesProcessed: 50,
      textureTransfers: 40, totalTextureTransferMs: 100, obsRender: { totalGpuCopyUs: 50000 } } as NativeCaptureDiagnostics)
    .mockResolvedValueOnce({ ...native, sessionId: 'new', framesReceived: 340, framesProcessed: 170,
      textureTransfers: 140, totalTextureTransferMs: 260, obsRender: { totalGpuCopyUs: 350000 } } as NativeCaptureDiagnostics);
  const sampler = createMediaDiagnosticsSampler();
  expect((await sampler.collect(room, [local] as unknown as Participant[])).nativeInterval).toBeNull();
  now = 3000;
  expect((await sampler.collect(room, [local] as unknown as Participant[])).nativeInterval).toBeNull();
  now = 5000;
  expect((await sampler.collect(room, [local] as unknown as Participant[])).nativeInterval).toEqual({
    elapsedMs: 2000, framesReceived: 240, framesProcessed: 120, receivedFps: 120, processedFps: 60,
    averageGpuCopyMs: 2.5, averageTextureTransferMs: 1.6 });
});

it('轨道消失后清理差分缓存，旧对象重新出现的首样本不会沿用旧码率', async () => {
  const { room, participants, track } = setup();
  const sampler = createMediaDiagnosticsSampler();
  await sampler.collect(room, participants.slice(0, 1));
  await sampler.collect(room, []);
  track.getRTCStatsReport.mockResolvedValueOnce(new Map([['video', { id: 'video', type: 'outbound-rtp', kind: 'video',
    framesEncoded: 500, bytesSent: 9000, timestamp: 9000 }]]));
  const result = await sampler.collect(room, participants.slice(0, 1));
  expect(result.streams[0].layers[0].bitrateKbps).toBeNull();
});

it('只采样有限成员并说明省略数量，音频格式和丢包读取自当前轨道', async () => {
  const { room } = setup();
  const getRTCStatsReport = vi.fn(async () => new Map([['audio', { type: 'inbound-rtp', kind: 'audio', packetsLost: 3, jitter: 0.012 }]]));
  const participants = Array.from({ length: 40 }, (_, index) => {
    const track = { mediaStreamTrack: { id: `audio-${index}`, getSettings: () => ({ sampleRate: 48000, channelCount: 1 }) },
      getRTCStatsReport };
    return { identity: String(index), name: '', getTrackPublication: (source: Track.Source) =>
      source === Track.Source.Microphone ? { track } : undefined };
  }) as unknown as Participant[];
  const result = await createMediaDiagnosticsSampler().collect(room, participants);
  expect(result.participantCount).toBe(40); expect(result.omittedParticipants).toBe(8);
  expect(result.audio).toHaveLength(32);
  expect(getRTCStatsReport).toHaveBeenCalledTimes(32);
  expect(result.audio[0]).toMatchObject({ sampleRate: 48000, channels: 1, packetsLost: 3, jitterMs: 12 });
});

it('语音补偿区间在统计失败、静音和轨道移除后重新建立，避免把缺口算成正常', async () => {
  const { room } = setup();
  let stats = { id: 'audio-stats', timestamp: 1000, type: 'inbound-rtp', kind: 'audio',
    packetsReceived: 100, packetsLost: 0, packetsDiscarded: 5, totalSamplesReceived: 48000, concealedSamples: 0,
    transportId: 'audio-transport' };
  const track = { mediaStreamTrack: { id: 'voice-track', getSettings: () => ({}) },
    receiver: { jitterBufferTarget: 0 as number | null },
    getRTCStatsReport: vi.fn(async () => new Map<string, object>([['audio', stats],
      ['audio-transport', { type: 'transport', selectedCandidatePairId: 'audio-pair' }],
      ['audio-pair', { type: 'candidate-pair', state: 'succeeded', remoteCandidateId: 'audio-remote' }],
      ['audio-remote', { type: 'remote-candidate', protocol: 'tcp', address: '192.0.2.1' }]])) };
  const publication = { track, isMuted: false };
  const remote = { identity: 'remote', name: '', getTrackPublication: (source: Track.Source) =>
    source === Track.Source.Microphone ? publication : undefined } as unknown as Participant;
  const sampler = createMediaDiagnosticsSampler();
  const initial = (await sampler.collect(room, [remote])).audio[0];
  expect(initial.iceProtocol).toBe('tcp');
  expect(initial.playoutPreference).toBe(0);
  track.receiver.jitterBufferTarget = null;
  expect(initial.quality?.lossPercent).toBeNull();
  stats = { ...stats, timestamp: 3000, packetsReceived: 190, packetsLost: 10, packetsDiscarded: 8, totalSamplesReceived: 144000, concealedSamples: 4800 };
  expect((await sampler.collect(room, [remote])).audio[0]).toMatchObject({ playoutPreference: 'auto',
    quality: { lossPercent: 10, concealmentPercent: 5, discardedPackets: 3 } });
  stats = { ...stats, timestamp: 4000, packetsReceived: 235 };
  track.getRTCStatsReport.mockResolvedValueOnce(new Map([
    ['old', { ...stats, id: 'previous-rtp-stream', packetsReceived: 1000 }],
    ['audio', stats],
  ]));
  expect((await sampler.collect(room, [remote])).audio[0]).toMatchObject({ quality: null, packetsLost: null, jitterMs: null });
  stats = { ...stats, timestamp: 5000, packetsReceived: 290 };
  expect((await sampler.collect(room, [remote])).audio[0].quality?.intervalMs).toBeNull();
  track.getRTCStatsReport.mockRejectedValueOnce(new Error('unavailable'));
  expect((await sampler.collect(room, [remote])).failures).toContain('audioStatsUnavailable');
  stats = { ...stats, timestamp: 7000, packetsReceived: 390 };
  expect((await sampler.collect(room, [remote])).audio[0].quality?.intervalMs).toBeNull();
  publication.isMuted = true;
  expect((await sampler.collect(room, [remote])).audio[0].quality).toBeNull();
  publication.isMuted = false;
  expect((await sampler.collect(room, [remote])).audio[0].quality?.intervalMs).toBeNull();
  await sampler.collect(room, []);
  expect((await sampler.collect(room, [remote])).audio[0].quality?.intervalMs).toBeNull();
});

it('麦克风区间包数在换轨和静音后重新起算，最近回报保留年龄且不借用其他发送流', async () => {
  const { room } = setup();
  const out = { type: 'outbound-rtp', kind: 'audio', id: 'voice', remoteId: 'rr', timestamp: 1000, packetsSent: 50, totalPacketSendDelay: 1 };
  const rr = { type: 'remote-inbound-rtp', id: 'rr', localId: 'voice', timestamp: 900, fractionLost: 0.125, packetsLost: 6 };
  const stats = new Map<string, object>([['voice', out], ['rr', rr]]);
  const track = { mediaStreamTrack: { id: 'mic', getSettings: () => ({}) }, getRTCStatsReport: vi.fn(async () => stats) };
  const pub = { track, isMuted: false };
  const local = room.localParticipant;
  local.getTrackPublication = vi.fn(source => source === Track.Source.Microphone ? pub : undefined) as typeof local.getTrackPublication;
  const sampler = createMediaDiagnosticsSampler();
  const sample = async () => (await sampler.collect(room, [local])).audio[0].uplink;
  expect(await sample()).toEqual({ sentPackets: null, packetSendDelayMs: null, intervalMs: null, receiverReportedLossPercent: 12.5,
    receiverReportedLostPackets: 6, feedbackAgeMs: 100 });
  out.timestamp += 2000; out.packetsSent += 24; out.totalPacketSendDelay += 0.06;
  rr.timestamp = 2900; rr.fractionLost = 0; rr.packetsLost = 9;
  expect(await sample()).toEqual({ sentPackets: 24, packetSendDelayMs: 2.5, intervalMs: 2000, receiverReportedLossPercent: 0,
    receiverReportedLostPackets: 9, feedbackAgeMs: 100 });
  rr.localId = 'other'; out.timestamp += 2000;
  expect(await sample()).toEqual({ sentPackets: 0, packetSendDelayMs: null, intervalMs: 2000, receiverReportedLossPercent: null,
    receiverReportedLostPackets: null, feedbackAgeMs: null });
  out.id = 'new'; out.timestamp += 2000;
  expect((await sample())?.sentPackets).toBeNull();
  out.packetsSent = 1; out.timestamp += 2000;
  expect((await sample())?.sentPackets).toBeNull();
  pub.isMuted = true;
  expect(await sample()).toBeUndefined();
  pub.isMuted = false; out.timestamp += 2000;
  expect((await sample())?.sentPackets).toBeNull();
  stats.set('other-stream', { ...out, id: 'another-outbound' });
  expect(await sample()).toBeUndefined();
  expect(track.getRTCStatsReport).toHaveBeenCalledTimes(8);
});

it('无人观看时保留真实停层状态，不因bandwidth标签推断网络故障', async () => {
  const { room, local, track } = setup();
  Object.assign(track, { sender: { getParameters: () => ({ encodings: [{ active: false }] }) } });
  const result = await createMediaDiagnosticsSampler().collect(room, [local] as unknown as Participant[]);
  expect(result.streams[0].layers[0].active).toBe(false);
  expect(result.streams[0].subscription).toEqual({ subscribed: null, enabled: null, muted: null });
  expect(result.streams[0].nativeInput).toBeNull();
});

it('远端共享未订阅仍记录状态；读取不改变订阅或启动采集', async () => {
  const { room, local, bridge } = setup();
  local.isScreenShareEnabled = false;
  const publication = { isSubscribed: false, isEnabled: false, isMuted: true,
    setSubscribed: vi.fn(), setEnabled: vi.fn() };
  const remote = { identity: 'remote', name: '朋友', getTrackPublication: (source: Track.Source) =>
    source === Track.Source.ScreenShare ? publication : undefined };
  const result = await createMediaDiagnosticsSampler().collect(room, [remote] as unknown as Participant[]);
  expect(result.streams).toMatchObject([{ direction: '接收', subscription: { subscribed: false, enabled: false, muted: true },
    sourceFps: null, nativeInput: null, layers: [] }]);
  expect(publication.setSubscribed).not.toHaveBeenCalled();
  expect(publication.setEnabled).not.toHaveBeenCalled();
  expect(bridge.getNativeMediaDiagnostics).not.toHaveBeenCalled();
});
