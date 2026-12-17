import { onScopeDispose, reactive, ref } from 'vue';
import { loadAudioPreferences, normalizeAudioVolume, normalizeMediaVolume, PARTICIPANT_SHARE_VOLUME_STEP, saveAudioPreferences, SHARE_VOLUME_MAX,
  type AudioPreferences, type AudioProcessingSettings, type FocusedMediaBackground } from './audioPreferences';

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
  const backgroundMediaVolume = ref(stored.backgroundMediaVolume);
  const focusedShareVolume = ref(stored.focusedShareVolume);
  const focusedMediaBackground = ref(stored.focusedMediaBackground);
  const voiceVolumeBalance = ref(stored.voiceVolumeBalance);
  const directVoice = ref(stored.directVoice);
  const lowLatency = ref(stored.lowLatency);
  const processing = reactive<AudioProcessingSettings>({
    echoCancellation: stored.echoCancellation,
    noiseSuppression: stored.noiseSuppression,
    autoGainControl: stored.autoGainControl,
    voiceEnhancement: stored.voiceEnhancement,
  });
  const participantVolumes = reactive(new Map(Object.entries(stored.participantVolumes)));
  const participantLastAudibleVolumes = new Map(Object.entries(stored.participantLastAudibleVolumes));
  const participantShareVolumes = reactive(new Map(Object.entries(stored.participantShareVolumes)));
  const participantLastAudibleShareVolumes = new Map(Object.entries(stored.participantLastAudibleShareVolumes));
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;

  function snapshot(): AudioPreferences {
    return {
      inputDeviceId: inputDeviceId.value,
      outputDeviceId: outputDeviceId.value,
      inputGain: inputGain.value,
      outputVolume: outputVolume.value,
      backgroundMediaVolume: backgroundMediaVolume.value,
      focusedShareVolume: focusedShareVolume.value,
      focusedMediaBackground: focusedMediaBackground.value,
      voiceVolumeBalance: voiceVolumeBalance.value,
      directVoice: directVoice.value,
      lowLatency: lowLatency.value,
      ...processing,
      participantVolumes: Object.fromEntries(participantVolumes),
      participantLastAudibleVolumes: Object.fromEntries(participantLastAudibleVolumes),
      participantShareVolumes: Object.fromEntries(participantShareVolumes),
      participantLastAudibleShareVolumes: Object.fromEntries(participantLastAudibleShareVolumes),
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

  function participantShareVolume(identity: string) {
    return participantShareVolumes.get(identity) ?? 1;
  }

  function setParticipantShareVolume(identity: string, value: number) {
    const current = normalizeAudioVolume(value, SHARE_VOLUME_MAX, PARTICIPANT_SHARE_VOLUME_STEP);
    if (current === participantShareVolume(identity)) return false;
    participantShareVolumes.set(identity, current);
    if (current > 0) participantLastAudibleShareVolumes.set(identity, current);
    scheduleSave();
    return true;
  }

  function toggleParticipantShareVolume(identity: string) {
    setParticipantShareVolume(identity, participantShareVolume(identity) > 0
      ? 0 : participantLastAudibleShareVolumes.get(identity) || 1);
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

  function setMediaVolume(kind: 'background' | 'focused', value: number) {
    const volume = kind === 'background' ? backgroundMediaVolume : focusedShareVolume;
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

  function setProcessing(settings: AudioProcessingSettings) {
    if (processing.echoCancellation === settings.echoCancellation
      && processing.noiseSuppression === settings.noiseSuppression
      && processing.autoGainControl === settings.autoGainControl
      && processing.voiceEnhancement === settings.voiceEnhancement) return false;
    Object.assign(processing, settings);
    scheduleSave();
    return true;
  }

  function setVoiceVolumeBalance(enabled: boolean) {
    if (voiceVolumeBalance.value === enabled) return false;
    voiceVolumeBalance.value = enabled;
    scheduleSave();
    return true;
  }

  function setDirectVoice(enabled: boolean) {
    if (directVoice.value === enabled) return;
    directVoice.value = enabled;
    // 直接保存授权和撤回，不等待音量滑块的合并写入。
    dirty = true;
    saveNow();
  }

  function setLowLatency(enabled: boolean) {
    if (lowLatency.value === enabled) return;
    lowLatency.value = enabled;
    scheduleSave();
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
    backgroundMediaVolume,
    focusedShareVolume,
    focusedMediaBackground,
    voiceVolumeBalance,
    directVoice,
    setDirectVoice,
    lowLatency,
    setLowLatency,
    processing,
    participantVolume,
    mutedParticipantIdentities,
    setParticipantVolume,
    toggleParticipantVolume,
    participantShareVolume,
    setParticipantShareVolume,
    toggleParticipantShareVolume,
    setInputGain,
    setOutputVolume,
    setMediaVolume,
    setFocusedMediaBackground,
    setVoiceVolumeBalance,
    setProcessing,
  };
}
