import { Track, VideoQuality, type RemoteTrackPublication, type Room } from 'livekit-client';
import { audioCounters, readAudioQuality } from '../diagnostics/audioQuality';
import { limitScreenShareReceiving, screenShareViewKinds } from './screenShareViewing';

const SAMPLE_MS = 2_000;
const BAD_WINDOWS = 3;
const RECOVERY_WINDOWS = 10;
const MAX_TRACKS_PER_KIND = 8;

export function createScreenShareReceivePolicy() {
  let stage: 'normal' | 'previews-paused' | 'reduced' = 'normal';
  let bad = 0;
  let good = 0;
  let quiet = 0;
  return {
    observe(sample: 'bad' | 'good' | 'quiet' | 'unknown', hasSecondaryPreviews: boolean) {
      bad = sample === 'bad' ? bad + 1 : 0;
      quiet = sample === 'quiet' ? quiet + 1 : 0;
      // 静态画面的空闲窗口可延续恢复观察；约 20 秒没有解码进展后，旧证据失效。
      if (sample === 'good') good++;
      else if (sample === 'quiet' && good && quiet < RECOVERY_WINDOWS) good = Math.min(good + 1, RECOVERY_WINDOWS);
      else good = 0;
      if (bad >= BAD_WINDOWS && stage !== 'reduced') {
        stage = stage === 'normal' && hasSecondaryPreviews ? 'previews-paused' : 'reduced';
        bad = 0;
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

export function classifyScreenShareReception(video: (MediaSample | null)[], microphone: (MediaSample | null)[],
  allTracksSampled = true) {
  // 单路语音异常可能出在那位成员的发送端，单路掉帧也可能源自编码或解码。
  const availableVideo = video.filter(sample => sample !== null);
  const validVideo = availableVideo.filter((sample): sample is MediaSample & { loss: number; lost: number } =>
    sample.loss !== null && sample.packets !== null && sample.packets >= 20 && sample.lost !== null);
  // 隔离对照中，限速拥塞持续严重掉包；周期性突发丢包下减视频流量无法改善语音。
  const videoLoss = validVideo.filter(sample => sample.lost >= 3 && sample.loss >= 15);
  const audioDamage = microphone.some(sample => sample !== null && sample.concealment !== null && sample.concealment >= 5);
  if (videoLoss.some(sample => sample.videoStalled) || (videoLoss.length && audioDamage)) {
    // 其他画面有正常收包和解码时，单路卡顿不足以暂停全组预览。
    const isolatedLoss = allTracksSampled && videoLoss.length === 1 && video.length > 1
      && video.every(sample => sample === videoLoss[0] || (sample !== null && sample.loss !== null && sample.loss < 2
        && sample.packets !== null && sample.packets > 0 && sample.framesDecoded !== null && sample.framesDecoded > 0
        && (sample.freezeDuration === undefined || sample.freezeDuration === 0)))
      && microphone.every(sample => sample !== null && sample.concealment !== null && sample.concealment < 5);
    return isolatedLoss ? 'unknown' : 'bad';
  }
  if (!video.length || availableVideo.length !== video.length || microphone.some(sample => sample === null) || audioDamage) return 'unknown';
  // 恢复看真实收包、解码和冻结增量，不把静态桌面的低帧率当成持续拥塞。
  if (!availableVideo.every(sample => sample.packets !== null && sample.lost !== null
    && sample.framesDecoded !== null && (sample.freezeDuration === 0
      || (sample.freezeDuration === undefined && sample.packets > 0 && sample.framesDecoded > 0 && sample.loss !== null))
    && (sample.packets === 0 || (sample.loss !== null && sample.loss < 2))
    && (sample.framesDecoded > 0 || sample.lost === 0))) return 'unknown';
  return availableVideo.some(sample => sample.packets !== null && sample.packets > 0
    && sample.framesDecoded !== null && sample.framesDecoded > 0) ? 'good' : 'quiet';
}

export function startScreenShareReceiveProtection(room: Room) {
  const policy = createScreenShareReceivePolicy();
  const limited = new Set<RemoteTrackPublication>();
  const previous = new WeakMap<Track, { counters: ReturnType<typeof audioCounters>; frames: number | undefined; freeze: number | null | undefined }>();
  let stopped = false;
  let polling = false;

  async function sampleTrack(track: Track, kind: 'audio' | 'video'): Promise<MediaSample | null> {
    const report = await track.getRTCStatsReport().catch(() => undefined);
    const inbound = [...(report?.values() ?? [])].filter(stat => stat.type === 'inbound-rtp' && stat.kind === kind);
    if (stopped || inbound.length !== 1) { previous.delete(track); return null; }
    const stat = inbound[0];
    const counters = audioCounters(stat);
    const last = previous.get(track);
    const frames = typeof stat.framesDecoded === 'number' && Number.isFinite(stat.framesDecoded) && stat.framesDecoded >= 0
      ? stat.framesDecoded : undefined;
    const freeze = stat.totalFreezesDuration === undefined ? undefined
      : typeof stat.totalFreezesDuration === 'number' && Number.isFinite(stat.totalFreezesDuration) && stat.totalFreezesDuration >= 0
        ? stat.totalFreezesDuration : null;
    previous.set(track, { counters, frames, freeze });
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

  async function poll() {
    if (stopped || polling) return;
    const participants = [...room.remoteParticipants.values()];
    const shares = participants.flatMap(participant => {
      const publication = participant.getTrackPublication(Track.Source.ScreenShare);
      return publication ? [{ publication, ...screenShareViewKinds(publication) }] : [];
    });
    const videoTracks = shares.flatMap(({ publication, preview, primary }) =>
      (primary || preview) && publication.isEnabled && !publication.isMuted && publication.track ? [publication.track] : []);
    const microphones = videoTracks.length ? participants.flatMap(participant => {
      const publication = participant.getTrackPublication(Track.Source.Microphone);
      return publication?.isEnabled && !publication.isMuted && publication.track ? [publication.track] : [];
    }) : [];
    polling = true;
    try {
      const [video, audio] = await Promise.all([
        Promise.all(videoTracks.slice(0, MAX_TRACKS_PER_KIND).map(track => sampleTrack(track, 'video'))),
        Promise.all(microphones.slice(0, MAX_TRACKS_PER_KIND).map(track => sampleTrack(track, 'audio'))),
      ]);
      if (stopped) return;
      // 查询期间用户可以关闭独立窗或主动打开被暂停的卡片。
      const visible = shares.map(({ publication }) => ({ publication, ...screenShareViewKinds(publication) }));
      const hasPrimary = visible.some(({ publication, primary }) => primary && publication.track && !publication.isMuted);
      const hasSecondary = hasPrimary && visible.some(share => share.preview && !share.primary);
      const allTracksSampled = video.length === videoTracks.length && audio.length === microphones.length;
      const stage = policy.observe(classifyScreenShareReception(video, audio, allTracksSampled), hasSecondary);
      const next = new Set<RemoteTrackPublication>();
      for (const { publication, primary, preview } of visible) {
        const pause = stage !== 'normal' && hasPrimary && preview && !primary;
        const limit = stage === 'reduced' && (primary || preview) ? VideoQuality.MEDIUM : undefined;
        if (pause || limit !== undefined) {
          next.add(publication);
          limitScreenShareReceiving(publication, pause, limit);
        }
      }
      for (const publication of limited) if (!next.has(publication)) limitScreenShareReceiving(publication, false);
      limited.clear();
      for (const publication of next) limited.add(publication);
    } finally { polling = false; }
  }

  const timer = setInterval(() => void poll(), SAMPLE_MS);
  return () => {
    stopped = true;
    clearInterval(timer);
    for (const publication of limited) limitScreenShareReceiving(publication, false);
    limited.clear();
  };
}
