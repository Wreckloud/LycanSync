<script setup lang="ts">
import { ref, watch } from 'vue';
import { ChevronRight } from '@lucide/vue';
import { importLocalSound, listLocalSounds, removeLocalSound } from '../../settings/localCallSounds';
import type { useCallSoundPreferences } from '../../settings/useCallSoundPreferences';
import InlineFeedback from '../InlineFeedback.vue';

const props = defineProps<{ preferences: ReturnType<typeof useCallSoundPreferences>; active: boolean; playing?: string }>();
const clips = defineModel<string[]>({ required: true });
const emit = defineEmits<{ preview: [file: string]; stop: [] }>();
const input = ref<HTMLInputElement>();
const open = ref(false);
const busy = ref(false);
const error = ref('');

watch(() => props.active, async active => {
  if (!active) { open.value = false; return; }
  error.value = '';
  try { clips.value = await listLocalSounds(props.preferences.userId); }
  catch { error.value = '无法读取本机音效库，请检查本机存储权限。'; }
}, { immediate: true });

async function add(event: Event) {
  const picker = event.target as HTMLInputElement;
  const file = picker.files?.[0];
  picker.value = '';
  if (!file) return;
  busy.value = true;
  error.value = '';
  try {
    await importLocalSound(props.preferences.userId, file);
    clips.value = [...clips.value, file.name];
    open.value = true;
  } catch (exception) {
    error.value = exception instanceof Error ? exception.message : '无法导入提示音。';
  } finally { busy.value = false; }
}

function usedBy(name: string) {
  return props.preferences.presets.value.find(preset => Object.values(preset.sounds).includes('local:' + name));
}

async function remove(name: string) {
  if (usedBy(name) || props.preferences.error.value) return;
  busy.value = true;
  error.value = '';
  emit('stop');
  try {
    await removeLocalSound(props.preferences.userId, name);
    clips.value = clips.value.filter(item => item !== name);
  } catch { error.value = '无法移除这段提示音。'; }
  finally { busy.value = false; }
}
</script>

<template>
  <div class="local-sounds" :class="{ open }">
    <button type="button" class="disclosure-trigger" :aria-expanded="open" @click="open = !open">
      <ChevronRight :size="12" aria-hidden="true" class="disclosure-arrow" :class="{ 'is-open': open }" />
      本机音效库（{{ clips.length }}）
    </button>
    <template v-if="open">
      <div class="settings-action-row">
        <small>仅自己可听，可在自建配置中选用。支持 MP3、OGG、WAV、WebM，最长 5 秒，最大 512 KB。</small>
        <input ref="input" aria-label="选择本机提示音" type="file" hidden accept="audio/mpeg,audio/ogg,audio/wav,audio/webm" @change="add" />
        <button type="button" :disabled="busy" @click="input?.click()">导入提示音</button>
      </div>
      <div v-for="name in clips" :key="name" class="settings-action-row">
        <div>{{ name }}<small v-if="usedBy(name)">「{{ usedBy(name)?.name }}」正在使用</small></div>
        <button v-if="playing === 'local:' + name" type="button" :aria-label="'停止试听' + name" @click="emit('stop')">停止</button>
        <button v-else type="button" :aria-label="'试听' + name" @click="emit('preview', 'local:' + name)">试听</button>
        <button type="button" :disabled="busy || !!usedBy(name) || !!preferences.error.value" :aria-label="'移除' + name" @click="remove(name)">移除</button>
      </div>
    </template>
    <InlineFeedback :message="error" />
  </div>
</template>

<style scoped>
.local-sounds { display: grid; gap: 8px; min-width: 0; }
.local-sounds.open { padding-bottom: 12px; border-bottom: 1px solid var(--border-soft); margin-bottom: 4px; }
.local-sounds .settings-action-row > div { flex: 1; overflow-wrap: anywhere; }
</style>
