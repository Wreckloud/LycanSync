<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue';
import type { TrackPublication } from 'livekit-client';
import { applicationAudioName, type ApplicationAudioSource } from '../rtc/applicationAudio';
import AccompanimentBadge from './AccompanimentBadge.vue';
import AccompanimentPicker from './AccompanimentPicker.vue';
import AccompanimentSpectrum from './AccompanimentSpectrum.vue';
import { accompanimentIcons } from './accompanimentSources';

const props = defineProps<{
  local: boolean; screen: boolean; visible: boolean; revision: number; publication?: TrackPublication;
  source?: ApplicationAudioSource | null; context?: AudioContext | null; busy?: boolean;
  start: (source: ApplicationAudioSource) => Promise<boolean>; stop: () => Promise<void>;
}>();
const emit = defineEmits<{ notice: [message: string] }>();
const bridge = window.lycanDesktop;
const sharing = computed(() => props.local ? props.source?.application : applicationAudioName(props.publication));
const track = computed(() => {
  void props.revision;
  return props.publication?.track?.mediaStreamTrack;
});
const anchor = shallowRef<HTMLElement>();
const menuBody = shallowRef<HTMLElement>();

function close(restore: boolean) {
  if (restore) anchor.value?.focus({ preventScroll: true });
  anchor.value = undefined;
}

function activate(event: MouseEvent) {
  if (!props.local || props.busy || !bridge?.listApplicationAudioSources) return;
  if (anchor.value) close(true);
  else {
    const trigger = event.currentTarget as HTMLElement;
    menuBody.value = trigger.ownerDocument.body;
    anchor.value = trigger;
  }
}

watch(() => props.visible, visible => { if (!visible) close(false); });
</script>

<template>
  <AccompanimentSpectrum v-if="visible && !screen" :track="sharing ? track : undefined" :context="context" />
  <AccompanimentBadge v-if="sharing || (local && bridge?.listApplicationAudioSources)" :local="local"
    :sharing="sharing" :icon="sharing && accompanimentIcons[sharing]" :busy="local && busy" :open="!!anchor" @activate="activate" />
  <Teleport v-if="menuBody" :to="menuBody">
    <Transition name="surface-panel">
      <AccompanimentPicker v-if="anchor" :anchor="anchor" :source="source" :busy="busy" :start="start" :stop="stop"
        @close="close" @notice="emit('notice', $event)" />
    </Transition>
  </Teleport>
</template>
