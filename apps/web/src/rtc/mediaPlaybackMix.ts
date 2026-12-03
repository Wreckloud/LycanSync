import { SHARE_VOLUME_MAX, type FocusedMediaBackground } from './audioPreferences';

const BACKGROUND_GAIN_BUDGET = 1.8;
const BACKGROUND_FOCUS_GAIN: Record<FocusedMediaBackground, number> = { reduce: 0.25, mute: 0, keep: 1 };

interface MediaPlaybackSource {
  participantIdentity: string;
  music: boolean;
  muted: boolean;
  volume: number;
}

export function mediaPlaybackGains(sources: MediaPlaybackSource[], settings: {
  focusIdentity: string | null | undefined;
  outputVolume: number;
  backgroundVolume: number;
  focusedVolume: number;
  focusedBackground: FocusedMediaBackground;
}) {
  const background = sources.map(source => source.muted ? 0 : Math.min(SHARE_VOLUME_MAX,
    source.volume * settings.backgroundVolume * settings.outputVolume));
  const total = background.reduce((sum, gain) => sum + gain, 0);
  const budget = settings.backgroundVolume * settings.outputVolume * BACKGROUND_GAIN_BUDGET;
  const normalization = total > budget ? budget / total : 1;
  const foreground = settings.focusedVolume > 0 && settings.focusIdentity
    ? sources.findIndex(source => source.participantIdentity === settings.focusIdentity && !source.music && !source.muted && source.volume > 0)
    : -1;
  return background.map((gain, index) => {
    if (index === foreground) return Math.min(SHARE_VOLUME_MAX, sources[index]!.volume * settings.focusedVolume * settings.outputVolume);
    return gain * normalization * (foreground >= 0 ? BACKGROUND_FOCUS_GAIN[settings.focusedBackground] : 1);
  });
}
