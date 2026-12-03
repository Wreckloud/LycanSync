export interface AudioProcessingSettings {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  voiceEnhancement: boolean;
}

export interface AudioPreferences extends AudioProcessingSettings {
  inputDeviceId: string;
  outputDeviceId: string;
  inputGain: number;
  outputVolume: number;
  screenShareVolume: number;
  voiceVolumeBalance: boolean;
  participantVolumes: Record<string, number>;
  participantLastAudibleVolumes: Record<string, number>;
  participantShareVolumes: Record<string, number>;
  participantLastAudibleShareVolumes: Record<string, number>;
}

export const AUDIO_VOLUME_MAX = 2;
export const SHARE_VOLUME_MAX = 1;
const DEFAULT_FOCUSED_SHARE_VOLUME = 0.35;
export const BACKGROUND_SHARE_GAIN = 0.10 / DEFAULT_FOCUSED_SHARE_VOLUME;
export const AUDIO_VOLUME_STEP = 0.05;
const AUDIO_VOLUME_SCALE = 1 / AUDIO_VOLUME_STEP;

export const DEFAULT_AUDIO_PREFERENCES: AudioPreferences = {
  inputDeviceId: 'default',
  outputDeviceId: 'default',
  inputGain: 1,
  outputVolume: 1,
  screenShareVolume: DEFAULT_FOCUSED_SHARE_VOLUME,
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

export function normalizeAudioVolume(value: number, maximum = AUDIO_VOLUME_MAX) {
  if (!Number.isFinite(value)) return 1;
  return Math.min(maximum, Math.max(0, Math.round(value * AUDIO_VOLUME_SCALE) / AUDIO_VOLUME_SCALE));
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

function readVolumeMap(value: unknown, maximum = AUDIO_VOLUME_MAX) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]))
    .map(([identity, volume]) => [identity, normalizeAudioVolume(volume, maximum)]));
}

export function loadAudioPreferences(userId: string, storage: Pick<Storage, 'getItem'> = localStorage): AudioPreferences {
  try {
    const value = storage.getItem(STORAGE_PREFIX + userId);
    if (!value) return defaultAudioPreferences();
    const stored = JSON.parse(value) as Partial<AudioPreferences>;
    return {
      inputDeviceId: typeof stored.inputDeviceId === 'string' && stored.inputDeviceId.length > 0
        && stored.inputDeviceId.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(stored.inputDeviceId)
        ? stored.inputDeviceId : 'default',
      outputDeviceId: typeof stored.outputDeviceId === 'string' && stored.outputDeviceId.length > 0
        && stored.outputDeviceId.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(stored.outputDeviceId)
        ? stored.outputDeviceId : 'default',
      inputGain: normalizeAudioVolume(stored.inputGain ?? 1),
      outputVolume: normalizeAudioVolume(stored.outputVolume ?? 1),
      screenShareVolume: typeof stored.screenShareVolume === 'number' && Number.isFinite(stored.screenShareVolume)
        ? normalizeAudioVolume(stored.screenShareVolume, SHARE_VOLUME_MAX) : DEFAULT_AUDIO_PREFERENCES.screenShareVolume,
      voiceVolumeBalance: stored.voiceVolumeBalance !== false,
      echoCancellation: stored.echoCancellation !== false,
      noiseSuppression: stored.noiseSuppression !== false,
      autoGainControl: stored.autoGainControl !== false,
      voiceEnhancement: stored.voiceEnhancement !== false,
      participantVolumes: readVolumeMap(stored.participantVolumes),
      participantLastAudibleVolumes: readVolumeMap(stored.participantLastAudibleVolumes),
      participantShareVolumes: readVolumeMap(stored.participantShareVolumes, SHARE_VOLUME_MAX),
      participantLastAudibleShareVolumes: readVolumeMap(stored.participantLastAudibleShareVolumes, SHARE_VOLUME_MAX),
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
