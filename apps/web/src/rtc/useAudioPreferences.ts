import { computed, onScopeDispose, reactive, ref } from 'vue';
import { loadAudioPreferences, normalizeAudioVolume, normalizeMediaVolume, PARTICIPANT_SHARE_VOLUME_STEP, saveAudioPreferences, SHARE_VOLUME_MAX,
  type AudioPreferences, type AudioProcessingSettings, type FocusedMediaBackground, type MediaKind } from './audioPreferences';

const SAVE_DELAY_MS = 150;

export type AudioVolumeChange = Readonly<{
  previous: number;
  current: number;
}>;

/** 管理当前账号的本机音量偏好；高频拖动只在停止操作后合并写入一次。 */
export function useAudioPreferences(userId: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage) {
  const stored = loadAudioPreferences(userId, storage);
  const persistenceError = ref('');
  const inputDeviceId = ref(stored.inputDeviceId);
  const outputDeviceId = ref(stored.outputDeviceId);
  const inputGain = ref(stored.inputGain);
  const outputVolume = ref(stored.outputVolume);
  const musicVolume = ref(stored.musicVolume);
  const backgroundMediaVolume = ref(stored.backgroundMediaVolume);
  const focusedShareVolume = ref(stored.focusedShareVolume);
  const focusedMediaBackground = ref(stored.focusedMediaBackground);
  const voiceVolumeBalance = ref(stored.voiceVolumeBalance);
  const processing = reactive<AudioProcessingSettings>({
    echoCancellation: stored.echoCancellation,
    noiseSuppression: stored.noiseSuppression,
    autoGainControl: stored.autoGainControl,
    voiceEnhancement: stored.voiceEnhancement,
  });
  const smartOptions = computed(() => [processing.noiseSuppression, processing.autoGainControl, processing.voiceEnhancement]);
  const processingEnabled = computed(() => smartOptions.value.every(Boolean));
  const processingPartial = computed(() => !processingEnabled.value && smartOptions.value.some(Boolean));
  const participantVolumes = reactive(new Map(Object.entries(stored.participantVolumes)));
  const participantLastAudibleVolumes = new Map(Object.entries(stored.participantLastAudibleVolumes));
  const mediaVolumes = {
    share: reactive(new Map(Object.entries(stored.participantShareVolumes))),
    music: reactive(new Map(Object.entries(stored.participantMusicVolumes))),
  };
  const lastAudibleMediaVolumes = {
    share: new Map(Object.entries(stored.participantLastAudibleShareVolumes)),
    music: new Map(Object.entries(stored.participantLastAudibleMusicVolumes)),
  };
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;

  function snapshot(): AudioPreferences {
    return {
      inputDeviceId: inputDeviceId.value,
      outputDeviceId: outputDeviceId.value,
      inputGain: inputGain.value,
      outputVolume: outputVolume.value,
      musicVolume: musicVolume.value,
      backgroundMediaVolume: backgroundMediaVolume.value,
      focusedShareVolume: focusedShareVolume.value,
      focusedMediaBackground: focusedMediaBackground.value,
      voiceVolumeBalance: voiceVolumeBalance.value,
      ...processing,
      participantVolumes: Object.fromEntries(participantVolumes),
      participantLastAudibleVolumes: Object.fromEntries(participantLastAudibleVolumes),
      participantShareVolumes: Object.fromEntries(mediaVolumes.share),
      participantLastAudibleShareVolumes: Object.fromEntries(lastAudibleMediaVolumes.share),
      participantMusicVolumes: Object.fromEntries(mediaVolumes.music),
      participantLastAudibleMusicVolumes: Object.fromEntries(lastAudibleMediaVolumes.music),
    };
  }

  function saveNow() {
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = null;
    if (!dirty) return;
    if (saveAudioPreferences(userId, snapshot(), storage)) {
      dirty = false;
      persistenceError.value = '';
    } else persistenceError.value = '声音设置已生效，但未能保存。';
  }

  function scheduleSave() {
    dirty = true;
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, SAVE_DELAY_MS);
  }

  function participantVolume(identity: string) {
    return participantVolumes.get(identity) ?? 1;
  }

  function mutedParticipantIdentities() {
    return [...participantVolumes.entries()]
      .filter(([, volume]) => volume === 0)
      .map(([identity]) => identity);
  }

  function setParticipantVolume(identity: string, value: number): AudioVolumeChange | null {
    const previous = participantVolume(identity);
    const current = normalizeAudioVolume(value);
    if (current === previous) return null;
    participantVolumes.set(identity, current);
    if (current > 0) participantLastAudibleVolumes.set(identity, current);
    scheduleSave();
    return { previous, current };
  }

  function toggleParticipantVolume(identity: string): AudioVolumeChange | null {
    const previous = participantVolume(identity);
    if (previous > 0) participantLastAudibleVolumes.set(identity, previous);
    return setParticipantVolume(identity,
      previous > 0 ? 0 : participantLastAudibleVolumes.get(identity) ?? 1);
  }

  function participantMediaVolume(identity: string, kind: MediaKind) {
    return mediaVolumes[kind].get(identity) ?? 1;
  }

  function setParticipantMediaVolume(identity: string, kind: MediaKind, value: number) {
    const current = normalizeAudioVolume(value, SHARE_VOLUME_MAX, PARTICIPANT_SHARE_VOLUME_STEP);
    if (current === participantMediaVolume(identity, kind)) return false;
    mediaVolumes[kind].set(identity, current);
    if (current > 0) lastAudibleMediaVolumes[kind].set(identity, current);
    scheduleSave();
    return true;
  }

  function toggleParticipantMediaVolume(identity: string, kind: MediaKind) {
    setParticipantMediaVolume(identity, kind, participantMediaVolume(identity, kind) > 0
      ? 0 : lastAudibleMediaVolumes[kind].get(identity) || 1);
  }

  function setInputGain(value: number) {
    const next = normalizeAudioVolume(value);
    if (next === inputGain.value) return false;
    inputGain.value = next;
    scheduleSave();
    return true;
  }

  function setInputDeviceId(value: string) {
    if (inputDeviceId.value === value) return;
    inputDeviceId.value = value;
    scheduleSave();
  }

  function setOutputDeviceId(value: string) {
    if (outputDeviceId.value === value) return;
    outputDeviceId.value = value;
    scheduleSave();
  }

  function setOutputVolume(value: number) {
    const next = normalizeAudioVolume(value);
    if (next === outputVolume.value) return false;
    outputVolume.value = next;
    scheduleSave();
    return true;
  }

  function setMediaVolume(kind: 'music' | 'background' | 'focused', value: number) {
    const volume = { music: musicVolume, background: backgroundMediaVolume, focused: focusedShareVolume }[kind];
    const next = normalizeMediaVolume(value, volume.value);
    if (next === volume.value) return;
    volume.value = next;
    scheduleSave();
  }

  function setFocusedMediaBackground(value: FocusedMediaBackground) {
    if (value === focusedMediaBackground.value) return;
    focusedMediaBackground.value = value;
    scheduleSave();
  }

  function setSmartProcessing(enabled: boolean) {
    if (smartOptions.value.every(option => option === enabled)) return;
    processing.noiseSuppression = enabled;
    processing.autoGainControl = enabled;
    processing.voiceEnhancement = enabled;
    scheduleSave();
  }

  function setEchoCancellation(enabled: boolean) {
    if (processing.echoCancellation === enabled) return;
    processing.echoCancellation = enabled;
    scheduleSave();
  }

  function setVoiceVolumeBalance(enabled: boolean) {
    if (voiceVolumeBalance.value === enabled) return false;
    voiceVolumeBalance.value = enabled;
    scheduleSave();
    return true;
  }

  onScopeDispose(saveNow);

  return {
    persistenceError,
    retrySave: saveNow,
    inputDeviceId,
    setInputDeviceId,
    outputDeviceId,
    setOutputDeviceId,
    inputGain,
    outputVolume,
    musicVolume,
    backgroundMediaVolume,
    focusedShareVolume,
    focusedMediaBackground,
    voiceVolumeBalance,
    processing,
    processingEnabled,
    processingPartial,
    participantVolume,
    mutedParticipantIdentities,
    setParticipantVolume,
    toggleParticipantVolume,
    participantMediaVolume,
    setParticipantMediaVolume,
    toggleParticipantMediaVolume,
    setInputGain,
    setOutputVolume,
    setMediaVolume,
    setFocusedMediaBackground,
    setVoiceVolumeBalance,
    setSmartProcessing,
    setEchoCancellation,
  };
}
