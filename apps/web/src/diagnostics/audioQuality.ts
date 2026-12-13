import { findReceiverReport } from '../rtc/mediaStats';

type AudioCounters = { id: string; timestamp: number; packetsSent?: number; packetsReceived?: number; packetsLost?: number;
  packetsDiscarded?: number;
  totalSamplesReceived?: number; concealedSamples?: number; silentConcealedSamples?: number;
  concealmentEvents?: number; jitterBufferDelay?: number; jitterBufferEmittedCount?: number;
  jitterBufferTargetDelay?: number; jitterBufferMinimumDelay?: number; totalPacketSendDelay?: number };

export function readAudioQuality(current: AudioCounters, previous: AudioCounters | undefined) {
  const elapsed = previous && current.id === previous.id ? current.timestamp - previous.timestamp : 0;
  const delta = (key: keyof Omit<AudioCounters, 'id' | 'timestamp'>) => {
    const now = current[key]; const before = previous?.[key];
    return elapsed > 0 && typeof now === 'number' && Number.isFinite(now)
      && typeof before === 'number' && Number.isFinite(before) && now >= before ? now - before : null;
  };
  const received = delta('packetsReceived'); const lost = delta('packetsLost');
  const samples = delta('totalSamplesReceived'); const concealed = delta('concealedSamples');
  const emitted = delta('jitterBufferEmittedCount');
  const meanDelay = (key: 'jitterBufferDelay' | 'jitterBufferMinimumDelay' | 'jitterBufferTargetDelay') => {
    const delay = delta(key);
    return delay !== null && emitted !== null && emitted > 0 ? delay * 1000 / emitted : null;
  };
  return {
    intervalMs: elapsed > 0 ? elapsed : null,
    receivedPackets: received, lostPackets: lost,
    discardedPackets: delta('packetsDiscarded'),
    lossPercent: received !== null && lost !== null && received + lost > 0 ? lost * 100 / (received + lost) : null,
    concealedSamples: concealed, silentConcealedSamples: delta('silentConcealedSamples'),
    concealmentEvents: delta('concealmentEvents'),
    concealmentPercent: samples !== null && samples > 0 && concealed !== null && concealed <= samples
      ? concealed * 100 / samples : null,
    jitterBufferMs: meanDelay('jitterBufferDelay'),
    jitterBufferMinimumMs: meanDelay('jitterBufferMinimumDelay'),
    jitterBufferTargetMs: meanDelay('jitterBufferTargetDelay'),
  };
}

export function readMicrophoneUplink(report: RTCStatsReport, stat: RTCOutboundRtpStreamStats,
  previous: AudioCounters | undefined) {
  const before = previous?.packetsSent;
  const sent = stat.packetsSent;
  const comparable = previous?.id === stat.id && before !== undefined && Number.isSafeInteger(before) && before >= 0
    && sent !== undefined && Number.isSafeInteger(sent) && sent >= before
    && stat.timestamp > previous.timestamp;
  const feedback = findReceiverReport(report, stat);
  const age = feedback?.timestamp === undefined ? null : stat.timestamp - feedback.timestamp;
  const fraction = feedback?.fractionLost;
  const lostPackets = feedback?.packetsLost;
  const feedbackAgeMs = age !== null && Number.isFinite(age) && age >= 0 ? Math.round(age) : null;
  const delay = stat.totalPacketSendDelay, lastDelay = previous?.totalPacketSendDelay;
  const packetSendDelayMs = comparable && sent > before && delay !== undefined && Number.isFinite(delay)
    && lastDelay !== undefined && lastDelay >= 0 && delay >= lastDelay
    ? Math.round((delay - lastDelay) * 10_000 / (sent - before)) / 10 : null;
  return { intervalMs: comparable ? Math.round(stat.timestamp - previous.timestamp) : null,
    packetSendDelayMs,
    sentPackets: comparable ? sent - before : null,
    receiverReportedLossPercent: feedbackAgeMs !== null && typeof fraction === 'number' && fraction >= 0 && fraction <= 1
      ? Math.round(fraction * 10_000) / 100 : null,
    receiverReportedLostPackets: feedbackAgeMs !== null && typeof lostPackets === 'number' && Number.isSafeInteger(lostPackets)
      ? lostPackets : null,
    feedbackAgeMs };
}

// 仅保留已知计数；轨道替换、统计重建和计数回退均重新建立区间。
export function audioCounters(stat: RTCStats): AudioCounters {
  const source = stat as RTCStats & Record<string, unknown>;
  const counters: AudioCounters = { id: stat.id, timestamp: stat.timestamp };
  for (const key of ['packetsSent', 'packetsReceived', 'packetsLost', 'packetsDiscarded', 'totalSamplesReceived', 'concealedSamples',
    'silentConcealedSamples', 'concealmentEvents', 'jitterBufferDelay', 'jitterBufferEmittedCount',
    'jitterBufferTargetDelay', 'jitterBufferMinimumDelay', 'totalPacketSendDelay'] as const) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) counters[key] = value;
  }
  return counters;
}
