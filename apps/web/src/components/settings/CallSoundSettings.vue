<script setup lang="ts">
import { computed, onScopeDispose, ref, useId, watch } from 'vue';
import { ChevronRight } from '@lucide/vue';
import InlineFeedback from '../InlineFeedback.vue';
import ProjectAttribution from '../ProjectAttribution.vue';
import RangeValue from '../RangeValue.vue';
import ExpandSection from '../ExpandSection.vue';
import CallSoundRows from './CallSoundRows.vue';
import SoundPresetPicker from './SoundPresetPicker.vue';
import LocalSoundLibrary from './LocalSoundLibrary.vue';
import { CALL_SOUND_EVENTS, type CallSoundEvent, type useCallSoundPreferences } from '../../settings/useCallSoundPreferences';
import type { useCallSounds } from '../../rtc/useCallSounds';

const props = defineProps<{ active: boolean; preferences: ReturnType<typeof useCallSoundPreferences>; sounds: ReturnType<typeof useCallSounds> }>();
const emit = defineEmits<{ preview: [] }>();
const { current } = props.preferences;
const { previewing, previewError, stopPreview } = props.sounds;
const localSounds = ref<string[]>([]);
const moreSoundsOpen = ref(false);
const moreSoundsId = useId();
const commonSounds = CALL_SOUND_EVENTS.filter(event => ['participantJoined', 'participantLeft', 'microphoneOn', 'microphoneOff', 'listeningOn', 'listeningOff'].includes(event.id));
const moreSounds = CALL_SOUND_EVENTS.filter(event => !commonSounds.includes(event));

const playingLabel = computed(() => {
  const clip = previewing.value;
  if (clip && typeof clip !== 'string') return clip.file.slice(6);
  return CALL_SOUND_EVENTS.find(event => event.id === clip)?.label;
});
function preview(event?: CallSoundEvent | { file: string }) {
  emit('preview');
  void props.sounds.preview(event ?? [...commonSounds, ...moreSounds].map(item => item.id));
}

watch(() => props.active, active => { if (!active) { stopPreview(); moreSoundsOpen.value = false; } });
onScopeDispose(stopPreview);
</script>

<template>
  <section class="settings-block call-sound-settings">
    <h2>本机提示音</h2>
    <SoundPresetPicker :key="String(active)" :preferences="preferences" @edit="stopPreview">
      <button v-if="previewing" type="button" @click="stopPreview">停止试听</button>
      <button v-else type="button" @click="preview()">整套试听</button>
    </SoundPresetPicker>
    <small>{{ current.custom ? '修改自动保存在本机。每项可选内置音效或导入的文件。' : '切换即生效，仅自己可听。替换内置声音前，请先「另存为」。' }}</small>
    <InlineFeedback :message="preferences.error.value || previewError" />
    <div class="settings-range-row"><span><label for="settings-call-sound-volume">提示音音量</label><RangeValue :value="preferences.volume.value" :active="active" label="重置提示音音量" @reset="preferences.setVolume($event)">{{ Math.round(preferences.volume.value * 100) }}%</RangeValue></span>
      <input id="settings-call-sound-volume" type="range" min="0" max="100" step="1" aria-label="提示音音量" :value="Math.round(preferences.volume.value * 100)"
        @change="preferences.setVolume(Number(($event.target as HTMLInputElement).value) / 100)" />
    </div>
    <ProjectAttribution>
      默认音效 · <a href="https://github.com/nana-4/materia-sound-theme" title="查看音效存档（GitHub）" target="_blank" rel="noopener noreferrer">Google Material Design</a>
      （<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer">CC BY 4.0</a>）
      <span class="source">其他内置音效 · <a href="https://uisfx.com/" target="_blank" rel="noopener noreferrer">UI SFX</a> / Romain Simon
      （<a href="https://creativecommons.org/publicdomain/zero/1.0/" target="_blank" rel="noopener noreferrer">CC0</a>）</span>
    </ProjectAttribution>
  </section>
  <section class="settings-block call-sound-settings">
    <div class="settings-action-row">
      <h2>{{ current.custom ? '提示音设置' : '提示音开关' }}</h2>
      <small v-if="previewing" class="playing-label">正在试听 · {{ playingLabel }}</small>
    </div>
    <LocalSoundLibrary v-model="localSounds" :active="active" :preferences="preferences" @preview="preview({ file: $event })" @stop="stopPreview" />
    <div class="settings-toggle-group">
      <CallSoundRows :events="commonSounds" :preferences="preferences" :local-sounds="localSounds" :playing="previewing" @preview="preview" />
      <ExpandSection :open="moreSoundsOpen" :id="moreSoundsId">
        <CallSoundRows :events="moreSounds" :preferences="preferences" :local-sounds="localSounds" :playing="previewing" @preview="preview" />
      </ExpandSection>
      <button type="button" class="disclosure-trigger" :aria-expanded="moreSoundsOpen" :aria-controls="moreSoundsId" @click="moreSoundsOpen = !moreSoundsOpen">
        <ChevronRight :size="12" aria-hidden="true" class="disclosure-arrow" :class="{ 'is-open': moreSoundsOpen }" />
        {{ moreSoundsOpen ? '收起其他提示音' : `展开其他 ${moreSounds.length} 项提示音` }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.source { display: inline-block; }
.playing-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 60%; }
</style>
