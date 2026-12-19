import { expect, it } from 'vitest';
import { DEFAULT_AUDIO_PREFERENCES } from './audioPreferences';
import { mediaPlaybackGains } from './mediaPlaybackMix';

const defaults = {
  focusIdentity: null,
  outputVolume: DEFAULT_AUDIO_PREFERENCES.outputVolume,
  musicVolume: DEFAULT_AUDIO_PREFERENCES.musicVolume,
  backgroundVolume: DEFAULT_AUDIO_PREFERENCES.backgroundMediaVolume,
  focusedVolume: DEFAULT_AUDIO_PREFERENCES.focusedShareVolume,
  focusedBackground: DEFAULT_AUDIO_PREFERENCES.focusedMediaBackground,
};
const screen = { participantIdentity: 'A', kind: 'share' as const, muted: false, volume: 1 };
const music = { ...screen, kind: 'music' as const };
const other = { ...screen, participantIdentity: 'B' };

it('伴奏与共享分别受各自的音量、成员音量和总输出控制', () => {
  expect(mediaPlaybackGains([music], defaults)).toEqual([0.5]);
  expect(mediaPlaybackGains([music, other], { ...defaults, backgroundVolume: 0 })).toEqual([0.5, 0]);
  expect(mediaPlaybackGains([music, other], { ...defaults, musicVolume: 0 })).toEqual([0, 0.25]);
  expect(mediaPlaybackGains([music, other], { ...defaults, outputVolume: 0 })).toEqual([0, 0]);
  expect(mediaPlaybackGains([{ ...music, volume: 0.5 }], { ...defaults, musicVolume: 0.8, outputVolume: 0.5 })).toEqual([0.2]);
  expect(mediaPlaybackGains([music, other], { ...defaults, focusIdentity: 'B' })).toEqual([0.1125, 0.5]);
  expect(mediaPlaybackGains([music, other], defaults)).toEqual([0.45, 0.225]);
});

it('多路媒体按比例调整，静音轨道不占用背景音量', () => {
  expect(mediaPlaybackGains([], defaults)).toEqual([]);
  expect(mediaPlaybackGains([screen], defaults)).toEqual([0.25]);
  const three = mediaPlaybackGains([screen, music, { ...other, volume: 0.5 }], defaults);
  expect(three[0]).toBeCloseTo(0.18);
  expect(three[1]).toBeCloseTo(0.36);
  expect(three[2]).toBeCloseTo(0.09);
  const muted = mediaPlaybackGains([screen, { ...music, muted: true }, { ...other, volume: 0 }], defaults);
  expect(muted).toEqual([0.25, 0, 0]);
});

it.each([['reduce', 0.075, 0.0375], ['mute', 0, 0], ['keep', 0.30, 0.15]] as const)('聚焦有声共享，用 %s 调整其余轨道', (focusedBackground, expectedMusic, expectedShare) => {
  const result = mediaPlaybackGains([music, screen, other], { ...defaults, focusIdentity: 'A', focusedBackground });
  expect(result[0]).toBeCloseTo(expectedMusic);
  expect(result[1]).toBeCloseTo(0.5);
  expect(result[2]).toBeCloseTo(expectedShare);
});

it('聚焦源停止、静音或只有伴奏时恢复背景混音', () => {
  const focused = { ...defaults, focusIdentity: 'A' };
  expect(mediaPlaybackGains([other], focused)).toEqual([0.25]);
  expect(mediaPlaybackGains([{ ...screen, muted: true }, other], focused)).toEqual([0, 0.25]);
  expect(mediaPlaybackGains([{ ...screen, volume: 0 }, other], focused)).toEqual([0, 0.25]);
  expect(mediaPlaybackGains([music], focused)).toEqual([0.5]);
  expect(mediaPlaybackGains([screen, other], { ...focused, focusedVolume: 0 })).toEqual(mediaPlaybackGains([screen, other], defaults));
});
