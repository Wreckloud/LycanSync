import { expect, it } from 'vitest';
import { summarizeContinuity } from '../desktop/fixtures/continuityMetrics';

const marker = { id: 1, sent: 1000, drawn: 1003, localVideo: 1010, remoteVideo: 1060, localAudio: 20, remoteAudio: 70 };
const samples = [
  { at: 1000, drawn: 0, displayed: 0, encoded: 0, encodeSeconds: 0, freeze: 0 },
  { at: 3000, drawn: 120, displayed: 100, encoded: 110, encodeSeconds: 0.55, freeze: 0 },
];

it('分开记录指令与视频耗时，扣除本地参考，正值为额外声音滞后', () => {
  const result = summarizeContinuity([marker, { ...marker, remoteAudio: 170 }, { ...marker, remoteVideo: 1160 }], samples);
  expect(result.commandMs?.median).toBe(3);
  expect(result.responseMs?.median).toBe(60);
  expect(result.drawToDisplayMs?.median).toBe(57);
  expect(result.offsetMs).toEqual({ count: 3, median: 0, max: 100, p95: 100 });
  expect(result.absoluteOffsetMs?.median).toBe(100);
  expect(result.firstMinuteOffsetMs).toBeNull();
  expect(result.callbackFps).toBe(50);
  expect(result.encodeMs).toBe(5);
  expect(result.decodedFps).toBeNull();
});

it('音频缺测不抹掉慢画面，计数器重置不能报成连续区间', () => {
  const result = summarizeContinuity([{ ...marker, remoteAudio: undefined }, { ...marker, remoteVideo: 999 }],
    [...samples, { at: 5000, drawn: 150, displayed: 7 }]);
  expect(result.responseMs?.count).toBe(1);
  expect(result.complete).toBe(0);
  expect(result.offsetMs).toBeNull();
  expect(result.callbackFps).toBeNull();
  expect(result.freezeSeconds).toBeNull();
});

it('比较首尾各 30 组时不借用缺测窗口之外的数据', () => {
  const markers = Array.from({ length: 60 }, (_, i) => ({
    ...marker, id: i + 1, remoteAudio: i < 2 ? undefined : i < 30 ? 70 : 90,
  }));
  const result = summarizeContinuity(markers, samples);
  expect(result.firstMinuteOffsetMs).toMatchObject({ count: 28, median: 0 });
  expect(result.lastMinuteOffsetMs).toMatchObject({ count: 30, median: 20 });
});
