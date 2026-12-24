import { afterEach, expect, it, vi } from 'vitest';
import { ConnectionState, Track, VideoQuality, type Participant, type RemoteParticipant, type Room } from 'livekit-client';
import { createMediaDiagnosticsSampler } from '../diagnostics/mediaDiagnostics';
import { classifyScreenShareReception, createScreenShareReceivePolicy, startScreenShareReceiveProtection } from './screenShareReceiveProtection';

const { refresh, viewingReport } = vi.hoisted(() => ({
  refresh: vi.fn(() => true),
  viewingReport: vi.fn((publication: { revision: number; observeRecovery: boolean }) =>
    publication.observeRecovery ? { revision: publication.revision } : null),
}));

vi.mock('./screenShareViewing', () => ({
  readScreenShareViewing: viewingReport,
  screenShareViewRevision: (publication: { revision: number; observeRecovery: boolean }) =>
    publication.observeRecovery ? publication.revision : undefined,
  refreshVisibleScreenShare: refresh,
  screenShareViewKinds: (publication: { primary: boolean; visible?: boolean }) => ({
    primary: publication.visible !== false && publication.primary,
    preview: publication.visible !== false && !publication.primary,
  }),
  limitScreenShareReceiving: (publication: { isEnabled: boolean; paused: boolean; quality?: VideoQuality }, paused: boolean, quality?: VideoQuality) => {
    publication.isEnabled = !paused;
    publication.paused = paused;
    publication.quality = quality;
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  refresh.mockClear();
  viewingReport.mockClear();
});

const healthy = { loss: 0, packets: 100, lost: 0, concealment: 0, videoStalled: false, framesDecoded: 60, freezeDuration: 0 };

it('只有视频实际收包损伤与人声补偿或画面停顿同时出现才判断为拥塞', () => {
  const impaired = { ...healthy, loss: 18, lost: 18 };
  const audio = { ...impaired, concealment: 8 };
  expect(classifyScreenShareReception([healthy], [audio])).toBe('unknown');
  expect(classifyScreenShareReception([{ ...healthy, videoStalled: true, framesDecoded: 0 }], [healthy])).toBe('quiet');
  expect(classifyScreenShareReception([impaired], [audio])).toBe('bad');
  expect(classifyScreenShareReception([{ ...impaired, loss: 12, lost: 12 }], [audio])).toBe('unknown');
  expect(classifyScreenShareReception([{ ...impaired, videoStalled: true }], [])).toBe('bad');
  expect(classifyScreenShareReception([{ ...impaired, loss: 100, packets: 1, lost: 1 }], [audio])).toBe('unknown');
  expect(classifyScreenShareReception([healthy], [])).toBe('good');
});

it('只有一路卡顿且其他画面仍健康时，不把该流的问题扩大到全组预览', () => {
  const stalled = { ...healthy, loss: 25, lost: 25, videoStalled: true, framesDecoded: 0 };
  expect(classifyScreenShareReception([stalled, healthy], [healthy])).toBe('unknown');
  expect(classifyScreenShareReception([stalled, healthy], [])).toBe('unknown');
  expect(classifyScreenShareReception([stalled, healthy], [null])).toBe('unknown');
  expect(classifyScreenShareReception([stalled, healthy], [{ ...healthy, concealment: null }])).toBe('unknown');
  expect(classifyScreenShareReception([stalled, healthy], [null, { ...healthy, concealment: 8 }])).toBe('bad');
  expect(classifyScreenShareReception([stalled, healthy], [healthy], false)).toBe('bad');
  expect(classifyScreenShareReception([stalled, healthy], [{ ...healthy, concealment: 8 }])).toBe('bad');
  expect(classifyScreenShareReception([stalled, null], [healthy])).toBe('bad');
  expect(classifyScreenShareReception([stalled, { ...healthy, loss: 5, lost: 5 }], [healthy])).toBe('bad');
  expect(classifyScreenShareReception([stalled, stalled], [healthy])).toBe('bad');
});

it('恢复接受低帧和少包，但空闲、丢包停顿、冻结与统计缺失不能冒充实际恢复', () => {
  const staticDesktop = { ...healthy, packets: 2, framesDecoded: 1, videoStalled: true };
  expect(classifyScreenShareReception([staticDesktop], [])).toBe('good');
  expect(classifyScreenShareReception([{ ...staticDesktop, loss: null, packets: 0, framesDecoded: 0 }], [])).toBe('quiet');
  expect(classifyScreenShareReception([{ ...healthy, loss: 1, lost: 1, framesDecoded: 0 }], [])).toBe('unknown');
  expect(classifyScreenShareReception([{ ...staticDesktop, freezeDuration: 0.1 }], [])).toBe('unknown');
  expect(classifyScreenShareReception([{ ...staticDesktop, freezeDuration: undefined }], [])).toBe('good');
  expect(classifyScreenShareReception([{ ...staticDesktop, freezeDuration: null }], [])).toBe('unknown');
  expect(classifyScreenShareReception([{ ...staticDesktop, packets: 0, framesDecoded: 0, loss: null, freezeDuration: undefined }], [])).toBe('unknown');
  expect(classifyScreenShareReception([{ ...staticDesktop, framesDecoded: null }], [])).toBe('unknown');
  expect(classifyScreenShareReception([{ ...staticDesktop, packets: null }], [])).toBe('unknown');
  expect(classifyScreenShareReception([{ ...staticDesktop, loss: null }], [])).toBe('unknown');
  expect(classifyScreenShareReception([staticDesktop, null], [])).toBe('unknown');
  expect(classifyScreenShareReception([staticDesktop], [null])).toBe('audio-gap');
  expect(classifyScreenShareReception([{ ...staticDesktop, freezeDuration: 0.1 }], [null])).toBe('unknown');
  expect(classifyScreenShareReception([staticDesktop], [null, { ...healthy, concealment: 8 }])).toBe('unknown');
  expect(classifyScreenShareReception([], [])).toBe('unknown');
});

it.each([1, 2, 3])('恢复时连续缺失 %i 轮人声统计，最多保留一次漏采和重建基线的进度', gaps => {
  const policy = createScreenShareReceivePolicy();
  for (let i = 0; i < 3; i++) policy.observe('bad', false);
  for (let i = 0; i < 9; i++) expect(policy.observe('good', false)).toBe('reduced');
  for (let i = 0; i < gaps; i++) expect(policy.observe('audio-gap', false)).toBe('reduced');
  if (gaps > 2) for (let i = 0; i < 9; i++) expect(policy.observe('good', false)).toBe('reduced');
  expect(policy.observe('good', false)).toBe('normal');
});

it('持续异常先暂停次要预览再降一级，恢复时分阶段回到原画质', () => {
  const policy = createScreenShareReceivePolicy();
  const observe = (sample: 'bad' | 'good' | 'unknown') => policy.observe(sample, true);
  expect([observe('bad'), observe('bad'), observe('unknown'), observe('bad')]).toEqual(Array(4).fill('normal'));
  expect(observe('bad')).toBe('normal');
  expect(observe('bad')).toBe('previews-paused');
  expect(observe('bad')).toBe('previews-paused');
  expect(observe('bad')).toBe('previews-paused');
  expect(observe('bad')).toBe('reduced');
  for (let i = 0; i < 9; i++) expect(observe('good')).toBe('reduced');
  expect(observe('unknown')).toBe('reduced');
  for (let i = 0; i < 9; i++) expect(observe('good')).toBe('reduced');
  expect(observe('good')).toBe('previews-paused');
  for (let i = 0; i < 9; i++) expect(observe('good')).toBe('previews-paused');
  expect(observe('good')).toBe('normal');
});

it('单路观看遇到持续拥塞可降层，不额外等待一个无法暂停预览的阶段', () => {
  const policy = createScreenShareReceivePolicy();
  expect(policy.observe('bad', false)).toBe('normal');
  expect(policy.observe('bad', false)).toBe('normal');
  expect(policy.observe('bad', false)).toBe('reduced');
});

it.each([1, 8, 9])('九路共享含 %d 路主画面时优先采主画面，轮换覆盖全部共享', async primaryCount => {
  vi.useFakeTimers();
  const publications = Array.from({ length: 9 }, (_, index) => ({
    primary: index >= 9 - primaryCount, isEnabled: true, isMuted: false,
    track: { getRTCStatsReport: vi.fn(async () => new Map()) },
  }));
  const remoteParticipants = new Map(publications.map((publication, index) => [String(index), {
    getTrackPublication: (source: Track.Source) => source === Track.Source.ScreenShare ? publication : undefined,
  }]));
  const stop = startScreenShareReceiveProtection({ state: ConnectionState.Connected, remoteParticipants } as unknown as Room);
  try {
    const calls = () => publications.reduce((total, publication) => total + publication.track.getRTCStatsReport.mock.calls.length, 0);
    for (let poll = 1; poll <= 22; poll++) {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(calls()).toBe(poll * 8);
      if (primaryCount === 1) expect(publications[8].track.getRTCStatsReport).toHaveBeenCalledTimes(poll);
    }
    expect(publications.map(publication => publication.track.getRTCStatsReport.mock.calls.length)).not.toContain(0);
  } finally { stop(); }
});

it('第九支麦克风的连续丢包补偿可以参与降档，恢复时仍需连续十个有效窗口', async () => {
  vi.useFakeTimers();
  let timestamp = 0, packetsReceived = 0, packetsLost = 0, concealedSamples = 0, framesDecoded = 0;
  const video = { primary: true, isEnabled: true, isMuted: false, paused: false, quality: undefined as VideoQuality | undefined,
    track: { getRTCStatsReport: async () => new Map([['video', {
      id: 'video', timestamp, type: 'inbound-rtp', kind: 'video', packetsReceived, packetsLost, framesDecoded, totalFreezesDuration: 0,
    }]]) } };
  const microphones = Array.from({ length: 9 }, (_, index) => ({
    isEnabled: true, isMuted: false,
    track: { getRTCStatsReport: vi.fn(async () => new Map([['audio', {
      id: `mic-${index}`, timestamp, type: 'inbound-rtp', kind: 'audio',
      totalSamplesReceived: timestamp, concealedSamples: index === 8 ? concealedSamples : 0,
    }]])) },
  }));
  const remoteParticipants = new Map(microphones.map((microphone, index) => [String(index), {
    getTrackPublication: (source: Track.Source) => source === Track.Source.Microphone ? microphone
      : source === Track.Source.ScreenShare && index === 0 ? video : undefined,
  }]));
  const stop = startScreenShareReceiveProtection({ state: ConnectionState.Connected, remoteParticipants } as unknown as Room);
  let polls = 0;
  async function tick(impaired: boolean) {
    timestamp += 2_000;
    framesDecoded += 60;
    packetsReceived += impaired ? 80 : 100;
    if (impaired) { packetsLost += 20; concealedSamples += 200; }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(microphones.reduce((total, { track }) => total + track.getRTCStatsReport.mock.calls.length, 0)).toBe(++polls * 8);
  }
  try {
    for (let i = 0; i < 11; i++) await tick(true);
    expect(video.quality).toBeUndefined();
    await tick(true);
    expect(microphones[8].track.getRTCStatsReport).toHaveBeenCalledOnce();
    expect(video.quality).toBeUndefined();
    for (let i = 0; i < 3; i++) await tick(true);
    expect(video.quality).toBe(VideoQuality.MEDIUM);
    // 换批后先建立基线，连续十个健康区间才恢复原画质。
    for (let i = 0; i < 17; i++) await tick(false);
    expect(video.quality).toBe(VideoQuality.MEDIUM);
    await tick(false);
    expect(video.quality).toBeUndefined();
  } finally { stop(); }
});

function receiving({ freeze = 0, reportFreeze = true, secondPrimary = false } = {}) {
  vi.useFakeTimers();
  const counters = { id: 'video', timestamp: 0, packetsReceived: 0, packetsLost: 0, framesDecoded: 0, framesReceived: 0,
    totalFreezesDuration: reportFreeze ? freeze : undefined };
  const previewCounters = { ...counters, id: 'preview' };
  let missing = false;
  const makePublication = (primary: boolean, trackCounters: typeof counters) => ({
    primary, visible: true, revision: 0, observeRecovery: true, isEnabled: true, isMuted: false, paused: false,
    quality: undefined as VideoQuality | undefined,
    track: { getRTCStatsReport: async () => new Map(missing ? [] : [['video', { ...trackCounters, type: 'inbound-rtp', kind: 'video' }]]) },
  });
  const main = makePublication(true, counters), preview = makePublication(secondPrimary, previewCounters);
  const participant = (publication: ReturnType<typeof makePublication>) => ({
    getTrackPublication: (source: Track.Source) => source === Track.Source.ScreenShare ? publication : undefined,
  });
  const room = { state: ConnectionState.Connected,
    remoteParticipants: new Map([['main', participant(main)], ['preview', participant(preview)]]) } as unknown as Room;
  const stop = startScreenShareReceiveProtection(room);
  function advance(trackCounters: typeof counters, { packets = 100, lost = 0, frames = 60, freeze = 0 } = {}) {
    trackCounters.timestamp += 2_000;
    trackCounters.packetsReceived += packets;
    trackCounters.packetsLost += lost;
    trackCounters.framesDecoded += frames;
    trackCounters.framesReceived += frames;
    if (trackCounters.totalFreezesDuration !== undefined) trackCounters.totalFreezesDuration += freeze;
  }
  async function tick(mainSample?: Parameters<typeof advance>[1], previewSample = mainSample) {
    advance(counters, mainSample);
    advance(previewCounters, previewSample);
    await vi.advanceTimersByTimeAsync(2_000);
  }
  async function reduce() {
    await tick();
    for (let i = 0; i < 6; i++) await tick({ packets: 80, lost: 20, frames: 0 });
    expect(main.quality).toBe(VideoQuality.MEDIUM);
    expect(preview.paused).toBe(true);
  }
  function advanceRecoveryStats(probed: typeof counters, { receivedFrames = 0, decodedFrames = 0, lost = 0 } = {}) {
    probed.timestamp += 180;
    probed.packetsReceived += 30;
    probed.packetsLost += lost;
    probed.framesReceived += receivedFrames;
    probed.framesDecoded += decodedFrames;
  }
  async function recoveryProbe({ second = false, ...sample }: Parameters<typeof advanceRecoveryStats>[1] & { second?: boolean } = {}) {
    advanceRecoveryStats(second ? previewCounters : counters, sample);
    await vi.advanceTimersByTimeAsync(180);
  }
  async function probeBoth(mainSample?: Parameters<typeof advanceRecoveryStats>[1]) {
    advanceRecoveryStats(counters, mainSample);
    advanceRecoveryStats(previewCounters);
    await vi.advanceTimersByTimeAsync(180);
  }
  return { room, main, preview, counters, tick, recoveryProbe, probeBoth, reduce, stop, missing: () => { missing = true; } };
}

it.each([true, false])('观看保护和诊断同时查同一轨道只调用一次 SDK（诊断先开始：%s）', async diagnosticFirst => {
  const f = receiving();
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('window', {});
  f.preview.visible = false;
  const track = Object.assign(f.main.track, { attachedElements: [], mediaStreamTrack: { id: 'share' } });
  const participant = { identity: 'sharer', getTrackPublication: (source: Track.Source) =>
    source === Track.Source.ScreenShare ? f.main : undefined } as unknown as Participant;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const read = vi.spyOn(track, 'getRTCStatsReport').mockImplementation(async () => {
    await gate;
    return new Map([['video', { ...f.counters, type: 'inbound-rtp', kind: 'video', frameWidth: 1280, frameHeight: 720 }]]);
  });
  const sampler = createMediaDiagnosticsSampler();
  try {
    await vi.advanceTimersByTimeAsync(diagnosticFirst ? 1_999 : 2_000);
    const snapshot = sampler.collect(f.room, [participant]);
    if (diagnosticFirst) await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledOnce();
    release();
    expect((await snapshot).streams[0].layers[0].size).toBe('1280×720');

    // 结束后下一轮必须重新读取，保留保护和诊断各自的采样区间。
    await f.tick();
    expect(read).toHaveBeenCalledTimes(2);
    expect((await sampler.collect(f.room, [participant])).streams).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(3);
  } finally { release(); f.stop(); }
});

it('一路麦克风统计挂起时画面继续采样，同一轨道在回包前只发一次读取', async () => {
  const f = receiving();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const microphone = { isEnabled: true, isMuted: false, track: {
    getRTCStatsReport: vi.fn(async () => { await gate; return new Map(); }),
  } };
  f.room.remoteParticipants.set('microphone', {
    getTrackPublication: (source: Track.Source) => source === Track.Source.Microphone ? microphone : undefined,
  } as unknown as RemoteParticipant);
  const readVideo = vi.spyOn(f.main.track, 'getRTCStatsReport');
  try {
    for (let i = 0; i < 3; i++) await f.tick();
    expect(readVideo).toHaveBeenCalledTimes(3);
    expect(microphone.track.getRTCStatsReport).toHaveBeenCalledOnce();
    release();
    await f.tick();
    expect(microphone.track.getRTCStatsReport).toHaveBeenCalledTimes(2);
    f.room.remoteParticipants.delete('microphone');
    await f.tick();
    expect(readVideo).toHaveBeenCalledTimes(5);
  } finally { release(); f.stop(); }
});

it.each(['到期', '换轨'] as const)('挂起的恢复探针%s后让出名额，迟到回包不能刷新旧轨道', async reason => {
  const f = receiving({ secondPrimary: true });
  const stalled = { packets: 75, lost: 25, frames: 0 };
  const oldTrack = f.main.track;
  const read = oldTrack.getRTCStatsReport;
  let lateMain!: () => void;
  let latePreview!: () => void;
  const mainGate = new Promise<void>(resolve => { lateMain = resolve; });
  const previewGate = new Promise<void>(resolve => { latePreview = resolve; });
  try {
    await f.tick();
    await f.tick(stalled);
    const oldRead = vi.spyOn(oldTrack, 'getRTCStatsReport').mockImplementationOnce(async () => {
      await mainGate;
      return read();
    });
    const readPreview = f.preview.track.getRTCStatsReport;
    const previewRead = vi.spyOn(f.preview.track, 'getRTCStatsReport').mockImplementationOnce(async () => {
      await previewGate;
      return readPreview();
    });
    await f.probeBoth();
    expect(oldRead).toHaveBeenCalledOnce();
    expect(previewRead).toHaveBeenCalledOnce();
    if (reason === '到期') await vi.advanceTimersByTimeAsync(6_000);
    f.preview.visible = false;
    f.main.track = { getRTCStatsReport: read };
    f.main.revision++;
    await f.tick(stalled);
    await f.tick(stalled);
    for (let i = 0; i < 5; i++) await f.recoveryProbe();
    expect(refresh).toHaveBeenCalledExactlyOnceWith(f.main, expect.any(AbortSignal));
    lateMain();
    latePreview();
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally { lateMain(); latePreview(); f.stop(); }
});

it.each(['关闭旧窗口', '旧发布离房', '同一发布换轨'] as const)('%s时迟到的差样本不能降低当前画质', async change => {
  const f = receiving({ secondPrimary: true });
  f.main.observeRecovery = false;
  f.preview.visible = false;
  const stalled = { packets: 80, lost: 20, frames: 0 };
  let releaseSample!: () => void;
  const gate = new Promise<void>(resolve => { releaseSample = resolve; });
  try {
    await f.tick();
    await f.tick(stalled);
    await f.tick(stalled);
    const oldTrack = f.main.track;
    const read = oldTrack.getRTCStatsReport;
    const request = vi.spyOn(oldTrack, 'getRTCStatsReport').mockImplementationOnce(async () => {
      await gate;
      return read();
    });
    await f.tick(stalled);
    expect(request).toHaveBeenCalledTimes(1);
    expect(f.main.quality).toBeUndefined();
    if (change === '同一发布换轨') f.main.track = f.preview.track;
    else {
      if (change === '关闭旧窗口') {
        f.main.visible = false;
        f.main.isEnabled = false;
        f.main.revision++;
      } else f.room.remoteParticipants.delete('main');
      f.preview.visible = true;
    }
    releaseSample();
    await vi.advanceTimersByTimeAsync(0);
    await f.tick();
    expect(f.main.quality).toBeUndefined();
    expect(f.preview.quality).toBeUndefined();
  } finally {
    f.stop();
    releaseSample();
  }
});

it('纯卡片拥塞时只留一路可见预览，网络稳定后恢复其余预览', async () => {
  const f = receiving();
  try {
    f.main.primary = false;
    await f.tick();
    for (let i = 0; i < 3; i++) await f.tick({ packets: 80, lost: 20, frames: 4 });
    expect(f.main.paused).toBe(false);
    expect(f.preview.paused).toBe(true);
    for (let i = 0; i < 10; i++) await f.tick({ frames: 30 });
    expect(f.preview.paused).toBe(false);
  } finally { f.stop(); }
});

it('保留的预览消失时改收另一张卡片，放大观看时优先保留主画面', async () => {
  const f = receiving();
  try {
    f.main.primary = false;
    await f.tick();
    for (let i = 0; i < 3; i++) await f.tick({ packets: 80, lost: 20, frames: 4 });
    f.main.visible = false;
    await f.tick();
    expect(f.preview.paused).toBe(false);
    f.main.visible = true;
    f.preview.primary = true;
    await f.tick();
    expect(f.main.paused).toBe(true);
    expect(f.preview.paused).toBe(false);
  } finally { f.stop(); }
});

it('所有画面隐藏时每轮只检查一次成员，保留降档上限并解除预览暂停', async () => {
  const f = receiving();
  try {
    await f.reduce();
    f.main.visible = f.preview.visible = false;
    const lookup = vi.spyOn(f.room.remoteParticipants.get('main')!, 'getTrackPublication');
    const read = vi.spyOn(f.main.track, 'getRTCStatsReport');
    for (let i = 0; i < 5; i++) await f.tick();
    expect(lookup).toHaveBeenCalledTimes(5);
    expect(read).not.toHaveBeenCalled();
    expect(f.preview.paused).toBe(false);
    expect(f.main.quality).toBe(VideoQuality.MEDIUM);
    f.main.visible = f.preview.visible = true;
    await f.tick();
    expect(read).toHaveBeenCalledOnce();
    expect(f.preview.paused).toBe(true);
    expect(f.main.quality).toBe(VideoQuality.MEDIUM);
  } finally { f.stop(); }
});

it('多人语音与画面连续受损时提前保护，单次尖峰不降档', () => {
  const policy = createScreenShareReceivePolicy();
  const picture = { ...healthy, videoStalled: true, loss: 94, lost: 94, framesDecoded: 4 };
  const voices = [8, 30, 7].map(loss => ({ ...healthy, loss, lost: loss }));
  const sample = classifyScreenShareReception([picture], voices);
  expect(policy.observe(sample, false)).toBe('normal');
  expect(policy.observe('good', false)).toBe('normal');
  expect(policy.observe(sample, false)).toBe('normal');
  expect(policy.observe(sample, false)).toBe('reduced');
  expect(classifyScreenShareReception([picture], [voices[0]!])).toBe('bad');
  expect(classifyScreenShareReception([healthy], voices)).not.toBe('good');
});

it.each([false, true])('严重丢包的首窗仍有少数帧时开始观察，随后收到完整帧 %s', async resumed => {
  const f = receiving();
  try {
    await f.tick();
    await f.tick({ packets: 40, lost: 60, frames: 4 }, {});
    for (let i = 0; i < 5; i++) await f.recoveryProbe({ receivedFrames: resumed ? 1 : 0 });
    if (resumed) expect(refresh).not.toHaveBeenCalled();
    else expect(refresh).toHaveBeenCalledExactlyOnceWith(f.main, expect.any(AbortSignal));
  } finally { f.stop(); }
});

it('下行收包恢复但没有收到完整帧时，只刷新受影响的观看轨道一次', async () => {
  const f = receiving();
  try {
    await f.tick();
    await f.tick({ packets: 75, lost: 25, frames: 0 }, {});
    for (let i = 0; i < 4; i++) await f.recoveryProbe();
    expect(refresh).not.toHaveBeenCalled();
    await f.recoveryProbe();
    expect(refresh).toHaveBeenCalledExactlyOnceWith(f.main, expect.any(AbortSignal));
    expect(viewingReport).not.toHaveBeenCalled();
    for (let i = 0; i < 4; i++) await f.tick({ packets: 75, lost: 25, frames: 0 }, {});
    for (let i = 0; i < 5; i++) await f.recoveryProbe();
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally { f.stop(); }
});

it.each(['frame', 'layout', 'stopped', 'continued-loss'] as const)('恢复观察遇到 %s 时不刷新', async reason => {
  const f = receiving();
  try {
    await f.tick();
    await f.tick({ packets: 75, lost: 25, frames: 0 }, {});
    for (let i = 0; i < 3; i++) await f.recoveryProbe();
    if (reason === 'layout') f.main.revision++;
    if (reason === 'stopped') f.stop();
    if (reason === 'frame') await f.recoveryProbe({ receivedFrames: 1 });
    for (let i = 0; i < 5; i++) await f.recoveryProbe({ lost: reason === 'continued-loss' ? 12 : 0 });
    expect(refresh).not.toHaveBeenCalled();
  } finally { f.stop(); }
});

it.each([false, true])('长时间丢包时降低检查频率，保留恢复机会且不无限读取（持续丢包 %s）', async continuedLoss => {
  const f = receiving();
  f.preview.visible = false;
  const reads = vi.spyOn(f.main.track, 'getRTCStatsReport');
  try {
    await f.tick();
    await f.tick({ packets: 75, lost: 25, frames: 0 });
    reads.mockClear();
    for (let i = 0; i < 40; i++) await f.recoveryProbe({ lost: 10 });
    expect(refresh).not.toHaveBeenCalled();
    for (let i = 0; i < 20; i++) await f.recoveryProbe({ lost: continuedLoss ? 10 : 0 });
    // 10.8 秒内包含五次正常采样，短时观察不超过原有的 33 次。
    expect(reads.mock.calls.length).toBeLessThanOrEqual(38);
    if (continuedLoss) expect(refresh).not.toHaveBeenCalled();
    else expect(refresh).toHaveBeenCalledExactlyOnceWith(f.main, expect.any(AbortSignal));
    reads.mockClear();
    await f.tick({ packets: 75, lost: 25, frames: 0 });
    expect(reads).toHaveBeenCalledOnce();
  } finally { f.stop(); }
});

it('第一条轨道已观察过且仍冻结时，下次观察可以选择其他可见轨道', async () => {
  const f = receiving({ secondPrimary: true });
  const stalled = { packets: 75, lost: 25, frames: 0 };
  try {
    await f.tick();
    await f.tick(stalled);
    f.main.revision++;
    await f.recoveryProbe();
    await f.tick(stalled);
    for (let i = 0; i < 5; i++) await f.recoveryProbe({ second: true });
    expect(refresh).toHaveBeenCalledExactlyOnceWith(f.preview, expect.any(AbortSignal));
  } finally { f.stop(); }
});

it.each([true, false])('两路同时冻结时，先恢复收包的一路得到刷新且全房只刷新一次（第一路仍丢包：%s）', async continuedLoss => {
  const f = receiving({ secondPrimary: true });
  try {
    await f.tick();
    await f.tick({ packets: 75, lost: 25, frames: 0 });
    for (let i = 0; i < 5; i++) await f.probeBoth({ lost: continuedLoss ? 12 : 0 });
    expect(refresh).toHaveBeenCalledExactlyOnceWith(continuedLoss ? f.preview : f.main, expect.any(AbortSignal));
  } finally { f.stop(); }
});

it('同一轮观看中，单路故障保留健康预览，多路受损仍进入保护', async () => {
  const f = receiving();
  const stalled = { packets: 75, lost: 25, frames: 0 };
  try {
    await f.tick();
    for (let i = 0; i < 6; i++) await f.tick(stalled, {});
    expect(f.preview.paused).toBe(false);
    expect(f.main.quality).toBeUndefined();
    for (let i = 0; i < 3; i++) await f.tick(stalled);
    expect(f.preview.paused).toBe(true);
    for (let i = 0; i < 3; i++) await f.tick(stalled);
    expect(f.main.quality).toBe(VideoQuality.MEDIUM);
  } finally { f.stop(); }
});

it('拥塞解除后每秒一帧且少包的静态桌面，先恢复主画质再恢复预览', async () => {
  const f = receiving();
  try {
    await f.reduce();
    for (let i = 0; i < 9; i++) await f.tick({ packets: 4, frames: 2 });
    expect(f.main.quality).toBe(VideoQuality.MEDIUM);
    await f.tick({ packets: 4, frames: 2 });
    expect(f.main.quality).toBeUndefined();
    expect(f.preview.paused).toBe(true);
    for (let i = 0; i < 10; i++) await f.tick({ packets: 4, frames: 2 });
    expect(f.preview.paused).toBe(false);
  } finally { f.stop(); }
});

it('每隔数窗才交付一帧的静态桌面保留恢复证据，推进阶段时仍要求本窗收到并解码', async () => {
  const f = receiving();
  try {
    await f.reduce();
    for (let i = 0; i < 9; i++) await f.tick({ packets: i % 3 === 0 ? 4 : 0, frames: i % 3 === 0 ? 1 : 0 });
    expect(f.main.quality).toBe(VideoQuality.MEDIUM);
    await f.tick({ packets: 4, frames: 1 });
    expect(f.main.quality).toBeUndefined();
    expect(f.preview.paused).toBe(true);
    for (let i = 0; i < 12; i++) await f.tick({ packets: i % 3 === 0 ? 4 : 0, frames: i % 3 === 0 ? 1 : 0 });
    expect(f.preview.paused).toBe(false);
  } finally { f.stop(); }
});

it.each(['noPackets', 'noDecoding', 'freeze', 'missing'] as const)('%s 持续时，即使已有九个健康窗口也不能恢复', async reason => {
  const f = receiving();
  try {
    await f.reduce();
    for (let i = 0; i < 9; i++) await f.tick();
    if (reason === 'missing') f.missing();
    for (let i = 0; i < 12; i++) await f.tick({ packets: reason === 'noPackets' ? 0 : 100,
      frames: reason === 'freeze' || reason === 'missing' ? 2 : 0, freeze: reason === 'freeze' ? 0.1 : 0 });
    expect(f.main.quality).toBe(VideoQuality.MEDIUM);
    expect(f.preview.paused).toBe(true);
    if (reason !== 'missing' && reason !== 'freeze') {
      await f.tick();
      expect(f.main.quality).toBe(VideoQuality.MEDIUM);
    }
  } finally { f.stop(); }
});

it.each(['track', 'counters'] as const)('统计%s重建会清空旧恢复证据，重新观察后才能恢复', async reset => {
  const f = receiving();
  try {
    await f.reduce();
    for (let i = 0; i < 9; i++) await f.tick();
    if (reset === 'track') f.counters.id = 'replacement';
    else Object.assign(f.counters, { packetsReceived: 0, packetsLost: 0, framesDecoded: 0, totalFreezesDuration: 0 });
    await f.tick({ packets: 0, frames: 0 });
    for (let i = 0; i < 9; i++) await f.tick({ packets: 4, frames: 2 });
    expect(f.main.quality).toBe(VideoQuality.MEDIUM);
    await f.tick({ packets: 4, frames: 2 });
    expect(f.main.quality).toBeUndefined();
  } finally { f.stop(); }
});

it('未提供可选冻结统计时，持续少包低帧但确有收包解码进展也能恢复', async () => {
  const f = receiving({ reportFreeze: false });
  try {
    await f.reduce();
    for (let i = 0; i < 9; i++) await f.tick({ packets: 4, frames: 2 });
    expect(f.main.quality).toBe(VideoQuality.MEDIUM);
    await f.tick({ packets: 4, frames: 2 });
    expect(f.main.quality).toBeUndefined();
    for (let i = 0; i < 10; i++) await f.tick({ packets: 4, frames: 2 });
    expect(f.preview.paused).toBe(false);
  } finally { f.stop(); }
});

it.each(['appeared', 'disappeared', 'rollback'] as const)('冻结统计%s必须重建观察，不能把九个旧健康窗直接用于恢复', async change => {
  const f = receiving({ freeze: 1, reportFreeze: change !== 'appeared' });
  try {
    await f.reduce();
    for (let i = 0; i < 9; i++) await f.tick({ packets: 4, frames: 2 });
    f.counters.totalFreezesDuration = change === 'disappeared' ? undefined : 0;
    await f.tick({ packets: 4, frames: 2 });
    expect(f.main.quality).toBe(VideoQuality.MEDIUM);
    for (let i = 0; i < 9; i++) await f.tick({ packets: 4, frames: 2 });
    expect(f.main.quality).toBe(VideoQuality.MEDIUM);
    await f.tick({ packets: 4, frames: 2 });
    expect(f.main.quality).toBeUndefined();
  } finally { f.stop(); }
});

it.each(['framesDecoded', 'totalFreezesDuration', 'packetsReceived', 'packetsLost'] as const)('%s 非有限或负值不能当作恢复或可选字段缺失', async field => {
  for (const invalid of [NaN, Infinity, -1]) {
    const f = receiving();
    try {
      await f.reduce();
      for (let i = 0; i < 9; i++) await f.tick();
      f.counters[field] = invalid;
      await f.tick({ packets: field === 'packetsReceived' ? 0 : 100, frames: field === 'framesDecoded' ? 0 : 60 });
      expect(f.main.quality).toBe(VideoQuality.MEDIUM);
      expect(f.preview.paused).toBe(true);
    } finally { f.stop(); }
  }
});

it.each([
  { name: '双层 LOW+MEDIUM 请求 LOW', layers: [VideoQuality.LOW, VideoQuality.MEDIUM], expected: VideoQuality.LOW },
  { name: '双层 LOW+HIGH 请求 LOW', layers: [VideoQuality.LOW, VideoQuality.HIGH], expected: VideoQuality.LOW },
  { name: '三层 LOW+MEDIUM+HIGH 仍请求 MEDIUM', layers: [VideoQuality.LOW, VideoQuality.MEDIUM, VideoQuality.HIGH], expected: VideoQuality.MEDIUM },
])('持续拥塞时按实际发布层降档，恢复后解除限制（$name）', async ({ layers, expected }) => {
  const f = receiving();
  Object.assign(f.main, { trackInfo: { layers: layers.map(quality => ({ quality })) } });
  f.preview.visible = false;
  try {
    await f.tick();
    for (let i = 0; i < 3; i++) await f.tick({ packets: 80, lost: 20, frames: 0 });
    expect(f.main.quality).toBe(expected);
    for (let i = 0; i < 10; i++) await f.tick({ packets: 4, frames: 2 });
    expect(f.main.quality).toBeUndefined();
  } finally { f.stop(); }
});

it('无主画面的纯卡片观看严重丢包后恢复收包，最多触发一次共享刷新', async () => {
  const f = receiving();
  try {
    f.main.primary = false;
    await f.tick();
    await f.tick({ packets: 75, lost: 25, frames: 0 });
    for (let i = 0; i < 5; i++) await f.probeBoth();
    expect(refresh).toHaveBeenCalledExactlyOnceWith(f.main, expect.any(AbortSignal));
    for (let i = 0; i < 5; i++) await f.probeBoth();
    expect(refresh).toHaveBeenCalledTimes(1);
  } finally { f.stop(); }
});

it.each(['仍缺帧', '收到完整帧', '再次切换布局', '退回卡片'] as const)('停帧卡片转为主画面后重新确认收包（%s）', async change => {
  const f = receiving();
  try {
    f.main.primary = false;
    await f.tick();
    await f.tick({ packets: 75, lost: 25, frames: 0 });
    for (let i = 0; i < 4; i++) await f.probeBoth();
    f.preview.primary = true;
    f.preview.revision++;
    await f.probeBoth();
    // 切换前的收包不能用于提前刷新，另一张卡片也不能抢占机会。
    expect(refresh).not.toHaveBeenCalled();
    if (change === '再次切换布局' || change === '退回卡片') f.preview.revision++;
    if (change === '退回卡片') f.preview.primary = false;
    for (let i = 0; i < 5; i++) {
      await f.recoveryProbe({ second: true, receivedFrames: change === '收到完整帧' ? 1 : 0 });
    }
    if (change === '仍缺帧') expect(refresh).toHaveBeenCalledExactlyOnceWith(f.preview, expect.any(AbortSignal));
    else expect(refresh).not.toHaveBeenCalled();
  } finally { f.stop(); }
});

it.each([true, false])('有主画面时卡片不占用刷新机会（开始时已有主画面 %s）', async initiallyPrimary => {
  const f = receiving();
  try {
    f.main.primary = initiallyPrimary;
    await f.tick();
    await f.tick({}, { packets: 75, lost: 25, frames: 0 });
    f.main.primary = true;
    for (let i = 0; i < 5; i++) await f.recoveryProbe({ second: true });
    expect(refresh).not.toHaveBeenCalled();
  } finally { f.stop(); }
});
