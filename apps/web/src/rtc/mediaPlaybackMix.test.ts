import { expect, it } from 'vitest';
import { mediaPlaybackGains } from './mediaPlaybackMix';

const defaults = { focusIdentity: null, outputVolume: 1, backgroundVolume: 0.10, focusedVolume: 0.20,
  focusedBackground: 'reduce' } as const;
const screen = { participantIdentity: 'A', music: false, muted: false, volume: 1 };
const music = { ...screen, music: true };
const other = { ...screen, participantIdentity: 'B' };

it('多路媒体按比例调整，静音轨道不占用背景音量', () => {
  expect(mediaPlaybackGains([], defaults)).toEqual([]);
  expect(mediaPlaybackGains([screen], defaults)).toEqual([0.10]);
  const three = mediaPlaybackGains([screen, music, { ...other, volume: 0.5 }], defaults);
  expect(three[0]).toBeCloseTo(0.072);
  expect(three[1]).toBeCloseTo(0.072);
  expect(three[2]).toBeCloseTo(0.036);
  const muted = mediaPlaybackGains([screen, { ...music, muted: true }, { ...other, volume: 0 }], defaults);
  expect(muted).toEqual([0.10, 0, 0]);
});

it.each([['reduce', 0.015], ['mute', 0], ['keep', 0.06]] as const)('聚焦有声共享，用 %s 调整其余轨道', (focusedBackground, expected) => {
  const result = mediaPlaybackGains([music, screen, other], { ...defaults, focusIdentity: 'A', focusedBackground });
  expect(result[0]).toBeCloseTo(expected);
  expect(result[1]).toBeCloseTo(0.2);
  expect(result[2]).toBeCloseTo(expected);
});

it('聚焦源停止、静音或只有伴奏时恢复背景混音', () => {
  const focused = { ...defaults, focusIdentity: 'A' };
  expect(mediaPlaybackGains([other], focused)).toEqual([0.1]);
  expect(mediaPlaybackGains([{ ...screen, muted: true }, other], focused)).toEqual([0, 0.1]);
  expect(mediaPlaybackGains([{ ...screen, volume: 0 }, other], focused)).toEqual([0, 0.1]);
  expect(mediaPlaybackGains([music], focused)).toEqual([0.1]);
  expect(mediaPlaybackGains([screen, other], { ...focused, focusedVolume: 0 })).toEqual(mediaPlaybackGains([screen, other], defaults));
});
