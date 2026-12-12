import { expect, it } from 'vitest';
import { DEFAULT_AUDIO_PREFERENCES } from './audioPreferences';
import { mediaPlaybackGains } from './mediaPlaybackMix';

const defaults = {
  focusIdentity: null,
  outputVolume: DEFAULT_AUDIO_PREFERENCES.outputVolume,
  backgroundVolume: DEFAULT_AUDIO_PREFERENCES.backgroundMediaVolume,
  focusedVolume: DEFAULT_AUDIO_PREFERENCES.focusedShareVolume,
  focusedBackground: DEFAULT_AUDIO_PREFERENCES.focusedMediaBackground,
};
const screen = { participantIdentity: 'A', music: false, muted: false, volume: 1 };
const music = { ...screen, music: true };
const other = { ...screen, participantIdentity: 'B' };

it('多路媒体按比例调整，静音轨道不占用背景音量', () => {
  expect(mediaPlaybackGains([], defaults)).toEqual([]);
  expect(mediaPlaybackGains([screen], defaults)).toEqual([0.25]);
  const three = mediaPlaybackGains([screen, music, { ...other, volume: 0.5 }], defaults);
  expect(three[0]).toBeCloseTo(0.18);
  expect(three[1]).toBeCloseTo(0.18);
  expect(three[2]).toBeCloseTo(0.09);
  const muted = mediaPlaybackGains([screen, { ...music, muted: true }, { ...other, volume: 0 }], defaults);
  expect(muted).toEqual([0.25, 0, 0]);
});

it.each([['reduce', 0.0375], ['mute', 0], ['keep', 0.15]] as const)('聚焦有声共享，用 %s 调整其余轨道', (focusedBackground, expected) => {
  const result = mediaPlaybackGains([music, screen, other], { ...defaults, focusIdentity: 'A', focusedBackground });
  expect(result[0]).toBeCloseTo(expected);
  expect(result[1]).toBeCloseTo(0.5);
  expect(result[2]).toBeCloseTo(expected);
});

it('聚焦源停止、静音或只有伴奏时恢复背景混音', () => {
  const focused = { ...defaults, focusIdentity: 'A' };
  expect(mediaPlaybackGains([other], focused)).toEqual([0.25]);
  expect(mediaPlaybackGains([{ ...screen, muted: true }, other], focused)).toEqual([0, 0.25]);
  expect(mediaPlaybackGains([{ ...screen, volume: 0 }, other], focused)).toEqual([0, 0.25]);
  expect(mediaPlaybackGains([music], focused)).toEqual([0.25]);
  expect(mediaPlaybackGains([screen, other], { ...focused, focusedVolume: 0 })).toEqual(mediaPlaybackGains([screen, other], defaults));
});
