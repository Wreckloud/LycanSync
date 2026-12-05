export interface AudioProcessingSettings {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  voiceEnhancement: boolean;
}

export type FocusedMediaBackground = 'reduce' | 'mute' | 'keep';

export interface AudioPreferences extends AudioProcessingSettings {
  inputDeviceId: string;
  outputDeviceId: string;
  inputGain: number;
  outputVolume: number;
  backgroundMediaVolume: number;
  focusedShareVolume: number;
  focusedMediaBackground: FocusedMediaBackground;
  voiceVolumeBalance: boolean;
  participantVolumes: Record<string, number>;
  participantLastAudibleVolumes: Record<string, number>;
  participantShareVolumes: Record<string, number>;
  participantLastAudibleShareVolumes: Record<string, number>;
}

export const AUDIO_VOLUME_MAX = 2;
export const SHARE_VOLUME_MAX = 1;
const LEGACY_SHARE_VOLUME_DEFAULT = 0.35;
export const MEDIA_VOLUME_STEP = 0.01;
export const AUDIO_VOLUME_STEP = 0.05;
export const PARTICIPANT_SHARE_VOLUME_STEP = AUDIO_VOLUME_STEP * SHARE_VOLUME_MAX / AUDIO_VOLUME_MAX;

export const DEFAULT_AUDIO_PREFERENCES: AudioPreferences = {
  inputDeviceId: 'default',
  outputDeviceId: 'default',
  inputGain: 1,
  outputVolume: 1,
  backgroundMediaVolume: 0.10,
  focusedShareVolume: 0.20,
  focusedMediaBackground: 'reduce',
  voiceVolumeBalance: true,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  voiceEnhancement: true,
  participantVolumes: {},
  participantLastAudibleVolumes: {},
  participantShareVolumes: {},
  participantLastAudibleShareVolumes: {},
};

const STORAGE_PREFIX = 'lycansync.audio-preferences.v1.';

export function normalizeAudioVolume(value: number, maximum = AUDIO_VOLUME_MAX, step = AUDIO_VOLUME_STEP) {
  if (!Number.isFinite(value)) return 1;
  const scale = 1 / step;
  return Math.min(maximum, Math.max(0, Math.round(value * scale) / scale));
}

export function normalizeMediaVolume(value: number, fallback: number) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(SHARE_VOLUME_MAX, Math.max(0, Math.round(value * 100) / 100));
}

function loadMediaVolume(value: number | undefined, legacy: number | undefined, fallback: number) {
  if (typeof value === 'number' && Number.isFinite(value)) return normalizeMediaVolume(value, fallback);
  if (typeof legacy !== 'number' || !Number.isFinite(legacy)) return fallback;
  const scaled = normalizeAudioVolume(legacy, SHARE_VOLUME_MAX) * fallback / LEGACY_SHARE_VOLUME_DEFAULT;
  return scaled > 0 ? Math.max(MEDIA_VOLUME_STEP, normalizeMediaVolume(scaled, fallback)) : 0;
}

export function unappliedCaptureProcessing(settings: AudioProcessingSettings, applied: MediaTrackSettings) {
  const keys = ['echoCancellation', 'noiseSuppression', 'autoGainControl'] as const;
  return keys.filter((key) => typeof applied[key] === 'boolean' && applied[key] !== settings[key]);
}

function defaultAudioPreferences(): AudioPreferences {
  return {
    ...DEFAULT_AUDIO_PREFERENCES,
    participantVolumes: {},
    participantLastAudibleVolumes: {},
    participantShareVolumes: {},
    participantLastAudibleShareVolumes: {},
  };
}

function readVolumeMap(value: unknown, maximum = AUDIO_VOLUME_MAX, step = AUDIO_VOLUME_STEP) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))
    .map(([identity, volume]) => [identity, normalizeAudioVolume(volume, maximum, step)]));
}

export function loadAudioPreferences(userId: string, storage: Pick<Storage, 'getItem'> = localStorage): AudioPreferences {
  try {
    const value = storage.getItem(STORAGE_PREFIX + userId);
    if (!value) return defaultAudioPreferences();
    const stored = JSON.parse(value) as Partial<AudioPreferences> & { screenShareVolume?: number };
    return {
      inputDeviceId: typeof stored.inputDeviceId === 'string' && stored.inputDeviceId.length > 0
        && stored.inputDeviceId.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(stored.inputDeviceId)
        ? stored.inputDeviceId : 'default',
      outputDeviceId: typeof stored.outputDeviceId === 'string' && stored.outputDeviceId.length > 0
        && stored.outputDeviceId.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(stored.outputDeviceId)
        ? stored.outputDeviceId : 'default',
      inputGain: normalizeAudioVolume(stored.inputGain ?? 1),
      outputVolume: normalizeAudioVolume(stored.outputVolume ?? 1),
      backgroundMediaVolume: loadMediaVolume(stored.backgroundMediaVolume, stored.screenShareVolume, DEFAULT_AUDIO_PREFERENCES.backgroundMediaVolume),
      focusedShareVolume: loadMediaVolume(stored.focusedShareVolume, stored.screenShareVolume, DEFAULT_AUDIO_PREFERENCES.focusedShareVolume),
      focusedMediaBackground: stored.focusedMediaBackground === 'mute' || stored.focusedMediaBackground === 'keep'
        ? stored.focusedMediaBackground : DEFAULT_AUDIO_PREFERENCES.focusedMediaBackground,
      voiceVolumeBalance: stored.voiceVolumeBalance !== false,
      echoCancellation: stored.echoCancellation !== false,
      noiseSuppression: stored.noiseSuppression !== false,
      autoGainControl: stored.autoGainControl !== false,
      voiceEnhancement: stored.voiceEnhancement !== false,
      participantVolumes: readVolumeMap(stored.participantVolumes),
      participantLastAudibleVolumes: readVolumeMap(stored.participantLastAudibleVolumes),
      participantShareVolumes: readVolumeMap(stored.participantShareVolumes, SHARE_VOLUME_MAX, PARTICIPANT_SHARE_VOLUME_STEP),
      participantLastAudibleShareVolumes: readVolumeMap(stored.participantLastAudibleShareVolumes, SHARE_VOLUME_MAX, PARTICIPANT_SHARE_VOLUME_STEP),
    };
  } catch {
    return defaultAudioPreferences();
  }
}

export function saveAudioPreferences(userId: string, preferences: AudioPreferences,
  storage: Pick<Storage, 'setItem'> = localStorage) {
  try {
    storage.setItem(STORAGE_PREFIX + userId, JSON.stringify(preferences));
    return true;
  } catch {
    return false;
  }
}
