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
  return {
    observe(sample: 'bad' | 'good' | 'unknown', hasSecondaryPreviews: boolean) {
      bad = sample === 'bad' ? bad + 1 : 0;
      good = sample === 'good' ? good + 1 : 0;
      if (bad >= BAD_WINDOWS && stage !== 'reduced') {
        stage = stage === 'normal' && hasSecondaryPreviews ? 'previews-paused' : 'reduced';
        bad = 0;
      } else if (good >= RECOVERY_WINDOWS && stage !== 'normal') {
        stage = stage === 'reduced' && hasSecondaryPreviews ? 'previews-paused' : 'normal';
        good = 0;
      }
      return stage;
    },
  };
}

interface MediaSample {
  loss: number | null;
  lost: number;
  packets: number;
  concealment: number | null;
  videoStalled: boolean;
}

export function classifyScreenShareReception(video: MediaSample[], microphone: MediaSample[]) {
  // 单路语音异常可能出在那位成员的发送端，单路掉帧也可能源自编码或解码。
  const validVideo = video.filter((sample): sample is MediaSample & { loss: number } =>
    sample.loss !== null && sample.packets >= 20);
  // 隔离对照中，限速拥塞持续严重掉包；周期性突发丢包下减视频流量无法改善语音。
  const videoLoss = validVideo.filter(sample => sample.lost >= 3 && sample.loss >= 15);
  const audioDamage = microphone.some(sample => sample.concealment !== null && sample.concealment >= 5);
  if (videoLoss.some(sample => sample.videoStalled) || (videoLoss.length && audioDamage)) return 'bad';
  if (validVideo.length && validVideo.every(sample => sample.loss < 2 && !sample.videoStalled) && !audioDamage) return 'good';
  return 'unknown';
}

export function startScreenShareReceiveProtection(room: Room) {
  const policy = createScreenShareReceivePolicy();
  const limited = new Set<RemoteTrackPublication>();
  const previous = new WeakMap<Track, { counters: ReturnType<typeof audioCounters>; frames: number | undefined; freeze: number | undefined }>();
  let stopped = false;
  let polling = false;

  async function sampleTrack(track: Track, kind: 'audio' | 'video'): Promise<MediaSample | null> {
    const report = await track.getRTCStatsReport().catch(() => undefined);
    const inbound = [...(report?.values() ?? [])].filter(stat => stat.type === 'inbound-rtp' && stat.kind === kind);
    if (stopped || inbound.length !== 1) { previous.delete(track); return null; }
    const stat = inbound[0];
    const counters = audioCounters(stat);
    const last = previous.get(track);
    const frames = typeof stat.framesDecoded === 'number' ? stat.framesDecoded : undefined;
    const freeze = typeof stat.totalFreezesDuration === 'number' ? stat.totalFreezesDuration : undefined;
    previous.set(track, { counters, frames, freeze });
    const interval = readAudioQuality(counters, last?.counters);
    if (interval.intervalMs === null || interval.intervalMs < 1_000 || interval.intervalMs > 3_500) return null;
    const videoStalled = Boolean(kind === 'video' && last && (
      (frames !== undefined && last.frames !== undefined && frames >= last.frames && frames - last.frames < interval.intervalMs * 0.008)
      || (freeze !== undefined && last.freeze !== undefined && freeze - last.freeze >= 0.3)));
    return { loss: interval.lossPercent, lost: interval.lostPackets ?? 0,
      packets: (interval.receivedPackets ?? 0) + (interval.lostPackets ?? 0),
      concealment: interval.concealmentPercent, videoStalled };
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
      const stage = policy.observe(classifyScreenShareReception(video.filter(x => x !== null), audio.filter(x => x !== null)), hasSecondary);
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
