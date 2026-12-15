<script setup lang="ts">
import { defaultSounds, soundGroups, type CallSoundEvent } from '../../settings/callSoundCatalog';
import type { useCallSoundPreferences } from '../../settings/useCallSoundPreferences';

const props = defineProps<{
  events: readonly { id: CallSoundEvent; label: string; file: string }[];
  preferences: ReturnType<typeof useCallSoundPreferences>;
  localSounds: string[];
  playing: CallSoundEvent | { file: string } | null;
}>();
const { current } = props.preferences;
defineEmits<{ preview: [event: CallSoundEvent]; stop: [] }>();

function missingLocalFile(file: string) {
  return file.startsWith('local:') && !props.localSounds.includes(file.slice(6));
}
</script>

<template>
  <div class="settings-toggle-group">
    <div v-for="event in events" :key="event.id" class="settings-toggle call-sound-row">
      <span :class="{ playing: playing === event.id }">{{ event.label }}</span>
      <select v-if="current.custom" :aria-label="event.label + '音效'" :value="current.sounds[event.id]" @keydown.esc.stop
        @change="preferences.setSound(event.id, ($event.target as HTMLSelectElement).value)">
        <option v-if="missingLocalFile(current.sounds[event.id])" disabled :value="current.sounds[event.id]">文件缺失 · {{ current.sounds[event.id].slice(6) }}</option>
        <option :value="defaultSounds[event.id]">{{ event.file }}</option>
        <optgroup v-if="localSounds.length" label="本机音效库">
          <option v-for="name in localSounds" :key="name" :value="'local:' + name">{{ name }}</option>
        </optgroup>
        <optgroup v-for="group in soundGroups" :key="group.name" :label="group.name">
          <template v-for="clip in group.clips" :key="clip.file">
            <option v-if="clip.file !== defaultSounds[event.id]" :value="clip.file">{{ clip.label }}</option>
          </template>
        </optgroup>
      </select>
      <button v-if="playing === event.id" type="button" :aria-label="'停止试听' + event.label" @click="$emit('stop')">停止</button>
      <button v-else type="button" :aria-label="'试听' + event.label" @click="$emit('preview', event.id)">试听</button>
      <input type="checkbox" :aria-label="event.label" :checked="current.enabled[event.id]"
        @change="preferences.setEnabled(event.id, ($event.target as HTMLInputElement).checked)" />
    </div>
  </div>
</template>

<style scoped>
.call-sound-row { min-height: 32px; }
.call-sound-row span { flex: 1; font-weight: 500; }
.call-sound-row span.playing { color: var(--accent); }
.call-sound-row select { width: min(55%, 360px); text-overflow: ellipsis; }
@media (max-width: 760px) {
  .call-sound-row { gap: 6px; }
  .call-sound-row:has(select) { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; }
  .call-sound-row:has(select) span { grid-column: 1 / -1; }
  .call-sound-row select { width: 100%; }
}
</style>
