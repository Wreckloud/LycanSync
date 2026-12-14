import type { Room, Track } from 'livekit-client';

const pendingTrackReports = new WeakMap<Track, Promise<RTCStatsReport | undefined>>();

export function readTrackStats(track: Track) {
  const pending = pendingTrackReports.get(track);
  if (pending) return pending;
  // 常规采样只合并重叠请求；完成后各调用方仍按自己的时间间隔取新报告。
  const reading = track.getRTCStatsReport().finally(() => pendingTrackReports.delete(track));
  pendingTrackReports.set(track, reading);
  return reading;
}

export interface VideoLayerStats {
  id: string;
  rid?: 'q' | 'h' | 'f';
  active: boolean | null;
  size: string;
  frameCount: number | null;
  keyFrames?: number | null;
  framesReceived?: number | null;
  jitterBufferEmittedCount?: number | null;
  retransmittedPacketsReceived?: number | null;
  nackCount?: number | null;
  pliCount?: number | null;
  fps: number | null;
  intervalMs: number | null;
  bitrateKbps: number | null;
  codec: string;
  h264ProfileLevelId?: string;
  limitation: string | null;
  lostPackets: number | null;
  encoder: string | null;
  powerEfficientEncoder: boolean | null;
  averageEncodeMs: number | null;
  averageEncodeQp?: number;
  targetEncodeKbps?: number;
  decoder: string | null;
  powerEfficientDecoder: boolean | null;
  averageDecodeMs: number | null;
  freezeCount: number | null;
  totalFreezeDurationMs: number | null;
  droppedFrames: number | null;
  roundTripMs: number | null;
  transportRoundTripMs: number | null;
  iceProtocol?: 'udp' | 'tcp';
  receiverReportedLossPercent: number | null;
  receiverReportedLostPackets?: number | null;
  feedbackAgeMs: number | null;
  receiveLossPercent: number | null;
  jitterBufferMs: number | null;
  jitterBufferTargetMs?: number | null;
  jitterBufferMinimumMs?: number | null;
  packetSendDelayMs?: number | null;
}

type PreviousSample = { bytes: number | null; frames: number | null; timestamp: number; encodeTime: number | null;
  encodedQpSum: number | null; codecId: string | undefined; h264ProfileLevelId: string | undefined;
  decodeTime: number | null;
  packetsReceived: number | null; packetsLost: number | null; jitterBufferDelay: number | null;
  jitterBufferTargetDelay: number | null; jitterBufferMinimumDelay: number | null;
  packetsSent: number | null; totalPacketSendDelay: number | null;
  jitterBufferEmittedCount: number | null; feedbackTimestamp: number | null;
  candidatePairId: string | null; candidatePairResponses: number | null };
type PreviousSourceSample = { frames: number; timestamp: number };

export interface VideoSourceSample {
  frames: number | null;
  fps: number | null;
  intervalMs: number | null;
}

export interface TrackTarget {
  displaySurface: string | null;
  resolution: string | null;
  frameRate: number | null;
}

/** 轨道设置只是采集端的目标约束，其中的 frameRate 不能当作实际采集帧率展示。 */
export function readTrackTarget(settings: MediaTrackSettings): TrackTarget {
  const { width, height, frameRate } = settings;
  return {
    displaySurface: typeof settings.displaySurface === 'string' ? settings.displaySurface : null,
    resolution: typeof width === 'number' && width > 0 && typeof height === 'number' && height > 0
      ? `${width}×${height}` : null,
    frameRate: typeof frameRate === 'number' && frameRate > 0 ? Math.round(frameRate) : null,
  };
}

export function formatTrackTarget(target: TrackTarget): string {
  return `${target.resolution ?? '未知'}${target.frameRate === null ? '' : ` · ${target.frameRate} fps`}`;
}

/** 采集源帧率位于编码之前；轨道设置里的 frameRate 只是约束结果，不能替代此值。 */
export function readVideoSourceSample(
  report: RTCStatsReport,
  trackId: string,
  previous: Map<string, PreviousSourceSample>,
): VideoSourceSample {
  let fps: number | null = null;
  let intervalMs: number | null = null;
  let frames: number | null = null;
  report.forEach((stat) => {
    if (stat.type !== 'media-source' || stat.kind !== 'video' || stat.trackIdentifier !== trackId) return;
    const last = previous.get(trackId);
    if (typeof stat.frames === 'number') {
      frames = stat.frames;
      previous.set(trackId, { frames: stat.frames, timestamp: stat.timestamp });
    }
    const elapsedSeconds = last ? (stat.timestamp - last.timestamp) / 1000 : 0;
    if (last && elapsedSeconds > 0 && typeof stat.frames === 'number' && stat.frames >= last.frames) {
      intervalMs = Math.round(elapsedSeconds * 1000);
      fps = Math.round((stat.frames - last.frames) / elapsedSeconds);
    }
  });
  return { frames, fps, intervalMs };
}

export function readTransportFeedback(report: RTCStatsReport, transportId: string,
  last?: { candidatePairId: string | null; candidatePairResponses: number | null }) {
  // 必须沿当前轨道的传输关系查找已选 ICE 连接，不能拿其他候选或轨道补缺。
  const transport = report.get(transportId);
  const pair = transport?.type === 'transport' ? report.get(transport.selectedCandidatePairId) : undefined;
  const selectedPair = pair?.type === 'candidate-pair' && pair.state === 'succeeded' ? pair : undefined;
  const remoteCandidate = selectedPair && report.get(selectedPair.remoteCandidateId);
  const protocol = remoteCandidate?.type === 'remote-candidate' ? remoteCandidate.protocol : undefined;
  const iceProtocol: VideoLayerStats['iceProtocol'] = protocol === 'udp' || protocol === 'tcp' ? protocol : undefined;
  const candidatePairId = typeof selectedPair?.id === 'string' ? selectedPair.id : null;
  const responses = finite(selectedPair?.responsesReceived);
  const candidatePairResponses = responses !== null && Number.isSafeInteger(responses) && responses >= 0 ? responses : null;
  const transportRoundTripTime = finite(selectedPair?.currentRoundTripTime);
  const hasNewTransportFeedback = candidatePairId !== null && candidatePairResponses !== null && candidatePairResponses > 0
    && (!last || last.candidatePairId !== candidatePairId || last.candidatePairResponses === null
      || candidatePairResponses > last.candidatePairResponses);
  const milliseconds = hasNewTransportFeedback && transportRoundTripTime !== null && transportRoundTripTime >= 0
    ? transportRoundTripTime * 1000 : null;
  return { candidatePairId, candidatePairResponses, milliseconds, iceProtocol };
}

export function createRoomLatencySampler(room: Room) {
  let previousTransport: NonNullable<Room['engine']['pcManager']>['subscriber'];
  let previousFeedback: ReturnType<typeof readTransportFeedback> | undefined;
  return async (observe?: (report: RTCStatsReport, pairId: string | null, milliseconds: number | null) => void) => {
    const manager = room.engine?.pcManager;
    const transport = manager?.mode === 'subscriber-primary' ? manager.subscriber : manager?.publisher;
    if (transport !== previousTransport) {
      previousTransport = transport;
      previousFeedback = undefined;
    }
    // 房间连接在麦克风撤轨后仍可用。只采当前主传输，避免同时读取两份统计。
    const report = await transport?.getStats();
    if (!report || room.engine?.pcManager !== manager) return null;
    for (const stat of report.values()) {
      if (stat.type !== 'transport' || !stat.selectedCandidatePairId) continue;
      previousFeedback = readTransportFeedback(report, stat.id, previousFeedback);
      observe?.(report, previousFeedback.candidatePairId, previousFeedback.milliseconds);
      return previousFeedback.milliseconds;
    }
    return null;
  };
}

type ReceiverReport = { timestamp?: number; roundTripTime?: number; fractionLost?: number; packetsLost?: number };

/** RTCP 回报只描述关联的发送流。部分浏览器仅提供回报到本地流的反向关联。 */
export function findReceiverReport(report: RTCStatsReport, outbound: { id: string; remoteId?: string }): ReceiverReport | undefined {
  const linked = outbound.remoteId && report.get(outbound.remoteId);
  if (linked?.type === 'remote-inbound-rtp' && (!linked.localId || linked.localId === outbound.id)) return linked;
  let remote: ReceiverReport | undefined;
  report.forEach(candidate => {
    if (candidate.type === 'remote-inbound-rtp' && candidate.localId === outbound.id) remote = candidate;
  });
  return remote;
}

/** 从一条视频轨道的 WebRTC 统计中读取实际编解码结果，而非发布时的目标配置。 */
export function readVideoLayers(
  report: RTCStatsReport,
  direction: 'outbound-rtp' | 'inbound-rtp',
  previous: Map<string, PreviousSample>,
  trackId: string,
  encodings?: RTCRtpEncodingParameters[],
): VideoLayerStats[] {
  const layers: VideoLayerStats[] = [];
  report.forEach((stat) => {
    if (stat.type !== direction || (stat.kind ?? stat.mediaType) !== 'video' || stat.isRemote) return;
    const bytes = direction === 'outbound-rtp' ? stat.bytesSent : stat.bytesReceived;
    const frames = direction === 'outbound-rtp' ? stat.framesEncoded : stat.framesDecoded;
    const encodeTime = direction === 'outbound-rtp' && typeof stat.totalEncodeTime === 'number'
      ? stat.totalEncodeTime : null;
    const encodedQpSum = direction === 'outbound-rtp' ? nonNegativeCounter(stat.qpSum) : null;
    const targetBitrate = direction === 'outbound-rtp' ? finite(stat.targetBitrate) : null;
    const codecId = typeof stat.codecId === 'string' ? stat.codecId : undefined;
    const codecStats = codecId ? report.get(codecId) : undefined;
    const codec = codecStats?.mimeType;
    const fmtp = codecStats?.sdpFmtpLine;
    const h264ProfileLevelId = typeof codec === 'string' && codec.toLowerCase() === 'video/h264' && typeof fmtp === 'string'
      ? /(?:^|;)\s*profile-level-id\s*=\s*([0-9a-f]{6})\s*(?:;|$)/i.exec(fmtp)?.[1].toLowerCase() : undefined;
    const decodeTime = direction === 'inbound-rtp' ? finite(stat.totalDecodeTime) : null;
    const sampleKey = `${trackId}:${stat.id}`;
    const last = previous.get(sampleKey);
    const remote = direction === 'outbound-rtp' ? findReceiverReport(report, stat) : undefined;
    const feedbackTimestamp = finite(remote?.timestamp);
    const hasNewFeedback = feedbackTimestamp !== null && (last?.feedbackTimestamp === null
      || last?.feedbackTimestamp === undefined || feedbackTimestamp > last.feedbackTimestamp);
    const roundTripTime = finite(remote?.roundTripTime);
    const fractionLost = finite(remote?.fractionLost);
    const { candidatePairId, candidatePairResponses, milliseconds, iceProtocol } = readTransportFeedback(report, stat.transportId, last);
    const packetsReceived = direction === 'inbound-rtp' ? finite(stat.packetsReceived) : null;
    const packetsLost = direction === 'inbound-rtp' ? finite(stat.packetsLost) : null;
    const jitterBufferDelay = direction === 'inbound-rtp' ? finite(stat.jitterBufferDelay) : null;
    const jitterBufferTargetDelay = direction === 'inbound-rtp' ? finite(stat.jitterBufferTargetDelay) : null;
    const jitterBufferMinimumDelay = direction === 'inbound-rtp' ? finite(stat.jitterBufferMinimumDelay) : null;
    const packetsSent = direction === 'outbound-rtp' ? nonNegativeCounter(stat.packetsSent) : null;
    const totalPacketSendDelay = direction === 'outbound-rtp' ? finite(stat.totalPacketSendDelay) : null;
    const jitterBufferEmittedCount = direction === 'inbound-rtp' ? finite(stat.jitterBufferEmittedCount) : null;
    previous.set(sampleKey, {
      bytes: finite(bytes),
      frames: typeof frames === 'number' ? frames : null, timestamp: stat.timestamp, encodeTime, decodeTime,
      encodedQpSum, codecId, h264ProfileLevelId,
      packetsReceived, packetsLost, jitterBufferDelay, jitterBufferEmittedCount, feedbackTimestamp,
      jitterBufferTargetDelay, jitterBufferMinimumDelay, packetsSent, totalPacketSendDelay,
      candidatePairId, candidatePairResponses,
    });
    const elapsedSeconds = last ? (stat.timestamp - last.timestamp) / 1000 : 0;
    const receivedDelta = elapsedSeconds > 0 ? counterDelta(packetsReceived, last?.packetsReceived) : null;
    const lostDelta = elapsedSeconds > 0 ? counterDelta(packetsLost, last?.packetsLost) : null;
    const sentDelta = elapsedSeconds > 0 ? counterDelta(packetsSent, last?.packetsSent) : null;
    const bufferFramesDelta = elapsedSeconds > 0 ? counterDelta(jitterBufferEmittedCount, last?.jitterBufferEmittedCount) : null;
    const bitrateKbps = last && last.bytes !== null && typeof bytes === 'number' && elapsedSeconds > 0 && bytes >= last.bytes
      ? Math.round((bytes - last.bytes) * 8 / elapsedSeconds / 1000) : null;
    const hasComparableFrames = last && last.frames !== null && typeof frames === 'number'
      && frames >= last.frames && elapsedSeconds > 0;
    const fps = hasComparableFrames && last && last.frames !== null && typeof frames === 'number'
      ? Math.round((frames - last.frames) / elapsedSeconds) : null;
    const frameDelta = last && last.frames !== null && typeof frames === 'number'
      ? frames - last.frames : 0;
    const encodedQpDelta = hasComparableFrames && codecId && codecId === last.codecId && h264ProfileLevelId === last.h264ProfileLevelId
      ? counterDelta(encodedQpSum, last.encodedQpSum) : null;
    const encoding = direction === 'outbound-rtp' ? encodings?.find((encoding) =>
      typeof stat.rid === 'string' ? encoding.rid === stat.rid : encodings.length === 1) : undefined;
    let active: boolean | null = null;
    if (direction === 'outbound-rtp') {
      if (typeof stat.active === 'boolean') active = stat.active;
      else if (typeof encoding?.active === 'boolean') active = encoding.active;
    }
    layers.push({
      id: stat.rid ?? stat.id,
      rid: direction === 'outbound-rtp' && (stat.rid === 'q' || stat.rid === 'h' || stat.rid === 'f') ? stat.rid : undefined,
      active,
      size: stat.frameWidth && stat.frameHeight ? `${stat.frameWidth}×${stat.frameHeight}` : '未知',
      frameCount: typeof frames === 'number' ? frames : null,
      keyFrames: nonNegativeCounter(direction === 'inbound-rtp' ? stat.keyFramesDecoded : stat.keyFramesEncoded),
      nackCount: nonNegativeCounter(stat.nackCount),
      pliCount: nonNegativeCounter(stat.pliCount),
      ...(direction === 'inbound-rtp' && {
        framesReceived: nonNegativeCounter(stat.framesReceived),
        jitterBufferEmittedCount: jitterBufferEmittedCount !== null && jitterBufferEmittedCount >= 0 ? jitterBufferEmittedCount : null,
        retransmittedPacketsReceived: nonNegativeCounter(stat.retransmittedPacketsReceived),
      }),
      fps,
      intervalMs: hasComparableFrames ? Math.round(elapsedSeconds * 1000) : null,
      bitrateKbps,
      codec: typeof codec === 'string' ? codec.replace(/^video\//i, '').toUpperCase() : '未知',
      ...(h264ProfileLevelId && { h264ProfileLevelId }),
      limitation: direction === 'outbound-rtp' && stat.qualityLimitationReason !== 'none'
        ? stat.qualityLimitationReason ?? null : null,
      lostPackets: direction === 'inbound-rtp' && typeof stat.packetsLost === 'number'
        ? stat.packetsLost : null,
      encoder: direction === 'outbound-rtp' && typeof stat.encoderImplementation === 'string'
        ? stat.encoderImplementation : null,
      powerEfficientEncoder: direction === 'outbound-rtp' && typeof stat.powerEfficientEncoder === 'boolean'
        ? stat.powerEfficientEncoder : null,
      averageEncodeMs: hasComparableFrames && encodeTime !== null && last?.encodeTime !== null && last?.encodeTime !== undefined
        && frameDelta > 0 && encodeTime >= last.encodeTime
        ? Math.round((encodeTime - last.encodeTime) / frameDelta * 1000 * 10) / 10 : null,
      decoder: direction === 'inbound-rtp' && typeof stat.decoderImplementation === 'string' ? stat.decoderImplementation : null,
      powerEfficientDecoder: direction === 'inbound-rtp' && typeof stat.powerEfficientDecoder === 'boolean' ? stat.powerEfficientDecoder : null,
      averageDecodeMs: decodeTime !== null && last?.decodeTime !== null && last?.decodeTime !== undefined
        && hasComparableFrames && frameDelta > 0 && decodeTime >= last.decodeTime
        ? Math.round((decodeTime - last.decodeTime) / frameDelta * 1000 * 10) / 10 : null,
      freezeCount: direction === 'inbound-rtp' && finite(stat.freezeCount) !== null && stat.freezeCount >= 0 ? stat.freezeCount : null,
      totalFreezeDurationMs: direction === 'inbound-rtp' && finite(stat.totalFreezesDuration) !== null && stat.totalFreezesDuration >= 0
        ? Math.round(stat.totalFreezesDuration * 1000) : null,
      droppedFrames: direction === 'inbound-rtp' && typeof stat.framesDropped === 'number'
        ? stat.framesDropped : null,
      // RTT/报告丢包仅代表本机到 SFU；旧 RTCP 报告不重复冒充本区间的新反馈。
      roundTripMs: hasNewFeedback && roundTripTime !== null && roundTripTime >= 0
        ? Math.round(roundTripTime * 1000) : null,
      transportRoundTripMs: milliseconds !== null ? Math.round(milliseconds) : null,
      iceProtocol,
      receiverReportedLossPercent: hasNewFeedback && fractionLost !== null
        && fractionLost >= 0 && fractionLost <= 1 ? Math.round(fractionLost * 10_000) / 100 : null,
      ...(direction === 'outbound-rtp' && {
        receiverReportedLostPackets: hasNewFeedback ? finite(remote?.packetsLost) : null,
        ...(encodedQpDelta !== null && frameDelta > 0 && Number.isFinite(frameDelta)
          && { averageEncodeQp: Math.round(encodedQpDelta / frameDelta * 10) / 10 }),
        ...(targetBitrate !== null && targetBitrate >= 0 && { targetEncodeKbps: Math.round(targetBitrate / 1000) }),
      }),
      feedbackAgeMs: feedbackTimestamp !== null && stat.timestamp >= feedbackTimestamp
        ? Math.round(stat.timestamp - feedbackTimestamp) : null,
      receiveLossPercent: receivedDelta !== null && lostDelta !== null && receivedDelta + lostDelta > 0
        ? Math.round(lostDelta / (receivedDelta + lostDelta) * 10_000) / 100 : null,
      jitterBufferMs: meanDelayMs(jitterBufferDelay, last?.jitterBufferDelay, bufferFramesDelta),
      ...(direction === 'inbound-rtp' ? {
        jitterBufferTargetMs: meanDelayMs(jitterBufferTargetDelay, last?.jitterBufferTargetDelay, bufferFramesDelta),
        jitterBufferMinimumMs: meanDelayMs(jitterBufferMinimumDelay, last?.jitterBufferMinimumDelay, bufferFramesDelta),
      } : { packetSendDelayMs: meanDelayMs(totalPacketSendDelay, last?.totalPacketSendDelay, sentDelta) }),
    });
  });
  return layers.sort((left, right) => left.size.localeCompare(right.size));
}

function meanDelayMs(seconds: number | null, previous: number | null | undefined, count: number | null) {
  const elapsed = counterDelta(seconds, previous);
  return elapsed !== null && count !== null && count > 0 ? Math.round(elapsed * 10_000 / count) / 10 : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeCounter(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function counterDelta(current: number | null, previous: number | null | undefined): number | null {
  return current !== null && previous !== null && previous !== undefined && current >= 0 && previous >= 0 && current >= previous
    ? current - previous : null;
}
