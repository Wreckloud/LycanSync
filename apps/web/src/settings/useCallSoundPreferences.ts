import { ref } from 'vue';
import { builtInPresets, bundledSounds, mapEvents, type CallSoundEvent, type EventMap } from './callSoundCatalog';

export { CALL_SOUND_EVENTS, type CallSoundEvent } from './callSoundCatalog';
export const DEFAULT_CALL_SOUND_VOLUME = 1;

interface SoundPreset {
  id: string;
  name: string;
  sounds: EventMap<string>;
  enabled: EventMap<boolean>;
  custom: boolean;
}

function readSwitches(values: Partial<EventMap<boolean>>, legacy = false) {
  return mapEvents(({ id }) => {
    const value = values[id];
    // 早期版本没有收听提示，缺少的两项按默认开启。
    if (legacy && id.startsWith('listening') && value === undefined) return true;
    if (typeof value !== 'boolean') throw new Error('invalid sound switch');
    return value;
  });
}

export function useCallSoundPreferences(userId: string, storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage) {
  const volume = ref(DEFAULT_CALL_SOUND_VOLUME);
  const customEntrances = ref(true);
  const presets = ref<SoundPreset[]>(builtInPresets.map(preset => ({
    ...preset, enabled: mapEvents(() => true), custom: false,
  })));
  const current = ref(presets.value[0]);
  const error = ref('');
  const key = `lycansync.call-sounds.v1.${userId}`;

  function nameTaken(name: string, except?: SoundPreset) {
    return presets.value.some(preset => preset !== except && preset.name === name.trim());
  }

  function restore(stored: string) {
    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed.volume !== 'number' || !Number.isFinite(parsed.volume) || parsed.volume < 0 || parsed.volume > 1
        || typeof parsed.customEntrances !== 'boolean') throw new Error('invalid sound preferences');
    current.value.enabled = readSwitches(parsed.enabled, true);
    volume.value = parsed.volume;
    customEntrances.value = parsed.customEntrances;
    for (const preset of presets.value.slice(1)) {
      if (parsed.switches?.[preset.id]) preset.enabled = readSwitches(parsed.switches[preset.id]);
    }
    for (const item of parsed.custom ?? []) {
      // 内置配置改名后，旧的同名自建配置仍按独立 ID 恢复。
      if (typeof item.name !== 'string' || !item.name.trim() || presets.value.some(preset => preset.custom && preset.name === item.name)
          || typeof item.id !== 'string' || !item.id.startsWith('custom-') || presets.value.some(preset => preset.id === item.id))
        throw new Error('invalid sound preset');
      const sounds = mapEvents(({ id }) => {
        const file = item.sounds[id];
        if (typeof file !== 'string' || !(bundledSounds.has(file) || file.startsWith('local:'))) throw new Error('invalid sound');
        return file;
      });
      presets.value.push({ id: item.id, name: item.name, sounds, enabled: readSwitches(item.enabled), custom: true });
    }
    if (parsed.selected) {
      const selected = presets.value.find(preset => preset.id === parsed.selected);
      if (!selected) throw new Error('unknown sound preset');
      current.value = selected;
    }
  }

  try {
    const stored = storage.getItem(key);
    if (stored !== null) restore(stored);
  } catch { error.value = `无法读取部分提示音设置，暂用 ${presets.value[0].name}。`; }

  function save() {
    // 旧字段始终对应原来的默认方案，切换时不覆盖它的开关。
    const switches = Object.fromEntries(presets.value.filter(preset => !preset.custom && preset.id !== 'default')
      .map(preset => [preset.id, preset.enabled]));
    try {
      storage.setItem(key, JSON.stringify({
        volume: volume.value, customEntrances: customEntrances.value, enabled: presets.value[0].enabled,
        selected: current.value.id, switches, custom: presets.value.filter(preset => preset.custom),
      }));
      error.value = '';
    } catch { error.value = '本次提示音设置已生效，但未能保存。'; }
  }

  function selectPreset(id: string) {
    const preset = presets.value.find(item => item.id === id);
    if (!preset) return;
    current.value = preset;
    save();
  }
  function createPreset(name: string, copyCurrent: boolean) {
    if (!name.trim() || nameTaken(name)) return;
    const base = copyCurrent ? current.value : presets.value[0];
    const id = 'custom-' + crypto.randomUUID();
    presets.value.push({ id, name: name.trim(), enabled: { ...base.enabled }, sounds: { ...base.sounds }, custom: true });
    selectPreset(id);
  }
  function renamePreset(name: string) {
    if (!current.value.custom || !name.trim() || nameTaken(name, current.value)) return;
    current.value.name = name.trim();
    save();
  }
  function deletePreset() {
    if (!current.value.custom) return;
    presets.value = presets.value.filter(preset => preset !== current.value);
    selectPreset('default');
  }
  function setSound(event: CallSoundEvent, file: string) {
    if (!current.value.custom || !(bundledSounds.has(file) || file.startsWith('local:'))) return;
    current.value.sounds[event] = file;
    save();
  }
  function setVolume(value: number) {
    if (!Number.isFinite(value)) return;
    volume.value = Math.max(0, Math.min(1, value));
    save();
  }
  function setEnabled(event: CallSoundEvent, value: boolean) { current.value.enabled[event] = value; save(); }
  function setCustomEntrances(value: boolean) { customEntrances.value = value; save(); }
  return {
    userId, volume, get enabled() { return current.value.enabled; }, customEntrances, error, setVolume, setEnabled, setCustomEntrances,
    presets, current, nameTaken, selectPreset, createPreset, renamePreset, deletePreset, setSound,
  };
}
