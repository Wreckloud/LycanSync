import { Track, type LocalVideoTrack, type Participant, type Room, type TrackPublication } from 'livekit-client';
import { readTrackStats, readTrackTarget, readTransportFeedback, readVideoLayers, readVideoSourceSample, type TrackTarget, type VideoLayerStats } from '../rtc/mediaStats';
import { readNativeVideoInput } from '../rtc/nativeScreenVideo';
import { audioCounters, readAudioQuality, readMicrophoneUplink } from './audioQuality';
import { frameTimingInterval, readFrameTiming } from './videoFrameTiming';
import { isScreenShareViewVisible, readScreenShareViewing } from '../rtc/screenShareViewing';

const SAMPLE_DEADLINE_MS = 1_000;
const SAMPLE_EXPIRED = Symbol();
const pendingTrackStats = new WeakSet<Track>();
type DesktopBridge = NonNullable<Window['lycanDesktop']>;
const pendingProcessMetrics = new WeakSet<DesktopBridge>();
const pendingNativeDiagnostics = new WeakSet<DesktopBridge>();

async function readWithinSample<Source extends object, Value>(pending: WeakSet<Source>, source: Source,
  deadline: Promise<typeof SAMPLE_EXPIRED>, read: () => Promise<Value>): Promise<Value> {
  if (pending.has(source)) throw new Error('diagnosticReadPending');
  pending.add(source);
  // 采样超时不能取消 SDK 或 IPC 调用，等实际回包才允许同一来源重试。
  const reading = (async () => {
    try { return await read(); }
    finally { pending.delete(source); }
  })();
  const result = await Promise.race([reading, deadline]);
  if (result === SAMPLE_EXPIRED) throw new Error('diagnosticReadTimeout');
  return result;
}

// 字段可写不代表浏览器按请求的时长播放。单独记录接收器读回值，和统计到的实际等待对照。
function playoutPreference(track: Track): number | 'auto' | null {
  if (!('receiver' in track)) return null;
  const receiver = track.receiver as RTCRtpReceiver | undefined;
  try {
    const target = receiver?.jitterBufferTarget;
    return target === null ? 'auto' : typeof target === 'number' && Number.isFinite(target) ? target : null;
  } catch {
    // 接收器已失效时仍保留同轮取得的其他统计。
    return null;
  }
}

export interface StreamStats {
  identity: string;
  name: string;
  direction: '发送' | '接收';
  target: TrackTarget | null;
  sourceFrames: number | null;
  sourceFps: number | null;
  sourceIntervalMs: number | null;
  playbackFrames: number | null;
  playbackFps: number | null;
  playbackIntervalMs: number | null;
  playbackDrops: number | null;
  playoutPreference?: ReturnType<typeof playoutPreference>;
  frameTiming?: ReturnType<typeof frameTimingInterval>;
  layers: VideoLayerStats[];
  nativeInput: ReturnType<typeof readNativeVideoInput>;
  nativeInputInterval: { elapsedMs: number; receivedFrames: number; submittedFrames: number; backpressureDroppedFrames: number;
    averagePendingMs?: number | null; averageWriteMs?: number | null;
    receivedFps: number; submittedFps: number; backpressureDropRate: number | null } | null;
  /** 仅供本次报告识别轨道重建；不得导出。 */
  sessionKey: string | null;
  /** 同次发布在收发两端相同，不使用成员账号或设备标识。 */
  shareReference?: string;
  subscription: { subscribed: boolean | null; enabled: boolean | null; muted: boolean | null };
  viewing: ReturnType<typeof readScreenShareViewing>;
}

export interface MediaDiagnosticsSnapshot {
  time: string;
  pageVisible: boolean;
  participantCount: number;
  remoteParticipantCount: number | null;
  roomState: string | null;
  dynacast: boolean | null;
  omittedParticipants: number;
  streams: StreamStats[];
  audio: { identity: string; source: 'microphone' | 'screen_share_audio'; direction: '发送' | '接收';
    microphoneReference?: string;
    playoutPreference?: ReturnType<typeof playoutPreference>;
    statsSampledAt?: string | null;
    iceProtocol?: VideoLayerStats['iceProtocol'];
    sampleRate: number | null; channels: number | null; packetsLost: number | null; jitterMs: number | null;
    quality?: ReturnType<typeof readAudioQuality> | null; uplink?: ReturnType<typeof readMicrophoneUplink> }[];
  process: DesktopProcessMetrics | null;
  native: NativeCaptureDiagnostics | null;
  nativeInterval: { elapsedMs: number; framesReceived: number; framesProcessed: number;
    averageGpuCopyMs?: number | null; averageTextureTransferMs?: number | null;
    receivedFps: number; processedFps: number } | null;
  obsRenderInterval: { elapsedMs: number; totalFrames: number; laggedFrames: number;
    renderedFps: number; laggedPercent: number | null } | null;
  failures: string[];
}

function intervalMean(total: number | undefined, previous: number | undefined, count: number) {
  return total !== undefined && previous !== undefined && total >= previous && count > 0
    ? Math.round((total - previous) * 10 / count) / 10 : null;
}

/** 面板和主动记录共用同一采样器；只读现有轨道，不创建采集、订阅或房间。 */
export function createMediaDiagnosticsSampler() {
  const previousAudio = new Map<string, ReturnType<typeof audioCounters>>();
  const previous: Parameters<typeof readVideoLayers>[2] = new Map();
  const previousSource: Parameters<typeof readVideoSourceSample>[2] = new Map();
  const previousPlayback = new WeakMap<HTMLVideoElement, { trackId: string; viewingRevision: number | null; frames: number;
    timestamp: number; timing: ReturnType<typeof readFrameTiming> }>();
  const previousNativeInput = new Map<string, NonNullable<StreamStats['nativeInput']> & { timestamp: number }>();
  const publicationReferences = new WeakMap<TrackPublication, { sid: string; value: Promise<string | undefined> }>();
  let previousNative: { signature: string; framesReceived: number; framesProcessed: number; timestamp: number;
    gpuCopyMs?: number; textureTransfers?: number; totalTextureTransferMs?: number } | null = null;
  let previousObsRender: { signature: string; counters: ObsRenderDiagnostics } | null = null;

  function publicationReferenceFor(publication: TrackPublication | undefined, kind: 'share' | 'microphone') {
    const sid = publication?.trackSid;
    const subtle = globalThis.crypto?.subtle;
    const sidPattern = kind === 'share' ? /^TR_VS[a-zA-Z0-9]{12}$/ : /^TR_AM[a-zA-Z0-9]{12}$/;
    if (!publication || !sid || !sidPattern.test(sid) || !subtle) return undefined;
    const cached = publicationReferences.get(publication);
    if (cached?.sid === sid) return cached.value;
    const input = new TextEncoder().encode(`lycansync-diagnostic-${kind}-v1:${sid}`);
    // 摘要不可用时仍记录媒体统计。
    const value = subtle.digest('SHA-256', input).then(hash =>
      Array.from(new Uint8Array(hash, 0, 12), byte => byte.toString(16).padStart(2, '0')).join(''), () => undefined);
    publicationReferences.set(publication, { sid, value });
    return value;
  }

  function readObsRenderInterval(native: NativeCaptureDiagnostics | null): MediaDiagnosticsSnapshot['obsRenderInterval'] {
    const current = native?.obsRender;
    if (native?.state !== 'running' || native.captureBackend !== 'obsLibobs' || native.captureSuspended === true
        || !current || current.elapsedMs < 2000 || current.activeFps === null || current.averageRenderMs === null) {
      previousObsRender = null;
      return null;
    }
    const signature = [native.sessionId, current.configuration, native.frameWidth, native.frameHeight].join('|');
    const previous = previousObsRender;
    previousObsRender = { signature, counters: { ...current } };
    if (!previous || previous.signature !== signature) return null;
    const elapsedMs = current.elapsedMs - previous.counters.elapsedMs;
    const totalFrames = current.totalFrames - previous.counters.totalFrames;
    const laggedFrames = current.laggedFrames - previous.counters.laggedFrames;
    if (elapsedMs <= 0 || totalFrames < 0 || laggedFrames < 0 || laggedFrames > totalFrames) return null;
    // OBS 总数含错过的时隙；扣除延误后才是实际执行的渲染循环，不代表不同来源画面。
    return { elapsedMs, totalFrames, laggedFrames, renderedFps: Math.round((totalFrames - laggedFrames) * 1000 / elapsedMs),
      laggedPercent: totalFrames > 0 ? Math.round(laggedFrames / totalFrames * 10_000) / 100 : null };
  }

  function readNativeInterval(native: NativeCaptureDiagnostics | null) {
    const timestamp = performance.now();
    if (native?.state !== 'running' || typeof native.framesReceived !== 'number'
        || typeof native.framesProcessed !== 'number') {
      previousNative = null;
      return null;
    }
    const signature = [native.sessionId, native.helperVersion, native.captureBackend, native.sourceKind,
      native.frameWidth, native.frameHeight, native.obsRender?.configuration].join('|');
    const last = previousNative;
    const gpuCopyMs = native.obsRender?.totalGpuCopyUs === undefined ? undefined : native.obsRender.totalGpuCopyUs / 1000;
    previousNative = { signature, framesReceived: native.framesReceived, framesProcessed: native.framesProcessed, timestamp,
      gpuCopyMs, textureTransfers: native.textureTransfers, totalTextureTransferMs: native.totalTextureTransferMs };
    const elapsedMs = last && signature === last.signature ? timestamp - last.timestamp : 0;
    if (!last || elapsedMs <= 0 || signature !== last.signature
        || native.framesReceived < last.framesReceived || native.framesProcessed < last.framesProcessed) return null;
    return { elapsedMs: Math.round(elapsedMs), framesReceived: native.framesReceived - last.framesReceived,
      framesProcessed: native.framesProcessed - last.framesProcessed,
      averageGpuCopyMs: intervalMean(gpuCopyMs, last.gpuCopyMs, native.framesProcessed - last.framesProcessed),
      averageTextureTransferMs: native.textureTransfers !== undefined && last.textureTransfers !== undefined
        ? intervalMean(native.totalTextureTransferMs, last.totalTextureTransferMs, native.textureTransfers - last.textureTransfers) : null,
      receivedFps: Math.round((native.framesReceived - last.framesReceived) * 1000 / elapsedMs),
      processedFps: Math.round((native.framesProcessed - last.framesProcessed) * 1000 / elapsedMs) };
  }

  function readPlayback(track: Track, viewing: StreamStats['viewing'], publication: object | null) {
    if (viewing?.visibleViews === 0) return { frames: null, fps: null, intervalMs: null, dropped: null };
    const video = track.attachedElements.filter((element): element is HTMLVideoElement =>
      // 独立观看窗有自己的构造器，不能用主窗口的 instanceof 排除其视频。
      element.tagName === 'VIDEO' && element.isConnected && !element.ownerDocument.hidden
      && (!publication || isScreenShareViewVisible(publication, element as HTMLVideoElement) !== false)
      && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0)
      .sort((left, right) => right.clientWidth - left.clientWidth)[0];
    if (!video) return { frames: null, fps: null, intervalMs: null, dropped: null };
    const quality = video.getVideoPlaybackQuality();
    const timestamp = performance.now();
    const displayedFrames = quality.totalVideoFrames - quality.droppedVideoFrames;
    const trackId = track.mediaStreamTrack.id;
    const previous = previousPlayback.get(video);
    const viewingRevision = viewing?.revision ?? null;
    const last = previous?.trackId === trackId && previous.viewingRevision === viewingRevision ? previous : undefined;
    const timing = readFrameTiming(video);
    previousPlayback.set(video, { trackId, viewingRevision, frames: displayedFrames, timestamp, timing });
    const elapsedSeconds = last ? (timestamp - last.timestamp) / 1000 : 0;
    const comparable = last && elapsedSeconds > 0 && displayedFrames >= last.frames;
    return { frames: displayedFrames, fps: comparable ? Math.round((displayedFrames - last.frames) / elapsedSeconds) : null,
      timing: comparable && displayedFrames > last.frames ? frameTimingInterval(timing, last.timing) : null,
      intervalMs: comparable ? Math.round(elapsedSeconds * 1000) : null, dropped: quality.droppedVideoFrames };
  }

  async function collect(room: Room | null, participants: Participant[]): Promise<MediaDiagnosticsSnapshot> {
    if (!room) participants = [];
    const snapshot: MediaDiagnosticsSnapshot = { time: new Date().toISOString(), pageVisible: !document.hidden,
      participantCount: participants.length, omittedParticipants: Math.max(0, participants.length - 32),
      remoteParticipantCount: room?.remoteParticipants?.size ?? null, roomState: room?.state ?? null,
      dynacast: typeof room?.options?.dynacast === 'boolean' ? room.options.dynacast : null,
      streams: [], audio: [], process: null, native: null, nativeInterval: null, obsRenderInterval: null, failures: [] };
    let expire!: () => void;
    const deadline = new Promise<typeof SAMPLE_EXPIRED>(resolve => { expire = () => resolve(SAMPLE_EXPIRED); });
    const timer = setTimeout(expire, SAMPLE_DEADLINE_MS);
    const bridge = window.lycanDesktop;
    const desktopReads = bridge ? Promise.all([
      readWithinSample(pendingProcessMetrics, bridge, deadline, () => bridge.getProcessMetrics())
        .then(value => { snapshot.process = value; })
        .catch(() => { snapshot.failures.push('processMetricsUnavailable'); }),
      // 只有本机正在发送时读取 helper，不能因为查看诊断而启动空闲采集进程。
      room && (room.localParticipant.isMicrophoneEnabled || room.localParticipant.isScreenShareEnabled)
        ? readWithinSample(pendingNativeDiagnostics, bridge, deadline, () => bridge.getNativeMediaDiagnostics())
          .then(value => {
            snapshot.native = value;
            snapshot.nativeInterval = readNativeInterval(value);
            snapshot.obsRenderInterval = readObsRenderInterval(value);
          })
          .catch(() => { snapshot.failures.push('nativeDiagnosticsUnavailable'); }) : Promise.resolve(),
    ]) : Promise.resolve();
    const activeTrackIds = new Set<string>();
    const trackReads = Promise.all(participants.slice(0, 32).map(async (participant) => {
      const local = participant === room?.localParticipant;
      const direction = local ? '发送' as const : '接收' as const;
      await Promise.all([Track.Source.ScreenShare, Track.Source.Microphone, Track.Source.ScreenShareAudio].map(async (source) => {
        const publication = participant.getTrackPublication(source);
        const track = publication?.track;
        const remote = !local && publication && 'isEnabled' in publication ? publication : null;
        const subscription = { subscribed: local ? null : publication?.isSubscribed ?? null,
          enabled: remote ? remote.isEnabled : null, muted: publication?.isMuted ?? null };
        const viewing = source === Track.Source.ScreenShare && remote ? readScreenShareViewing(remote) : null;
        const shareReference = source === Track.Source.ScreenShare ? publicationReferenceFor(publication, 'share') : undefined;
        if (!track) {
          // 未订阅的共享也保留状态，避免把“尚未接收”误看成房间里没有共享。
          if (source === Track.Source.ScreenShare && publication) {
            snapshot.streams.push({ identity: participant.identity, name: participant.name || participant.identity,
              direction, target: null, sourceFrames: null, sourceFps: null, playbackFrames: null, playbackFps: null,
              playbackDrops: null,
              sourceIntervalMs: null, playbackIntervalMs: null, nativeInput: null, nativeInputInterval: null,
              sessionKey: null, shareReference: await shareReference, subscription, viewing, layers: [] });
          }
          return;
        }
        const trackId = track.mediaStreamTrack.id;
        activeTrackIds.add(trackId);
        try {
          const report = await readWithinSample(pendingTrackStats, track, deadline, () => readTrackStats(track));
          if (source === Track.Source.ScreenShare) {
            const playback = readPlayback(track, viewing, remote);
            const encodings = local ? (track as LocalVideoTrack).sender?.getParameters().encodings : undefined;
            const sourceSample = local && report ? readVideoSourceSample(report, trackId, previousSource)
              : { frames: null, fps: null, intervalMs: null };
            const nativeInput = local ? readNativeVideoInput(track.mediaStreamTrack) : null;
            const nativeTimestamp = performance.now();
            const previousInput = nativeInput ? previousNativeInput.get(trackId) : undefined;
            let nativeInputInterval: StreamStats['nativeInputInterval'] = null;
            if (nativeInput) {
              previousNativeInput.set(trackId, { ...nativeInput, timestamp: nativeTimestamp });
              const elapsedMs = previousInput ? nativeTimestamp - previousInput.timestamp : 0;
              if (previousInput && previousInput.sessionId === nativeInput.sessionId && elapsedMs > 0
                  && nativeInput.receivedFrames >= previousInput.receivedFrames
                  && nativeInput.submittedFrames >= previousInput.submittedFrames
                  && nativeInput.backpressureDroppedFrames >= previousInput.backpressureDroppedFrames) {
                const received = nativeInput.receivedFrames - previousInput.receivedFrames;
                const submitted = nativeInput.submittedFrames - previousInput.submittedFrames;
                const backpressureDropped = nativeInput.backpressureDroppedFrames - previousInput.backpressureDroppedFrames;
                nativeInputInterval = { elapsedMs: Math.round(elapsedMs), receivedFrames: received,
                  averagePendingMs: intervalMean(nativeInput.totalPendingMs, previousInput.totalPendingMs, submitted),
                  averageWriteMs: intervalMean(nativeInput.totalWriteMs, previousInput.totalWriteMs,
                    nativeInput.completedWrites - previousInput.completedWrites),
                  submittedFrames: submitted, backpressureDroppedFrames: backpressureDropped,
                  receivedFps: Math.round(received * 1000 / elapsedMs),
                  submittedFps: Math.round(submitted * 1000 / elapsedMs),
                  backpressureDropRate: received > 0
                    ? Math.round(backpressureDropped / received * 10_000) / 100
                    : null };
              }
            }
            snapshot.streams.push({ identity: participant.identity, name: participant.name || participant.identity,
              direction, target: local ? readTrackTarget(track.mediaStreamTrack.getSettings()) : null,
              sourceFrames: sourceSample.frames, sourceFps: sourceSample.fps, sourceIntervalMs: sourceSample.intervalMs,
              playbackFrames: playback.frames, playbackFps: playback.fps, playbackIntervalMs: playback.intervalMs,
              playbackDrops: playback.dropped, frameTiming: playback.timing,
              playoutPreference: local ? undefined : playoutPreference(track),
              nativeInput, nativeInputInterval,
              sessionKey: local ? `${trackId}:${nativeInput?.sessionId ?? ''}` : trackId,
              shareReference: await shareReference,
              subscription, viewing,
              layers: report ? readVideoLayers(report, local ? 'outbound-rtp' : 'inbound-rtp', previous, trackId, encodings) : [] });
          } else {
            const settings = track.mediaStreamTrack.getSettings();
            let packetsLost: number | null = null;
            let jitterMs: number | null = null;
            let iceProtocol: VideoLayerStats['iceProtocol'];
            let quality: ReturnType<typeof readAudioQuality> | null = null;
            let uplink: ReturnType<typeof readMicrophoneUplink> | undefined;
            const senders: RTCOutboundRtpStreamStats[] = [];
            const receivers: RTCInboundRtpStreamStats[] = [];
            report?.forEach((stat) => {
              if (stat.kind !== 'audio') return;
              if (subscription.muted || subscription.enabled === false || subscription.subscribed === false) return;
              if (local && source === Track.Source.Microphone && stat.type === 'outbound-rtp') {
                if (stat.active !== false) senders.push(stat);
                return;
              }
              if (!local && stat.type === 'inbound-rtp') receivers.push(stat);
            });
            // 接收端重建时可能同时出现新旧流，不能按报告顺序选取计数。
            const receiver = receivers.length === 1 ? receivers[0] : undefined;
            if (report && receiver) {
              if (receiver.transportId) iceProtocol = readTransportFeedback(report, receiver.transportId).iceProtocol;
              const counters = audioCounters(receiver);
              quality = readAudioQuality(counters, previousAudio.get(trackId));
              previousAudio.set(trackId, counters);
              if (typeof receiver.packetsLost === 'number') packetsLost = receiver.packetsLost;
              if (typeof receiver.jitter === 'number') jitterMs = Math.round(receiver.jitter * 1000);
            }
            // 重发布时若仍有两个发送流，不能任选其一作为麦克风的上行。
            const sender = senders.length === 1 ? senders[0] : undefined;
            if (report && sender) {
              if (sender.transportId) iceProtocol = readTransportFeedback(report, sender.transportId).iceProtocol;
              uplink = readMicrophoneUplink(report, sender, previousAudio.get(trackId));
              previousAudio.set(trackId, audioCounters(sender));
            }
            // 取参与计算的 RTP 报告时间；请求开始和回包收到时都可能与它不同。
            const rtpStats = receiver ?? sender;
            snapshot.audio.push({ identity: participant.identity, source: source === Track.Source.Microphone
              ? 'microphone' : 'screen_share_audio', direction, sampleRate: settings.sampleRate ?? null,
              ...(source === Track.Source.Microphone && { microphoneReference: await publicationReferenceFor(publication, 'microphone') }),
              statsSampledAt: rtpStats && Number.isFinite(rtpStats.timestamp) ? new Date(rtpStats.timestamp).toJSON() : null,
              playoutPreference: local ? undefined : playoutPreference(track),
              channels: settings.channelCount ?? null, packetsLost, jitterMs, quality, uplink, iceProtocol });
            if (!quality && !uplink) previousAudio.delete(trackId);
          }
        } catch {
          previousAudio.delete(trackId);
          snapshot.failures.push(source === Track.Source.ScreenShare ? 'videoStatsUnavailable' : 'audioStatsUnavailable');
        }
      }));
    }));
    try { await Promise.all([trackReads, desktopReads]); }
    finally { clearTimeout(timer); expire(); }
    // 重发布或切换来源后不保留旧轨道统计，避免记录越久缓存越大。
    if (previous.size) {
      const activeTrackPrefixes = Array.from(activeTrackIds, (id) => `${id}:`);
      for (const key of previous.keys()) if (!activeTrackPrefixes.some((prefix) => key.startsWith(prefix))) previous.delete(key);
    }
    for (const key of previousSource.keys()) if (!activeTrackIds.has(key)) previousSource.delete(key);
    for (const key of previousAudio.keys()) if (!activeTrackIds.has(key)) previousAudio.delete(key);
    for (const key of previousNativeInput.keys()) if (!activeTrackIds.has(key)) previousNativeInput.delete(key);
    if (!snapshot.native) { previousNative = null; previousObsRender = null; }
    snapshot.streams.sort((left, right) => left.identity.localeCompare(right.identity));
    return snapshot;
  }
  return { collect };
}
