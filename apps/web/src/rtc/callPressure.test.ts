import { expect, it } from 'vitest';
import { createCallPressureSampler } from './callPressure';

const empty = new Map() as RTCStatsReport;

it('比较本机同一路径的新反馈，连续升高才让速，突增立即保护，换路重建基线', () => {
  const sample = createCallPressureSampler();
  expect(sample(empty, 'one', 70)).toBe('good');
  expect(sample(empty, 'one', 86)).toBe('hold');
  expect(sample(empty, 'one', 71)).toBe('good');
  expect(sample(empty, 'one', 85)).toBe('hold');
  expect(sample(empty, 'one', 92)).toBe('busy');
  expect(sample(empty, 'one', 120)).toBe('poor');
  expect(sample(empty, 'one', null)).toBe('hold');
  expect(sample(empty, 'two', 120)).toBe('good');
});

it('语音补偿或接收丢包仅按同一轨道的区间增量判定，计数回退和小样本不误判', () => {
  const sample = createCallPressureSampler();
  function read(timestamp: number, lost: number, concealed: number) {
    const report = new Map([['voice', { type: 'inbound-rtp', id: 'voice', timestamp,
      packetsReceived: timestamp / 20, packetsLost: lost, totalSamplesReceived: timestamp * 48, concealedSamples: concealed }]]);
    return sample(report as RTCStatsReport, 'pair', 25);
  }
  expect(read(2000, 30, 4000)).toBe('good');
  expect(read(4000, 30, 7000)).toBe('poor');
  expect(read(6000, 34, 7000)).toBe('poor');
  expect(read(8000, 0, 0)).toBe('good');
  expect(read(8040, 1, 20)).toBe('good');
});

it('本机发出的流只看新收到的丢包回报，同一次反馈不重复降速', () => {
  const sample = createCallPressureSampler();
  function read(timestamp: number, feedbackTime: number) {
    const report = new Map<string, unknown>([
      ['mic', { type: 'outbound-rtp', id: 'mic', timestamp, packetsSent: timestamp / 20, remoteId: 'report' }],
      ['report', { type: 'remote-inbound-rtp', id: 'report', localId: 'mic', timestamp: feedbackTime, fractionLost: 0.04 }],
    ]);
    return sample(report as RTCStatsReport, 'pair', 18);
  }
  expect(read(2000, 1800)).toBe('good');
  expect(read(4000, 3800)).toBe('poor');
  expect(read(6000, 3800)).toBe('good');
});
