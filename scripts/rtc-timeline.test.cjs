const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { unlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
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

const shareReference = '1234567890abcdef12345678';
const first = '2026-12-06T12:08:41.000Z';
const next = '2026-12-06T12:08:43.000Z';
const timeline = { samples: [], events: [], from: -Infinity, to: Infinity, video: true };

test('可选视频按脱敏共享引用对照两端，分段和差分留在各自报告，保留同期语音', () => {
  const send = { direction: '发送', member: 'member-1', shareReference, segmentId: 'segment-1' };
  const receive = { direction: '接收', member: 'member-3', shareReference, segmentId: 'segment-7' };
  const reports = [
    { label: '共享端', report: { samples: [
      { time: first, streams: [{ ...send, segmentReason: 'initial', layers: [
        { layer: 1, rid: 'q', frameCount: 12 }, { layer: 2, rid: 'f', frameCount: 700 },
      ] }] },
      { time: next, nativeVideoSessionMatched: true, nativeInterval: { elapsedMs: 2010, receivedFps: 60, processedFps: 59 },
        streams: [{ ...send, segmentReason: 'continuation', nativeInputInterval: { elapsedMs: 1980, submittedFps: 58,
          averagePendingMs: 4, averageWriteMs: 2, backpressureDroppedFrames: 3 },
          sourceIntervalMs: 2100, sourceFps: 57, layers: [
            { layer: 1, rid: 'f', frameCount: 800, size: '1920×1080', intervalMs: 2000, fps: 50, bitrateKbps: 8000,
              averageEncodeMs: 6, packetSendDelayMs: 0, limitation: 'cpu' },
            { layer: 2, rid: 'q', frameCount: 12, intervalMs: 2000, fps: 0, active: false },
          ] }] },
    ] } },
    { label: '观看端', report: { samples: [
      { time: first, streams: [{ ...receive, segmentReason: 'initial', layers: [
        { layer: 1, rid: null, framesReceived: 90, frameCount: 81 },
      ] }] },
      { time: next, pageVisible: false, streams: [{ ...receive, segmentReason: 'continuation',
        viewing: { visibleViews: 1, hiddenWindowViews: 1, offscreenViews: 0, requestedQuality: 'medium', networkQualityLimit: 'medium' },
        playbackFps: 0, playbackIntervalMs: 2050,
        layers: [{ layer: 1, rid: null, framesReceived: 120, frameCount: 105, fps: 12, intervalMs: 2000, iceProtocol: 'udp' }] }],
        audio: [{ direction: '接收', source: 'microphone', quality: { intervalMs: 1950, concealedSamples: 300 } }] },
    ] } },
  ];
  const input = { ...timeline, reports, from: Date.parse(next) };
  const rows = buildTimeline(input);
  assert.deepEqual(rows.filter(row => row.video).map(row => row.source), ['共享端', '共享端', '共享端', '观看端', '观看端']);
  assert.match(rows[0].subject, new RegExp(`${shareReference} · segment-1`));
  assert.match(rows[0].detail, /采集 60 fps（2010 ms）.*纹理交付 59 fps.*提交 58 fps（1980 ms）.*轨道输入 57 fps（2100 ms）/);
  assert.match(rows[0].detail, /平均待写 4 ms.*平均写入 2 ms.*写入积压丢帧 3/);
  assert.match(rows[1].subject, /层 f · 1920×1080/);
  assert.match(rows[1].detail, /编码 100 帧.*8000 kbps.*受限 cpu/);
  assert.match(rows[1].detail, /平均编码 6 ms.*平均发包等待 0 ms/);
  assert.match(rows[2].detail, /编码 0 帧.*该层停用/);
  assert.match(rows[3].subject, new RegExp(`${shareReference} · segment-7`));
  assert.match(rows[3].detail, /可见 1，窗口隐藏 1.*弱网限层 中.*请求层 中.*呈现 0 fps（2050 ms）/);
  assert.match(rows[4].detail, /收齐 30 帧，解码 24 帧/);
  assert.equal(rows[4].route, 'UDP');
  assert.equal(rows[4].span, 2000);
  assert.match(rows[5].audio, /300 样本/);
  assert.match(render(rows), /统计窗口不同，不能直接相减/);
  const audio = buildTimeline({ ...input, video: undefined });
  assert.deepEqual(audio, [rows[5]]);
  assert.doesNotMatch(render(audio), /视频/);
});

test('恢复收包后区分等待完整帧和解出关键帧，不将反馈当作画面恢复', () => {
  const samples = [0, 1, 2].map(i => ({
    time: new Date(Date.parse(first) + i * 2000).toISOString(),
    streams: [{ direction: '接收', shareReference, segmentReason: i ? 'continuation' : 'initial', segmentId: 'segment-1',
      layers: [{ layer: 1, intervalMs: 2000, bitrateKbps: 200, framesReceived: i < 2 ? 150 : 151,
        frameCount: i < 2 ? 150 : 151, keyFrames: i < 2 ? 1 : 2, pliCount: i ? 3 : 2, nackCount: i ? 14 : 10 }] }],
  }));
  const rows = buildTimeline({ ...timeline, reports: [{ label: '观看端', report: { samples } }] });
  assert.match(rows[3].detail, /收齐 0 帧，解码 0 帧.*200 kbps.*关键帧 0 帧.*PLI）1 次.*NACK）4 次/);
  assert.match(rows[5].detail, /收齐 1 帧，解码 1 帧.*关键帧 1 帧.*PLI）0 次.*NACK）0 次/);
});

test('保留窗口起点不补区间，分开呈现刷新请求、帧时序和新增冻结，计数回退不能算零', () => {
  const samples = ['retained-window', 'continuation', 'continuation'].map((segmentReason, index) => ({
    time: new Date(Date.parse(first) + index * 2000).toISOString(),
    streams: [{ direction: '接收', shareReference, segmentReason, segmentId: 'segment-3',
      viewing: { visibleViews: 1, recoveryRefreshes: 1 },
      frameTiming: { received: 4, captured: 2, receiveToDisplayMs: 23, estimatedCaptureToDisplayMs: 54 },
      layers: [{ layer: 1, intervalMs: 2000, frameCount: index * 10, jitterBufferMs: 7, averageDecodeMs: 5,
        freezeCount: [2, 3, 0][index], totalFreezeDurationMs: [500, 850, 0][index] }] }],
  }));
  const rows = buildTimeline({ ...timeline, reports: [{ label: '观看端', report: { samples } }] });
  assert.match(rows[0].detail, /保留窗口起点/);
  assert.doesNotMatch(rows[0].detail, /预计显示/);
  assert.match(rows[2].detail, /接收到预计显示（4 帧均值） 23 ms.*估算采集到显示（2 帧均值） 54 ms.*累计请求刷新 1 次/);
  assert.match(rows[3].detail, /平均缓冲 7 ms.*平均解码 5 ms.*新增冻结 1 次，350 ms/);
  assert.match(rows[5].detail, /新增冻结 缺失，缺失/);
});

test('单端纯视频在换轨、缺样和重置后重建基线，不用别的轨道补数', () => {
  const samples = ['initial', 'source-change', 'counter-reset', 'sampling-gap', 'continuation'].map((segmentReason, index) => ({
    time: new Date(Date.parse(first) + 2000 * index).toISOString(),
    streams: [{ direction: '接收', segmentReason, segmentId: `segment-${Math.min(index + 1, 4)}`,
      shareReference: index ? shareReference : '1234567890abcdef12345679',
      layers: [{ layer: 1, framesReceived: [10, 20, 1, 20, 26][index], frameCount: [9, 19, 0, 15, 15][index],
        intervalMs: index === 4 ? 2000 : null }] }],
  }));
  const rows = buildTimeline({ ...timeline, reports: [{ label: '观看端', report: { samples } }] });
  assert.match(rows[2].detail, /换源或换轨/);
  assert.match(rows[4].detail, /计数器重置/);
  assert.match(rows[6].detail, /采样缺口/);
  for (const i of [1, 3, 5, 7]) assert.match(rows[i].detail, /收齐 缺失，解码 缺失/);
  assert.match(rows[9].detail, /收齐 6 帧，解码 0 帧/);
});

test('--video 可单独读取纯视频报告，保留暂停状态，拒绝错配的原生会话和自由文本', t => {
  const samples = [{ time: first, nativeVideoSessionMatched: false, nativeInterval: { elapsedMs: 2000, receivedFps: 120 },
    failures: ['private-error'], streams: [
      { direction: '发送', member: 'private-name', shareReference: 'private-sid', segmentId: 'private-segment',
        segmentReason: 'private-reason', layers: [{ layer: 'private-id', rid: 'private-rid', size: 'private-size', limitation: 'private-text' }] },
      { direction: '接收', subscription: { subscribed: false, enabled: false },
        viewing: { visibleViews: 0, hiddenWindowViews: 1, networkPausedViews: 1, requestedQuality: 'private-quality' }, layers: [] },
    ] }];
  const file = join(tmpdir(), `rtc-timeline-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ samples }), { flag: 'wx' });
  t.after(() => unlinkSync(file));
  const output = execFileSync(process.execPath, [require.resolve('./rtc-timeline.cjs'), '--video', '--report', `甲=${file}`],
    { encoding: 'utf8', windowsHide: true });
  assert.match(output, /共享引用缺失.*分段缺失.*统计缺失.*采集 缺失/);
  assert.match(output, /未订阅.*暂停接收.*窗口隐藏 1.*弱网暂停 1.*呈现 缺失.*分层统计缺失/);
  assert.doesNotMatch(output, /private-|120 fps/);
});
