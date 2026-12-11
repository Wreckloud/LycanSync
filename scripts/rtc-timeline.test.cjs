const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildTimeline, render } = require('./rtc-timeline.cjs');

test('保留逐路增量、跨报告轨道引用和时间精度，旧报告的 ICE 标缺失', () => {
  const microphoneReference = '1234567890abcdef12345678';
  const row = { source: 'microphone', direction: '接收', microphoneReference,
    quality: { intervalMs: 2010, receivedPackets: 90, lostPackets: 10, lossPercent: 10, concealedSamples: 2040 } };
  const time = '2026-12-06T12:08:41.300Z';
  const result = buildTimeline({ reports: [
    { label: '听众甲', report: { samples: [{ time, audio: [row] }] } },
    { label: '听众乙', report: { samples: [{ time, audio: [{ ...row, iceProtocol: 'udp' }] }] } },
  ], samples: [], events: [{ time: '2026-12-06T20:08:40+08:00', source: 'LiveKit', subject: '入房', precision: 'second' }],
  from: -Infinity, to: Infinity });
  assert.deepEqual(result.map(event => event.source), ['LiveKit', '听众甲', '听众乙']);
  assert.equal(result[1].subject, result[2].subject);
  assert.equal(result[1].route, '缺失');
  assert.equal(result[1].rtp, '收 90 / 丢 10（10.0%）');
  assert.equal(result[1].detail, '采样请求时间（轨道统计时间缺失）');
  assert.equal(result[2].route, 'UDP');
  assert.match(render(result), /20:08:40 \| LiveKit .*\n\| 2026-12-06 20:08:41\.300/);
});

test('按逐轨统计时刻筛选，旧报告与无效时间仍按请求时间展示', () => {
  const time = '2026-12-06T12:08:41.000Z';
  const statsSampledAt = '2026-12-06T12:08:41.700Z';
  const feedback = { direction: '发送', uplink: { intervalMs: 2000, sentPackets: 100, feedbackAgeMs: 60, receiverReportedLossPercent: 5 } };
  const result = buildTimeline({ reports: [{ label: '发送端', report: { samples: [
    { time, audio: [{ ...feedback, statsSampledAt }, { ...feedback, statsSampledAt: 'invalid' }] },
  ] } }], samples: [], events: [], from: Date.parse(time), to: Date.parse(statsSampledAt) });
  assert.deepEqual(result.map(row => row.at), [Date.parse(time), Date.parse(statsSampledAt)]);
  assert.match(result[0].detail, /SFU RTCP 回报 .*；采样请求时间（轨道统计时间缺失）/);
  assert.doesNotMatch(result[1].detail, /采样请求时间/);
  const filtered = buildTimeline({ reports: [{ label: '发送端', report: { samples: [{ time, audio: [{ ...feedback, statsSampledAt }] }] } }],
    samples: [], events: [], from: Date.parse(time) + 1, to: Infinity });
  assert.equal(filtered.length, 1);
});

test('网卡按实际间隔换算，网络命名空间更换和计数回退不会产生假零', () => {
  const samples = [
    { at: 2000, hostCounterId: 'host', namespaceCounterId: 'a', host: { rx_bytes: 0, tx_bytes: 0 }, udp: { RcvbufErrors: 5 } },
    { at: 3250, hostCounterId: 'host', namespaceCounterId: 'a', host: { rx_bytes: 1250000, tx_bytes: 0 }, udp: { RcvbufErrors: 7 } },
    { at: 4250, hostCounterId: 'host', namespaceCounterId: 'b', host: { rx_bytes: 10, tx_bytes: 0 }, udp: { RcvbufErrors: 14 } },
  ];
  const rows = buildTimeline({ reports: [], samples, events: [], from: 3000, to: Infinity });
  assert.equal(rows[0].span, 1250);
  assert.match(rows[0].host, /入\/出 8\.000\/0\.000 Mb\/s/);
  assert.match(rows[0].udp, /接收\/发送缓冲 2\/缺失/);
  assert.match(rows[1].host, /入\/出 缺失\/0\.000 Mb\/s/);
  assert.match(rows[1].udp, /接收\/发送缓冲 缺失\/缺失/);
});
