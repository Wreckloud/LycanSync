<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, shallowRef } from 'vue';
import type { ApplicationAudioSource } from '../rtc/applicationAudio';
import AccompanimentSourceMenu from './AccompanimentSourceMenu.vue';
import { accompanimentIcons, commonAccompanimentSources } from './accompanimentSources';

const props = defineProps<{
  anchor?: HTMLElement; source?: ApplicationAudioSource | null; busy?: boolean;
  start: (source: ApplicationAudioSource) => Promise<boolean>; stop: () => Promise<void>;
}>();
const emit = defineEmits<{ close: [restoreFocus: boolean]; notice: [message: string] }>();
const bridge = window.lycanDesktop;
const choices = shallowRef<ApplicationAudioSource[]>([]);
const rows = computed(() => choices.value.map(source => ({
  ...source, common: commonAccompanimentSources.includes(source.application), icon: accompanimentIcons[source.application],
})).sort((a, b) => commonAccompanimentSources.indexOf(a.application) - commonAccompanimentSources.indexOf(b.application)));
const error = ref('');
const sourceError = ref('');
const loading = ref(true);
const choosing = ref(false);
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;

function reset() {
  generation++;
  clearTimeout(refreshTimer);
  loading.value = false;
  choosing.value = false;
}

async function refreshSources(request: number) {
  if (!bridge?.listApplicationAudioSources) return;
  try {
    if (!choosing.value && !(props.anchor?.ownerDocument ?? document).hidden) {
      const sources = await bridge.listApplicationAudioSources();
      if (generation !== request || choosing.value) return;
      choices.value = sources;
      sourceError.value = '';
    }
  } catch {
    if (generation === request && !choosing.value) {
      choices.value = [];
      sourceError.value = '无法读取伴奏来源。';
    }
  } finally {
    if (generation === request) {
      loading.value = false;
      refreshTimer = setTimeout(() => void refreshSources(request), 750);
    }
  }
}

onMounted(() => void refreshSources(generation));
onScopeDispose(reset);

function close(restoreFocus: boolean) {
  reset();
  emit('close', restoreFocus);
}

async function stopSharing() {
  close(true);
  try { await props.stop(); }
  catch { emit('notice', '停止伴奏时发生错误，请重新连接语音。'); }
}

async function choose(id: string) {
  const source = choices.value.find(entry => entry.id === id);
  if (!source || props.busy || loading.value || choosing.value) return;
  if (source.id === props.source?.id) { close(true); return; }
  const request = generation;
  let failureMessage = '当前伴奏未能停止，请稍后重试。';
  choosing.value = true;
  error.value = '';
  try {
    if (props.source) await props.stop();
    if (request !== generation) return;
    failureMessage = '伴奏未能开始，请重新选择来源。';
    const started = await props.start(source);
    if (request !== generation) return;
    if (started) close(true);
    else error.value = failureMessage;
  } catch {
    if (request === generation) error.value = failureMessage;
  } finally {
    if (request === generation) choosing.value = false;
  }
}
</script>

<template>
  <AccompanimentSourceMenu :anchor="anchor" :sources="rows" :error="error || sourceError"
    :busy="loading || choosing || busy" :sharing="!!source" @choose="choose" @close="close" @stop="stopSharing" />
</template>
