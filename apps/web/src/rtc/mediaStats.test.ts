import type { Room } from 'livekit-client';
import { describe, expect, it, vi } from 'vitest';
import { createRoomLatencySampler, formatTrackTarget, readTrackTarget, readVideoLayers, readVideoSourceSample } from './mediaStats';

function report(stats: Record<string, unknown>[]): RTCStatsReport {
  return new Map(stats.map((stat) => [stat.id as string, stat])) as RTCStatsReport;
}

it('发送排队按包、缓冲目标与下限按出队帧差分，缺值、重置与空窗不报零', () => {
  const previous = new Map();
  const send = (timestamp: number, packetsSent: number, totalPacketSendDelay?: number) => readVideoLayers(report([
    { id: 'out', type: 'outbound-rtp', kind: 'video', timestamp, packetsSent, totalPacketSendDelay },
  ]), 'outbound-rtp', previous, 'track')[0];
  expect(send(0, 1, 1).packetSendDelayMs).toBeNull();
  expect(send(2000, 101, 1.35).packetSendDelayMs).toBe(3.5);
  expect(send(3000, 101, 1.35).packetSendDelayMs).toBeNull();
  expect(send(4000, 120, 0.3).packetSendDelayMs).toBeNull();
  expect(send(5000, 130).packetSendDelayMs).toBeNull();
  const receive = (timestamp: number, jitterBufferEmittedCount: number, jitterBufferTargetDelay: number,
    jitterBufferMinimumDelay?: number) => readVideoLayers(report([{ id: 'in', type: 'inbound-rtp', kind: 'video',
    timestamp, jitterBufferEmittedCount, jitterBufferTargetDelay, jitterBufferMinimumDelay }]), 'inbound-rtp', previous, 'track')[0];
  expect(receive(0, 10, 1, 0.6).jitterBufferMinimumMs).toBeNull();
  expect(receive(2000, 110, 7, 4.6)).toMatchObject({ jitterBufferTargetMs: 60, jitterBufferMinimumMs: 40 });
  expect(receive(3000, 120, 7.5)).toMatchObject({ jitterBufferTargetMs: 50, jitterBufferMinimumMs: null });
  expect(receive(4000, 0, 8, 5).jitterBufferTargetMs).toBeNull();
});

it('房间延迟只查询主 ICE 连接，没有麦克风或其他 RTP 轨道时仍可更新', async () => {
  const stats = (responsesReceived: number, currentRoundTripTime: number) => report([
    { id: 'other', type: 'candidate-pair', state: 'succeeded', responsesReceived: 9, currentRoundTripTime: 0.001 },
    { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' },
    { id: 'pair', type: 'candidate-pair', state: 'succeeded', responsesReceived, currentRoundTripTime },
  ]);
  const subscriber = { getStats: vi.fn().mockResolvedValueOnce(stats(2, 0.035))
    .mockResolvedValueOnce(stats(2, 0.035)).mockResolvedValue(stats(3, 0.042)) };
  const publisher = { getStats: vi.fn().mockResolvedValue(stats(1, 0.023)) };
  const room = { engine: { pcManager: { mode: 'subscriber-primary', publisher, subscriber } } };
  const sample = createRoomLatencySampler(room as unknown as Room);

  expect(await sample()).toBe(35);
  expect(await sample()).toBeNull();
  expect(await sample()).toBe(42);
  expect(publisher.getStats).not.toHaveBeenCalled();
  room.engine.pcManager.mode = 'publisher-only';
  expect(await sample()).toBe(23);
  expect(subscriber.getStats).toHaveBeenCalledTimes(3);
});

describe('屏幕共享媒体统计', () => {
  it('从收发层实际使用的 H.264 参数读取格式编号，格式改变时不合并编码 QP', () => {
    const previous = new Map();
    const sample = (timestamp: number, frames: number, profile: string, mimeType = 'video/H264') => report([
      { id: 'codec', type: 'codec', mimeType, sdpFmtpLine: `packetization-mode=1; profile-level-id=${profile};level-asymmetry-allowed=1` },
      { id: 'send', type: 'outbound-rtp', kind: 'video', codecId: 'codec', timestamp, framesEncoded: frames, qpSum: frames * 35 },
      { id: 'receive', type: 'inbound-rtp', kind: 'video', codecId: 'codec', timestamp, framesDecoded: frames },
    ]);
    const sent = (stats: RTCStatsReport) => readVideoLayers(stats, 'outbound-rtp', previous, 'share')[0];
    expect(sent(sample(1000, 10, '42E01F'))).toMatchObject({ codec: 'H264', h264ProfileLevelId: '42e01f' });
    expect(sent(sample(3000, 110, '42e01f')).averageEncodeQp).toBe(35);
    const changed = sample(5000, 210, '42001f');
    expect(sent(changed)).not.toHaveProperty('averageEncodeQp');
    expect(readVideoLayers(changed, 'inbound-rtp', previous, 'share')[0].h264ProfileLevelId).toBe('42001f');
    expect(sent(sample(7000, 310, '42001f0'))).not.toHaveProperty('h264ProfileLevelId');
    expect(sent(sample(9000, 410, '42001f', 'video/VP8'))).not.toHaveProperty('h264ProfileLevelId');
  });

  it('只比较同一发送层和编码的压缩强度，并分别记录目标码率', () => {
    const previous = new Map();
    const sample = (timestamp: number, framesEncoded: number, qpSum?: number, codecId = 'h264') => report([
      { id: 'video', type: 'outbound-rtp', kind: 'video', codecId, timestamp, framesEncoded, qpSum, targetBitrate: 1_550_400 },
      { id: 'received', type: 'inbound-rtp', kind: 'video', codecId, timestamp, framesDecoded: framesEncoded, qpSum, targetBitrate: 1_550_400 },
    ]);
    const read = (stats: RTCStatsReport) => readVideoLayers(stats, 'outbound-rtp', previous, 'screen')[0];
    expect(read(sample(1000, 10, 300))).toMatchObject({ targetEncodeKbps: 1550 });
    expect(read(sample(3000, 110, 3800)).averageEncodeQp).toBe(35);
    expect(read(sample(5000, 110, 3800))).not.toHaveProperty('averageEncodeQp');
    expect(read(sample(7000, 120, 100))).not.toHaveProperty('averageEncodeQp');
    expect(read(sample(9000, 130, 400, 'vp9'))).not.toHaveProperty('averageEncodeQp');
    expect(read(sample(11000, 140, undefined, 'vp9'))).not.toHaveProperty('averageEncodeQp');
    const [received] = readVideoLayers(sample(3000, 110, 3800), 'inbound-rtp', previous, 'screen');
    expect(received).not.toHaveProperty('targetEncodeKbps');
    expect(received).not.toHaveProperty('averageEncodeQp');
  });
  it('只识别实际发送报告的允许 RID，接收层与内部统计 ID 不作为 RID', () => {
    for (const direction of ['inbound-rtp', 'outbound-rtp'] as const) {
      for (const rid of ['q', 'h', 'f', 'private', undefined]) {
        const sample = report([{ id: 'q', type: direction, kind: 'video', rid, timestamp: 1000 }]);
        const layer = readVideoLayers(sample, direction, new Map(), 'track')[0];
        expect(layer.rid).toBe(direction === 'outbound-rtp' && rid !== 'private' ? rid : undefined);
      }
    }
  });
  it('接收端记录实际解码实现与区间耗时，缺失、停帧、重置和新轨道不伪造统计', () => {
    const previous = new Map();
    const sample = (timestamp: number, framesDecoded: number, totalDecodeTime: number) => report([
      { id: 'in', type: 'inbound-rtp', kind: 'video', timestamp, framesDecoded, totalDecodeTime,
        decoderImplementation: 'D3D11VideoDecoder', powerEfficientDecoder: false, freezeCount: 2, totalFreezesDuration: 0.5 },
    ]);
    expect(readVideoLayers(sample(1000, 30, 0.3), 'inbound-rtp', previous, 'track')[0]).toMatchObject({
      averageDecodeMs: null, decoder: 'D3D11VideoDecoder', powerEfficientDecoder: false, freezeCount: 2, totalFreezeDurationMs: 500 });
    expect(readVideoLayers(sample(3000, 90, 0.6), 'inbound-rtp', previous, 'track')[0].averageDecodeMs).toBe(5);
    expect(readVideoLayers(sample(5000, 90, 0.6), 'inbound-rtp', previous, 'track')[0].averageDecodeMs).toBeNull();
    expect(readVideoLayers(sample(7000, 1, 0), 'inbound-rtp', previous, 'track')[0].averageDecodeMs).toBeNull();
    expect(readVideoLayers(sample(9000, 90, 0.6), 'inbound-rtp', previous, 'new-track')[0].averageDecodeMs).toBeNull();
    expect(readVideoLayers(report([{ id: 'in', type: 'inbound-rtp', kind: 'video', timestamp: 1000,
      totalDecodeTime: Infinity, freezeCount: -1, totalFreezesDuration: NaN }]), 'inbound-rtp', previous, 'missing')[0])
      .toMatchObject({ decoder: null, powerEfficientDecoder: null, averageDecodeMs: null, freezeCount: null, totalFreezeDurationMs: null });
  });
  it('分开记录当前传输连接 RTT 与异常 RTCP 值，旧 ICE 响应不重复统计，切换候选不串源', () => {
    const previous = new Map();
    const sample = (pairId: string, responses: number, rtt = 0.006) => report([
      { id: 'out', type: 'outbound-rtp', kind: 'video', timestamp: 2000, transportId: 'transport' },
      { id: 'transport', type: 'transport', selectedCandidatePairId: pairId },
      { id: pairId, type: 'candidate-pair', state: 'succeeded', responsesReceived: responses, currentRoundTripTime: rtt },
      { id: 'unused', type: 'candidate-pair', state: 'succeeded', responsesReceived: 99, currentRoundTripTime: 9 },
      { id: 'rr', type: 'remote-inbound-rtp', localId: 'out', timestamp: 1900, roundTripTime: 24422.3 },
    ]);
    expect(readVideoLayers(sample('selected', 1), 'outbound-rtp', previous, 'track')[0])
      .toMatchObject({ roundTripMs: 24422300, transportRoundTripMs: 6 });
    expect(readVideoLayers(sample('selected', 1), 'outbound-rtp', previous, 'track')[0].transportRoundTripMs).toBeNull();
    expect(readVideoLayers(sample('selected', 2, 0.009), 'outbound-rtp', previous, 'track')[0].transportRoundTripMs).toBe(9);
    expect(readVideoLayers(sample('next', 1, 0), 'outbound-rtp', previous, 'track')[0].transportRoundTripMs).toBe(0);
    expect(readVideoLayers(sample('next', 0), 'outbound-rtp', previous, 'track')[0].transportRoundTripMs).toBeNull();
    const missing = report([...sample('next', 2).values()].filter(stat => stat.id !== 'transport'));
    expect(readVideoLayers(missing, 'outbound-rtp', previous, 'track')[0].transportRoundTripMs).toBeNull();
  });

  it('接收侧同样按选中连接读取 RTT，缺失／未成功或非法 ICE 数据不伪造网络数值', () => {
    for (const [state, responsesReceived, currentRoundTripTime, expected] of [
      ['succeeded', 1, 0.012, 12], ['in-progress', 1, 0.012, null], ['succeeded', 0, 0.012, null],
      ['succeeded', undefined, 0.012, null], ['succeeded', 1, -1, null], ['succeeded', 1, Infinity, null],
    ]) {
      const stats = report([{ id: 'in', type: 'inbound-rtp', kind: 'video', timestamp: 2000, transportId: 'transport' },
        { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' },
        { id: 'pair', type: 'candidate-pair', state, responsesReceived, currentRoundTripTime }]);
      expect(readVideoLayers(stats, 'inbound-rtp', new Map(), 'track')[0].transportRoundTripMs).toBe(expected);
    }
  });

  it('只记录已选远端 ICE 候选的协议，无须等待新的 RTT 回报', () => {
    const previous = new Map();
    const read = (remoteCandidateId: string, state = 'succeeded') => readVideoLayers(report([
      { id: 'in', type: 'inbound-rtp', kind: 'video', timestamp: 2000, transportId: 'transport' },
      { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' },
      { id: 'pair', type: 'candidate-pair', state, remoteCandidateId },
      { id: 'udp', type: 'remote-candidate', protocol: 'udp' },
      { id: 'tcp', type: 'remote-candidate', protocol: 'tcp' },
      { id: 'unknown', type: 'remote-candidate', protocol: 'unknown' },
    ]), 'inbound-rtp', previous, 'track')[0];
    expect(read('udp')).toMatchObject({ iceProtocol: 'udp', transportRoundTripMs: null });
    expect(read('tcp').iceProtocol).toBe('tcp');
    expect(read('tcp', 'in-progress').iceProtocol).toBeUndefined();
    expect(read('missing').iceProtocol).toBeUndefined();
    expect(read('unknown').iceProtocol).toBeUndefined();
  });

  it('按编码层关联SFU接收报告，旧报告不重复计为新反馈，并保留报告年龄', () => {
    const previous = new Map();
    const sample = (timestamp: number, feedbackTimestamp: number) => report([
      { id: 'out', rid: 'h', type: 'outbound-rtp', kind: 'video', timestamp, remoteId: 'rr',
        powerEfficientEncoder: true, encoderImplementation: 'ExternalEncoder' },
      { id: 'rr', type: 'remote-inbound-rtp', kind: 'video', timestamp: feedbackTimestamp,
        localId: 'out', roundTripTime: 0.045, fractionLost: 0.025 },
      { id: 'other', type: 'remote-inbound-rtp', kind: 'video', timestamp, localId: 'different',
        roundTripTime: 9, fractionLost: 0.9 },
    ]);
    expect(readVideoLayers(sample(1000, 900), 'outbound-rtp', previous, 'track')[0]).toMatchObject({
      roundTripMs: 45, receiverReportedLossPercent: 2.5, feedbackAgeMs: 100, powerEfficientEncoder: true,
    });
    expect(readVideoLayers(sample(3000, 900), 'outbound-rtp', previous, 'track')[0]).toMatchObject({
      roundTripMs: null, receiverReportedLossPercent: null, feedbackAgeMs: 2100,
    });
    expect(readVideoLayers(sample(5000, 4900), 'outbound-rtp', previous, 'track')[0].roundTripMs).toBe(45);
    expect(readVideoLayers(sample(5000, 4900), 'outbound-rtp', previous, 'new-track')[0].roundTripMs).toBe(45);
    const missing = report([{ id: 'out', type: 'outbound-rtp', kind: 'video', timestamp: 7000 },
      { id: 'unrelated', type: 'remote-inbound-rtp', kind: 'video', timestamp: 6900, roundTripTime: 1, fractionLost: 0 }]);
    expect(readVideoLayers(missing, 'outbound-rtp', previous, 'track')[0]).toMatchObject({
      roundTripMs: null, receiverReportedLossPercent: null, feedbackAgeMs: null, powerEfficientEncoder: null,
    });
  });

  it('网络字段缺失或非法时不伪造零，不把false节能标志当成缺失', () => {
    const sample = report([
      { id: 'out', type: 'outbound-rtp', kind: 'video', timestamp: 1000, powerEfficientEncoder: false },
      { id: 'rr', type: 'remote-inbound-rtp', localId: 'out', timestamp: 900,
        roundTripTime: Infinity, fractionLost: 2 },
    ]);
    expect(readVideoLayers(sample, 'outbound-rtp', new Map(), 'track')[0]).toMatchObject({
      powerEfficientEncoder: false, roundTripMs: null, receiverReportedLossPercent: null,
    });
    const zero = report([
      { id: 'out', type: 'outbound-rtp', kind: 'video', timestamp: 1000 },
      { id: 'rr', type: 'remote-inbound-rtp', localId: 'out', timestamp: 1000, roundTripTime: 0, fractionLost: 0 },
    ]);
    expect(readVideoLayers(zero, 'outbound-rtp', new Map(), 'track')[0]).toMatchObject({
      roundTripMs: 0, receiverReportedLossPercent: 0, feedbackAgeMs: 0,
    });
  });

  it('仅在新发送端接收报告中保留允许回落的累计丢包数', () => {
    const previous = new Map();
    const sample = (timestamp: number, feedbackTimestamp: number, packetsLost: number) => report([
      { id: 'out', type: 'outbound-rtp', kind: 'video', timestamp },
      { id: 'in', type: 'inbound-rtp', kind: 'video', timestamp },
      { id: 'rr', type: 'remote-inbound-rtp', localId: 'out', timestamp: feedbackTimestamp, fractionLost: 0, packetsLost },
    ]);
    expect(readVideoLayers(sample(1000, 900, 8), 'outbound-rtp', previous, 'track')[0]).toMatchObject({
      receiverReportedLossPercent: 0, receiverReportedLostPackets: 8,
    });
    expect(readVideoLayers(sample(2000, 900, 8), 'outbound-rtp', previous, 'track')[0].receiverReportedLostPackets).toBeNull();
    expect(readVideoLayers(sample(3000, 2900, -1), 'outbound-rtp', previous, 'track')[0].receiverReportedLostPackets).toBe(-1);
    expect(readVideoLayers(sample(4000, 3900, NaN), 'outbound-rtp', previous, 'track')[0].receiverReportedLostPackets).toBeNull();
    expect(readVideoLayers(sample(4000, 3900, 8), 'inbound-rtp', previous, 'track')[0]).not.toHaveProperty('receiverReportedLostPackets');
  });

  it('接收丢包与缓冲等待按实际区间计算，首次、无包及计数回退不制造有效数据', () => {
    const previous = new Map();
    const sample = (timestamp: number, packetsReceived: number, packetsLost: number, jitterBufferDelay: number,
      jitterBufferEmittedCount: number) => report([{ id: 'in', type: 'inbound-rtp', kind: 'video', timestamp,
      packetsReceived, packetsLost, jitterBufferDelay, jitterBufferEmittedCount }]);
    expect(readVideoLayers(sample(1000, 100, 2, 1, 50), 'inbound-rtp', previous, 'track')[0])
      .toMatchObject({ receiveLossPercent: null, jitterBufferMs: null });
    expect(readVideoLayers(sample(3500, 198, 4, 2, 100), 'inbound-rtp', previous, 'track')[0])
      .toMatchObject({ receiveLossPercent: 2, jitterBufferMs: 20 });
    expect(readVideoLayers(sample(5500, 198, 4, 2, 100), 'inbound-rtp', previous, 'track')[0])
      .toMatchObject({ receiveLossPercent: null, jitterBufferMs: null });
    // 迟到包可能让累计丢包下降；不能截成零丢包，也不能跨重置计算等待。
    expect(readVideoLayers(sample(7500, 200, 3, 0.1, 5), 'inbound-rtp', previous, 'track')[0])
      .toMatchObject({ receiveLossPercent: null, jitterBufferMs: null });
    expect(readVideoLayers(sample(7500, 200, 3, 0.1, 5), 'inbound-rtp', previous, 'other-track')[0])
      .toMatchObject({ receiveLossPercent: null, jitterBufferMs: null });
    expect(readVideoLayers(sample(7500, 300, 4, 1, 10), 'inbound-rtp', previous, 'track')[0])
      .toMatchObject({ receiveLossPercent: null, jitterBufferMs: null });
  });

  it('接收端分别记录完整帧、缓冲释放帧和解码帧，保留零与缺失的区别', () => {
    const inbound = (extra: Record<string, unknown>) => readVideoLayers(report([
      { id: 'in', type: 'inbound-rtp', kind: 'video', timestamp: 1000, framesDecoded: 4, ...extra },
    ]), 'inbound-rtp', new Map(), 'track')[0];
    expect(inbound({ framesReceived: 25, jitterBufferEmittedCount: 8 })).toMatchObject({
      framesReceived: 25, jitterBufferEmittedCount: 8, frameCount: 4 });
    expect(inbound({ framesReceived: 0 })).toMatchObject({ framesReceived: 0, jitterBufferEmittedCount: null });
  });

  it('按传输方向读取实际关键帧与恢复计数，区分零与浏览器未提供', () => {
    const feedback = { nackCount: 23, pliCount: 0, retransmittedPacketsReceived: 19 };
    const layers = report([
      { id: 'remote', type: 'inbound-rtp', kind: 'video', keyFramesDecoded: 2, keyFramesEncoded: 99, ...feedback },
      { id: 'local', type: 'outbound-rtp', kind: 'video', keyFramesEncoded: 3, keyFramesDecoded: 99, ...feedback },
      { id: 'invalid', type: 'inbound-rtp', kind: 'video', keyFramesDecoded: -1, nackCount: 1.5, pliCount: '0' },
    ]);
    const incoming = readVideoLayers(layers, 'inbound-rtp', new Map(), 'remote');
    expect(incoming.find(layer => layer.id === 'remote')).toMatchObject({ keyFrames: 2, ...feedback });
    expect(incoming.find(layer => layer.id === 'invalid')).toMatchObject({ keyFrames: null, nackCount: null,
      pliCount: null, retransmittedPacketsReceived: null });
    const [outgoing] = readVideoLayers(layers, 'outbound-rtp', new Map(), 'local');
    expect(outgoing).toMatchObject({ keyFrames: 3, nackCount: 23, pliCount: 0 });
    expect(outgoing).not.toHaveProperty('retransmittedPacketsReceived');
  });

  it('按RID匹配真实编码层开关，不把缺失状态或接收轨道伪造成启用', () => {
    const stats = report([
      { id: 'high', rid: 'h', type: 'outbound-rtp', kind: 'video', frameWidth: 1920, frameHeight: 1080 },
      { id: 'low', rid: 'q', type: 'outbound-rtp', kind: 'video', frameWidth: 640, frameHeight: 360 },
      { id: 'unknown', rid: 'other', type: 'outbound-rtp', kind: 'video' },
    ]);
    const layers = readVideoLayers(stats, 'outbound-rtp', new Map(), 'track', [
      { rid: 'q', active: true }, { rid: 'h', active: false },
    ]);
    expect(layers.find((layer) => layer.id === 'h')?.active).toBe(false);
    expect(layers.find((layer) => layer.id === 'q')?.active).toBe(true);
    expect(layers.find((layer) => layer.id === 'other')?.active).toBeNull();
    expect(readVideoLayers(report([{ id: 'in', type: 'inbound-rtp', kind: 'video', active: true }]),
      'inbound-rtp', new Map(), 'remote')[0].active).toBeNull();
    expect(readVideoLayers(report([{ id: 'single', type: 'outbound-rtp', kind: 'video' }]),
      'outbound-rtp', new Map(), 'single', [{ active: false }])[0].active).toBe(false);
    expect(readVideoLayers(stats, 'outbound-rtp', new Map(), 'unknown').every((layer) => layer.active === null)).toBe(true);
    expect(readVideoLayers(report([{ id: 'single', type: 'outbound-rtp', kind: 'video', active: false }]),
      'outbound-rtp', new Map(), 'single', [{ active: true }])[0].active).toBe(false);
  });

  it('根据连续两次发送统计计算真实码率，并忽略音频', () => {
    const previous = new Map();
    const first = report([
      { id: 'video', type: 'outbound-rtp', kind: 'video', bytesSent: 100_000, timestamp: 1_000,
        frameWidth: 1920, frameHeight: 1080, framesPerSecond: 29.7, codecId: 'codec', qualityLimitationReason: 'cpu' },
      { id: 'audio', type: 'outbound-rtp', kind: 'audio', bytesSent: 500_000, timestamp: 1_000 },
      { id: 'codec', type: 'codec', mimeType: 'video/H264' },
    ]);
    expect(readVideoLayers(first, 'outbound-rtp', previous, 'track')[0]).toMatchObject({
      size: '1920×1080', fps: null, intervalMs: null, bitrateKbps: null, codec: 'H264', limitation: 'cpu',
    });
    const second = report([
      { id: 'video', type: 'outbound-rtp', kind: 'video', bytesSent: 200_000, timestamp: 3_000,
        frameWidth: 1920, frameHeight: 1080, framesPerSecond: 30, codecId: 'codec' },
      { id: 'codec', type: 'codec', mimeType: 'video/H264' },
    ]);
    expect(readVideoLayers(second, 'outbound-rtp', previous, 'track')[0].bitrateKbps).toBe(400);
  });

  it('接收端展示实际解码尺寸及累计丢包，并隔离不同轨道', () => {
    const previous = new Map();
    readVideoLayers(report([{ id: 'video', type: 'inbound-rtp', kind: 'video', bytesReceived: 5_000, timestamp: 1_000 }]),
      'inbound-rtp', previous, 'old-track');
    const layers = readVideoLayers(report([{
      id: 'video', type: 'inbound-rtp', kind: 'video', bytesReceived: 10_000, timestamp: 3_000,
      frameWidth: 1280, frameHeight: 720, packetsLost: 3,
    }]), 'inbound-rtp', previous, 'new-track');
    expect(layers).toMatchObject([{ size: '1280×720', bitrateKbps: null, lostPackets: 3 }]);
  });

  it('区分采集源实际帧率与编码帧率，并计算每帧编码耗时', () => {
    const previous = new Map();
    const previousSource = new Map();
    const first = report([
      { id: 'source', type: 'media-source', kind: 'video', trackIdentifier: 'screen',
        frames: 100, timestamp: 1_000 },
      { id: 'outbound', type: 'outbound-rtp', kind: 'video', bytesSent: 10_000,
        framesEncoded: 80, totalEncodeTime: 1, timestamp: 1_000 },
    ]);
    expect(readVideoSourceSample(first, 'screen', previousSource).fps).toBeNull();
    readVideoLayers(first, 'outbound-rtp', previous, 'screen');
    const second = report([
      { id: 'source', type: 'media-source', kind: 'video', trackIdentifier: 'screen',
        frames: 220, timestamp: 3_000 },
      { id: 'outbound', type: 'outbound-rtp', kind: 'video', bytesSent: 20_000,
        framesEncoded: 178, totalEncodeTime: 2.96, timestamp: 3_000,
        encoderImplementation: 'Hardware H264' },
    ]);
    expect(readVideoSourceSample(second, 'screen', previousSource).fps).toBe(60);
    expect(readVideoLayers(second, 'outbound-rtp', previous, 'screen')).toMatchObject([
      { fps: 49, encoder: 'Hardware H264', averageEncodeMs: 20 },
    ]);
  });

  it('实际采集帧率独立于轨道目标帧率，两者必须分开展示', () => {
    const previousSource = new Map();
    readVideoSourceSample(report([{ id: 'source', type: 'media-source', kind: 'video',
      trackIdentifier: 'screen', frames: 40, timestamp: 1_000 }]), 'screen', previousSource);
    // 2 秒只前进 36 帧：目标写着 60fps，实际采集仍是 18fps。
    expect(readVideoSourceSample(report([{ id: 'source', type: 'media-source', kind: 'video',
      trackIdentifier: 'screen', frames: 76, timestamp: 3_000 }]), 'screen', previousSource).fps).toBe(18);
    expect(readTrackTarget({ width: 1920, height: 1080, frameRate: 60 }))
      .toEqual({ displaySurface: null, resolution: '1920×1080', frameRate: 60 });
  });

  it('读取共享源类型，缺失的显示面与尺寸按未知处理', () => {
    expect(readTrackTarget({ displaySurface: 'window', width: 1280, height: 720, frameRate: 29.97 }))
      .toEqual({ displaySurface: 'window', resolution: '1280×720', frameRate: 30 });
    expect(readTrackTarget({})).toEqual({ displaySurface: null, resolution: null, frameRate: null });
    expect(formatTrackTarget(readTrackTarget({}))).toBe('未知');
    expect(formatTrackTarget(readTrackTarget({ width: 1920, height: 1080 }))).toBe('1920×1080');
  });

  it('首次采样不产生假帧率或假码率，发送与接收分别累计', () => {
    const previous = new Map();
    expect(readVideoLayers(report([{ id: 'video', type: 'outbound-rtp', kind: 'video',
      bytesSent: 900, framesEncoded: 12, timestamp: 1_000 }]), 'outbound-rtp', previous, 'out-track')[0])
      .toMatchObject({ fps: null, bitrateKbps: null });
    expect(readVideoLayers(report([{ id: 'video', type: 'inbound-rtp', kind: 'video',
      bytesReceived: 900, framesDecoded: 12, timestamp: 1_000 }]), 'inbound-rtp', previous, 'in-track')[0])
      .toMatchObject({ fps: null, bitrateKbps: null });
  });

  it('使用真实计数差和单调统计时间计算区间帧率，不依赖固定两秒或瞬时FPS', () => {
    const previousSource = new Map();
    const first = report([{ id: 'source', type: 'media-source', kind: 'video', trackIdentifier: 'screen',
      frames: 100, framesPerSecond: 60, timestamp: 1_000 }]);
    expect(readVideoSourceSample(first, 'screen', previousSource).fps).toBeNull();
    const second = report([{ id: 'source', type: 'media-source', kind: 'video', trackIdentifier: 'screen',
      frames: 340, framesPerSecond: 30, timestamp: 3_400 }]);
    expect(readVideoSourceSample(second, 'screen', previousSource).fps).toBe(100);

    const layerPrevious = new Map();
    readVideoLayers(report([{ id: 'video', type: 'outbound-rtp', kind: 'video', framesEncoded: 100,
      framesPerSecond: 60, bytesSent: 100, timestamp: 1_000 }]), 'outbound-rtp', layerPrevious, 'track');
    expect(readVideoLayers(report([{ id: 'video', type: 'outbound-rtp', kind: 'video', framesEncoded: 340,
      framesPerSecond: 30, bytesSent: 1000, timestamp: 3_400 }]), 'outbound-rtp', layerPrevious, 'track')[0])
      .toMatchObject({ fps: 100, intervalMs: 2400 });
  });

  it('缺失的受限原因、编码器与丢帧统计按未知处理', () => {
    const previous = new Map();
    expect(readVideoLayers(report([{ id: 'video', type: 'outbound-rtp', kind: 'video',
      bytesSent: 1_000, framesEncoded: 10, timestamp: 1_000 }]), 'outbound-rtp', previous, 'out-missing')[0])
      .toMatchObject({ limitation: null, encoder: null, averageEncodeMs: null,
        droppedFrames: null, lostPackets: null });
    expect(readVideoLayers(report([{ id: 'video', type: 'outbound-rtp', kind: 'video', bytesSent: 1_000,
      framesEncoded: 10, timestamp: 1_000, qualityLimitationReason: 'none',
      encoderImplementation: 'OpenH264' }]), 'outbound-rtp', previous, 'out-none')[0])
      .toMatchObject({ limitation: null, encoder: 'OpenH264' });
    expect(readVideoLayers(report([{ id: 'video', type: 'inbound-rtp', kind: 'video',
      bytesReceived: 1_000, timestamp: 1_000 }]), 'inbound-rtp', previous, 'in-missing')[0])
      .toMatchObject({ lostPackets: null, droppedFrames: null });
  });
});
