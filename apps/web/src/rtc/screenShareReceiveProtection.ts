import { ConnectionState, Track, VideoQuality, type RemoteTrackPublication, type Room } from 'livekit-client';
import { audioCounters, readAudioQuality } from '../diagnostics/audioQuality';
import { readTrackStats } from './mediaStats';
import { limitScreenShareReceiving, refreshVisibleScreenShare, screenShareViewKinds, screenShareViewRevision } from './screenShareViewing';

const SAMPLE_MS = 2_000;
const SAMPLE_TIMEOUT_MS = 1_000;
const BAD_WINDOWS = 3;
const RECOVERY_WINDOWS = 10;
const MAX_TRACKS_PER_KIND = 8;
// 一轮建立计数基线，其余轮次足够完成连续恢复判断。
const BATCH_POLLS = RECOVERY_WINDOWS + 1;
const MAX_RECOVERY_PROBES = 2;
const RECOVERY_POLL_MS = 180;
const RECOVERY_OBSERVATION_MS = 750;
const RECOVERY_PROBE_MS = 6_000;
const MAX_RECOVERY_PROBE_MS = 10_000;
const SEVERE_LOSS_PERCENT = 15;
const REFRESH_COOLDOWN_MS = 20_000;

function frameCounter(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function sampleDeadline(timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired: Promise<undefined> | undefined;
  let finish: (() => void) | undefined;
  return {
    wait: () => expired ??= new Promise<undefined>(resolve => {
      finish = () => resolve(undefined);
      timer = setTimeout(finish, timeoutMs);
    }),
    clear() {
      clearTimeout(timer);
      finish?.();
    },
  };
}

async function readInbound(track: Track, kind: 'audio' | 'video', pending: WeakSet<Track>,
  deadline: ReturnType<typeof sampleDeadline>, read = readTrackStats) {
  if (pending.has(track)) return null;
  pending.add(track);
  // 当前轮可以结束，但 SDK 真正回包前，同一轨道仍只保留这一笔读取。
  const reading = (async () => {
    try { return await read(track); }
    catch { return undefined; }
    finally { pending.delete(track); }
  })();
  const report = await Promise.race([reading, deadline.wait()]);
  const inbound = [...(report?.values() ?? [])].filter(stat => stat.type === 'inbound-rtp' && stat.kind === kind);
  const stat = inbound.length === 1 ? inbound[0] : undefined;
  if (!stat) return null;
  const freeze = stat.totalFreezesDuration;
  return { counters: audioCounters(stat), frames: frameCounter(stat.framesDecoded), completeFrames: frameCounter(stat.framesReceived),
    freeze: freeze === undefined ? undefined : typeof freeze === 'number' && Number.isFinite(freeze) && freeze >= 0 ? freeze : null };
}

type ReceiveCounters = NonNullable<Awaited<ReturnType<typeof readInbound>>>;

export function createScreenShareReceivePolicy() {
  let stage: 'normal' | 'previews-paused' | 'reduced' = 'normal';
  let bad = 0;
  let sharedLoss = 0;
  let good = 0;
  let quiet = 0;
  let audioGaps = 0;
  return {
    observe(sample: ReturnType<typeof classifyScreenShareReception>, hasSecondaryPreviews: boolean) {
      bad = sample === 'bad' || sample === 'shared-loss' ? bad + 1 : 0;
      sharedLoss = sample === 'shared-loss' ? sharedLoss + 1 : 0;
      quiet = sample === 'quiet' ? quiet + 1 : 0;
      // 人声漏采后下一轮还要重建基线。画面仍正常解码时，这两轮既不累计也不清空恢复进度。
      audioGaps = sample === 'audio-gap' ? audioGaps + 1 : 0;
      if (sample === 'audio-gap' && audioGaps <= 2) return stage;
      // 静态画面的空闲窗口可延续恢复观察；约 20 秒没有解码进展后，旧证据失效。
      if (sample === 'good') good++;
      else if (sample === 'quiet' && good && quiet < RECOVERY_WINDOWS) good = Math.min(good + 1, RECOVERY_WINDOWS);
      else good = 0;
      if ((bad >= BAD_WINDOWS || sharedLoss >= 2) && stage !== 'reduced') {
        stage = stage === 'normal' && hasSecondaryPreviews ? 'previews-paused' : 'reduced';
        bad = 0;
        sharedLoss = 0;
      } else if (sample === 'good' && good >= RECOVERY_WINDOWS && stage !== 'normal') {
        stage = stage === 'reduced' && hasSecondaryPreviews ? 'previews-paused' : 'normal';
        good = 0;
      }
      return stage;
    },
  };
}

interface MediaSample {
  loss: number | null;
  lost: number | null;
  packets: number | null;
  concealment: number | null;
  videoStalled: boolean;
  framesDecoded: number | null;
  // undefined 仅表示前后均未提供可选统计；重建或无效计数用 null，不能当成兼容缺失。
  freezeDuration: number | null | undefined;
}

function trackBatch<T>(tracks: T[], limit: number, batch: number) {
  if (tracks.length <= limit) return tracks;
  const start = batch * limit % tracks.length;
  return Array.from({ length: limit }, (_, index) => tracks[(start + index) % tracks.length]);
}

function reducedQuality(publication: RemoteTrackPublication) {
  const layers = publication.trackInfo?.layers;
  // 双层共享可能把主画面标为 MEDIUM，只有 LOW 才能真正减少接收流量。
  if (layers?.length === 2 && layers.some(layer => layer.quality === VideoQuality.LOW)
    && layers.some(layer => layer.quality === VideoQuality.MEDIUM || layer.quality === VideoQuality.HIGH)) {
    return VideoQuality.LOW;
  }
  return VideoQuality.MEDIUM;
}

export function classifyScreenShareReception(video: (MediaSample | null)[], microphone: (MediaSample | null)[],
  allTracksSampled = true) {
  // 单路语音异常可能出在那位成员的发送端，单路掉帧也可能源自编码或解码。
  const availableVideo = video.filter(sample => sample !== null);
  const validVideo = availableVideo.filter((sample): sample is MediaSample & { loss: number; lost: number } =>
    sample.loss !== null && sample.packets !== null && sample.packets >= 20 && sample.lost !== null);
  // 隔离对照中，限速拥塞持续严重掉包；周期性突发丢包下减视频流量无法改善语音。
  const videoLoss = validVideo.filter(sample => sample.lost >= 3 && sample.loss >= SEVERE_LOSS_PERCENT);
  // 多路人声和画面同时受损时提前让出带宽，单人上行抖动仍沿用原判断。
  const multipleVoicesLost = microphone.filter(sample => sample !== null && sample.packets !== null && sample.packets >= 20
    && sample.lost !== null && sample.lost >= 3 && sample.loss !== null && sample.loss >= 5).length >= 2;
  if (multipleVoicesLost && videoLoss.some(sample => sample.videoStalled)) return 'shared-loss';
  const audioDamage = multipleVoicesLost || microphone.some(sample => sample !== null && sample.concealment !== null && sample.concealment >= 5);
  if (videoLoss.some(sample => sample.videoStalled) || (videoLoss.length && audioDamage)) {
    // 其他画面有正常收包和解码时，单路卡顿不足以暂停全组预览。
    const isolatedLoss = !audioDamage && allTracksSampled && videoLoss.length === 1 && video.length > 1
      && video.every(sample => sample === videoLoss[0] || (sample !== null && sample.loss !== null && sample.loss < 2
        && sample.packets !== null && sample.packets > 0 && sample.framesDecoded !== null && sample.framesDecoded > 0
        && (sample.freezeDuration === undefined || sample.freezeDuration === 0)));
    return isolatedLoss ? 'unknown' : 'bad';
  }
  if (!video.length || availableVideo.length !== video.length || audioDamage) return 'unknown';
  // 恢复看真实收包、解码和冻结增量，不把静态桌面的低帧率当成持续拥塞。
  if (!availableVideo.every(sample => sample.packets !== null && sample.lost !== null
    && sample.framesDecoded !== null && (sample.freezeDuration === 0
      || (sample.freezeDuration === undefined && sample.packets > 0 && sample.framesDecoded > 0 && sample.loss !== null))
    && (sample.packets === 0 || (sample.loss !== null && sample.loss < 2))
    && (sample.framesDecoded > 0 || sample.lost === 0))) return 'unknown';
  const decoding = availableVideo.some(sample => sample.packets !== null && sample.packets > 0
    && sample.framesDecoded !== null && sample.framesDecoded > 0);
  // 多人房轮换采样时，新一批需要独立建立恢复依据。
  if (microphone.includes(null)) return allTracksSampled && decoding ? 'audio-gap' : 'unknown';
  return decoding ? 'good' : 'quiet';
}

export function startScreenShareReceiveProtection(room: Room) {
  const policy = createScreenShareReceivePolicy();
  const limited = new Set<RemoteTrackPublication>();
  const previous = new WeakMap<Track, ReceiveCounters>();
  const lastProbe = new WeakMap<Track, ReceiveCounters>();
  const pendingSamples = new WeakSet<Track>();
  const pendingProbes = new WeakSet<Track>();
  const recoveryLifetime = new AbortController();
  const recoveryProbes = new Map<Track, { stillWatching: () => boolean; cancel: () => void }>();
  let refreshAvailableAt = 0;
  let stopped = false;
  let polling = false;
  let pollCount = 0;

  async function sampleTrack(track: Track, kind: 'audio' | 'video', deadline: ReturnType<typeof sampleDeadline>): Promise<MediaSample | null> {
    const current = await readInbound(track, kind, pendingSamples, deadline);
    if (stopped || current === null) { previous.delete(track); return null; }
    const { counters, frames, freeze } = current;
    const last = previous.get(track);
    previous.set(track, current);
    const interval = readAudioQuality(counters, last?.counters);
    if (interval.intervalMs === null || interval.intervalMs < 1_000 || interval.intervalMs > 3_500) return null;
    if (kind === 'video' && [counters.packetsReceived, counters.packetsLost, last?.counters.packetsReceived, last?.counters.packetsLost]
      .some(value => value === undefined || value < 0)) return null;
    const framesDecoded = frames !== undefined && last?.frames !== undefined && frames >= last.frames
      ? frames - last.frames : null;
    const freezeDuration = freeze === undefined && last?.freeze === undefined ? undefined
      : typeof freeze === 'number' && typeof last?.freeze === 'number' && freeze >= last.freeze
        ? freeze - last.freeze : null;
    const videoStalled = kind === 'video' && ((framesDecoded !== null && framesDecoded < interval.intervalMs * 0.008)
      || (freezeDuration !== undefined && freezeDuration !== null && freezeDuration >= 0.3));
    return { loss: interval.lossPercent, lost: interval.lostPackets,
      packets: interval.receivedPackets !== null && interval.lostPackets !== null
        ? interval.receivedPackets + interval.lostPackets : null,
      concealment: interval.concealmentPercent, videoStalled, framesDecoded, freezeDuration };
  }

  function watchForStalledRecovery(publication: RemoteTrackPublication, track: Track) {
    if (recoveryProbes.has(track) || recoveryProbes.size >= MAX_RECOVERY_PROBES
      || room.state !== ConnectionState.Connected || performance.now() < refreshAvailableAt) return;
    const start = previous.get(track);
    const last = lastProbe.get(track);
    if (!start || start.frames === undefined || start.completeFrames === undefined
      || (last?.counters.id === start.counters.id && start.frames === last.frames)) return;
    let revision = screenShareViewRevision(publication);
    if (revision === undefined) return;
    // 同一条轨道在重新解码前只观察一次，避免长时间断流时持续高频采样。
    lastProbe.set(track, start);
    let watchingPreview = !screenShareViewKinds(publication).primary;
    const samples = [start];
    const startedAt = performance.now();
    let until = startedAt + RECOVERY_PROBE_MS;

    const stillWatching = () => !stopped && performance.now() < until && performance.now() >= refreshAvailableAt
      && room.state === ConnectionState.Connected
      && publication.track === track && publication.isEnabled && !publication.isMuted
      && (screenShareViewRevision(publication) === revision
        || (watchingPreview && screenShareViewKinds(publication).primary));

    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof sampleDeadline> | undefined;
    function cancel() {
      recoveryProbes.delete(track);
      clearTimeout(timer);
      deadline?.clear();
    }

    const probe = async () => {
      deadline = sampleDeadline(until - performance.now());
      const current = stillWatching()
        ? await readInbound(track, 'video', pendingProbes, deadline, (source) => source.getRTCStatsReport()).finally(deadline.clear)
        : null;
      deadline = undefined;
      if (recoveryProbes.get(track)?.cancel !== cancel) return;
      if (!current || !stillWatching() || current.counters.id !== start.counters.id
        || current.frames !== start.frames || current.completeFrames !== start.completeFrames) {
        cancel();
        return;
      }
      const timestamp = current.counters.timestamp;
      if (!Number.isFinite(timestamp) || timestamp < samples[samples.length - 1].counters.timestamp) {
        cancel();
        return;
      }
      // 同一轨道从卡片进入主画面时，重新累计干净收包时间，不延长本次观察期限。
      if (watchingPreview && screenShareViewKinds(publication).primary) {
        watchingPreview = false;
        revision = screenShareViewRevision(publication);
        samples.splice(0, samples.length, current);
      }
      while (samples.length > 1 && timestamp - samples[1].counters.timestamp >= RECOVERY_OBSERVATION_MS) samples.shift();
      const interval = readAudioQuality(current.counters, samples[0].counters);
      if (interval.intervalMs !== null && interval.intervalMs >= RECOVERY_OBSERVATION_MS
        && interval.receivedPackets !== null && interval.receivedPackets >= 20
        && interval.lossPercent !== null && interval.lossPercent < 2) {
        // 观察期间可能已点开另一路，卡片不能消耗主画面的刷新机会。
        const canRefresh = screenShareViewKinds(publication).primary || !receivingTracks().videoShares.some(share => share.primary);
        if (canRefresh && refreshVisibleScreenShare(publication, recoveryLifetime.signal)) {
          refreshAvailableAt = performance.now() + REFRESH_COOLDOWN_MS;
        }
        cancel();
        return;
      }
      const advanced = timestamp > samples[samples.length - 1].counters.timestamp;
      if (advanced) samples.push(current);
      // 持续严重丢包时少查一轮，把省下的时间留给后续恢复，不增加总读取次数。
      const skip = advanced && interval.intervalMs !== null && interval.intervalMs >= RECOVERY_OBSERVATION_MS
        && interval.lossPercent !== null && interval.lossPercent >= SEVERE_LOSS_PERCENT;
      if (skip) until = Math.min(startedAt + MAX_RECOVERY_PROBE_MS, until + RECOVERY_POLL_MS);
      timer = setTimeout(() => void probe(), skip ? RECOVERY_POLL_MS * 2 : RECOVERY_POLL_MS);
    };

    recoveryProbes.set(track, { stillWatching, cancel });
    timer = setTimeout(() => void probe(), RECOVERY_POLL_MS);
  }

  function receivingTracks() {
    const participants = [...room.remoteParticipants.values()];
    const shares = participants.flatMap(participant => {
      const publication = participant.getTrackPublication(Track.Source.ScreenShare);
      return publication ? [{ publication, ...screenShareViewKinds(publication) }] : [];
    });
    const videoShares = shares.flatMap(share => {
      const { publication, preview, primary } = share;
      return (primary || preview) && publication.isEnabled && !publication.isMuted && publication.track
        ? [{ ...share, track: publication.track }] : [];
    });
    const microphones = videoShares.length ? participants.flatMap(participant => {
      const publication = participant.getTrackPublication(Track.Source.Microphone);
      return publication?.isEnabled && !publication.isMuted && publication.track
        ? [{ publication, track: publication.track }] : [];
    }) : [];
    return { shares, videoShares, microphones };
  }

  type ReceivingTrack = { publication: RemoteTrackPublication; track: Track };

  async function sampleTracks(tracks: ReceivingTrack[], kind: 'audio' | 'video', deadline: ReturnType<typeof sampleDeadline>) {
    return new Map(await Promise.all(tracks.map(async ({ publication, track }) =>
      [publication, { track, sample: await sampleTrack(track, kind, deadline) }] as const)));
  }

  function currentSamples<T extends ReceivingTrack>(tracks: T[], samples: Awaited<ReturnType<typeof sampleTracks>>) {
    return tracks.flatMap(track => {
      const reading = samples.get(track.publication);
      if (!reading && tracks.length > MAX_TRACKS_PER_KIND) return [];
      return [{ ...track, sample: reading?.track === track.track ? reading.sample : null }];
    });
  }

  async function poll() {
    for (const probe of recoveryProbes.values()) if (!probe.stillWatching()) probe.cancel();
    if (stopped || polling) return;
    let current = receivingTracks();
    const batch = Math.floor(pollCount++ / BATCH_POLLS);
    let selectedVideo = current.videoShares;
    if (selectedVideo.length > MAX_TRACKS_PER_KIND) {
      const primary = selectedVideo.filter(share => share.primary);
      const previews = selectedVideo.filter(share => !share.primary);
      // 优先读取主画面，同时给预览留轮换名额。
      const selectedPrimary = trackBatch(primary, previews.length ? MAX_TRACKS_PER_KIND - 1 : MAX_TRACKS_PER_KIND, batch);
      selectedVideo = [...selectedPrimary, ...trackBatch(previews, MAX_TRACKS_PER_KIND - selectedPrimary.length, batch)];
    }
    polling = true;
    let deadline: ReturnType<typeof sampleDeadline> | undefined;
    try {
      let videoSamples, audioSamples;
      if (selectedVideo.length) {
        deadline = sampleDeadline(SAMPLE_TIMEOUT_MS);
        [videoSamples, audioSamples] = await Promise.all([
          sampleTracks(selectedVideo, 'video', deadline),
          sampleTracks(trackBatch(current.microphones, MAX_TRACKS_PER_KIND, batch), 'audio', deadline),
        ]);
        if (stopped) return;
        // 只有异步采样后才需要重新核对轨道。没有可收画面时仍按当前布局应用保护。
        current = receivingTracks();
      }
      const { shares, videoShares, microphones } = current;
      const video = videoSamples ? currentSamples(videoShares, videoSamples) : [];
      const audio = audioSamples ? currentSamples(microphones, audioSamples) : [];
      const hasPrimary = shares.some(({ publication, primary }) => primary && publication.track && !publication.isMuted);
      const hasSecondary = hasPrimary && shares.some(share => share.preview && !share.primary);
      const allTracksSampled = video.length === videoShares.length && audio.length === microphones.length;
      const stage = policy.observe(classifyScreenShareReception(video.map(({ sample }) => sample),
        audio.map(({ sample }) => sample), allTracksSampled), hasSecondary);
      // 只有卡片时保留一路可见预览，为语音让出带宽，也保留判断网络恢复的收包依据。
      const keepPreview = !hasPrimary && shares.find(({ preview, publication }) =>
        preview && publication.track && !publication.isMuted)?.publication;
      const next = new Set<RemoteTrackPublication>();
      for (const { publication, primary, preview } of shares) {
        const pause = stage !== 'normal' && preview && !primary && publication !== keepPreview;
        // 隐藏期间不收视频，但仍保留上限，避免重新可见时先抢一轮高清流量。
        const limit = stage === 'reduced' ? reducedQuality(publication) : undefined;
        if (pause || limit !== undefined) {
          next.add(publication);
          limitScreenShareReceiving(publication, pause, limit);
        }
      }
      for (const publication of limited) if (!next.has(publication)) limitScreenShareReceiving(publication, false);
      limited.clear();
      for (const publication of next) limited.add(publication);
      for (const { primary, publication, track, sample } of video) {
        // 收起主画面后，卡片是唯一的观看入口，沿用同一套恢复条件和全房冷却。
        // 刚停帧的采样窗里可能还有几帧。观察期间收到任意完整帧即退出，无需先等整窗零帧。
        if ((primary || !hasPrimary) && sample?.videoStalled && sample.framesDecoded !== null
          && (sample.framesDecoded === 0 || (sample.packets !== null && sample.packets >= 20))
          && sample.lost !== null && sample.lost >= 3
          && sample.loss !== null && sample.loss >= SEVERE_LOSS_PERCENT) watchForStalledRecovery(publication, track);
      }
    } finally {
      deadline?.clear();
      polling = false;
    }
  }

  const timer = setInterval(() => void poll(), SAMPLE_MS);
  return () => {
    stopped = true;
    clearInterval(timer);
    for (const probe of recoveryProbes.values()) probe.cancel();
    recoveryLifetime.abort();
    for (const publication of limited) limitScreenShareReceiving(publication, false);
    limited.clear();
  };
}
