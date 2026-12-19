import { SHARE_VOLUME_MAX, type FocusedMediaBackground, type MediaKind } from './audioPreferences';

const BACKGROUND_GAIN_BUDGET = 1.8;
const BACKGROUND_FOCUS_GAIN: Record<FocusedMediaBackground, number> = { reduce: 0.25, mute: 0, keep: 1 };

interface MediaPlaybackSource {
  participantIdentity: string;
  kind: MediaKind;
  muted: boolean;
  volume: number;
}

export function mediaPlaybackGains(sources: MediaPlaybackSource[], settings: {
  focusIdentity: string | null | undefined;
  outputVolume: number;
  musicVolume: number;
  backgroundVolume: number;
  focusedVolume: number;
  focusedBackground: FocusedMediaBackground;
}) {
  // 按各自的满音量折算路数，避免共享背景音量限制伴奏，静音轨道不参与分摊。
  let total = 0;
  const background = sources.map(source => {
    const base = (source.kind === 'music' ? settings.musicVolume : settings.backgroundVolume) * settings.outputVolume;
    if (source.muted || base === 0) return 0;
    const gain = Math.min(SHARE_VOLUME_MAX, source.volume * base);
    total += gain / base;
    return gain;
  });
  const normalization = total > BACKGROUND_GAIN_BUDGET ? BACKGROUND_GAIN_BUDGET / total : 1;
  const foreground = settings.focusedVolume > 0 && settings.focusIdentity
    ? sources.findIndex(source => source.participantIdentity === settings.focusIdentity && source.kind === 'share' && !source.muted && source.volume > 0)
    : -1;
  return background.map((gain, index) => {
    if (index === foreground) return Math.min(SHARE_VOLUME_MAX, sources[index]!.volume * settings.focusedVolume * settings.outputVolume);
    return gain * normalization * (foreground >= 0 ? BACKGROUND_FOCUS_GAIN[settings.focusedBackground] : 1);
  });
}
