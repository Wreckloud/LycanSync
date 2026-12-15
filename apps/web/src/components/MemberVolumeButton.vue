<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { createVolumeWheel } from './volumeWheel';
import { AUDIO_VOLUME_MAX, AUDIO_VOLUME_STEP, normalizeAudioVolume } from '../rtc/audioPreferences';

const props = withDefaults(defineProps<{ volume: number; label: string; max?: number; step?: number; wheelEnabled?: boolean }>(),
  { max: AUDIO_VOLUME_MAX, step: AUDIO_VOLUME_STEP, wheelEnabled: true });
const emit = defineEmits<{ toggle: []; change: [volume: number]; activate: []; hover: [] }>();
const dragging = ref(false);
let gesture: { id: number; x: number; y: number; initial: number } | undefined;
let suppressClick = false;
const scroll = createVolumeWheel();
let touchHold: ReturnType<typeof setTimeout> | undefined;
let held = false;
onBeforeUnmount(() => clearTimeout(touchHold));

function change(value: number) {
  const next = normalizeAudioVolume(value, props.max, props.step);
  if (next !== props.volume) emit('change', next);
}

function wheel(event: WheelEvent) {
  if (gesture) return;
  if (!props.wheelEnabled) {
    // 列表滚动途中经过按钮时，让滚轮继续交给列表。
    if ((event.currentTarget as HTMLElement).matches(':hover')) emit('hover');
    return;
  }
  const direction = scroll.step(event);
  if (direction) change(props.volume + direction * props.step);
}

function begin(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || gesture) return;
  if (event.pointerType !== 'touch') emit('activate');
  suppressClick = false;
  held = false;
  gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, initial: props.volume };
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  if (event.pointerType === 'touch') touchHold = setTimeout(() => { held = true; emit('activate'); }, 360);
}

function move(event: PointerEvent) {
  if (!gesture || event.pointerId !== gesture.id) return;
  const upward = gesture.y - event.clientY;
  if (!dragging.value && Math.hypot(event.clientX - gesture.x, upward) < 5) return;
  clearTimeout(touchHold);
  emit('activate');
  dragging.value = true;
  // 在屏幕边缘也能用剩余行程调到端点。
  const viewport = (event.currentTarget as HTMLElement).ownerDocument.documentElement;
  const available = upward > 0 ? gesture.y : viewport.clientHeight - gesture.y - 1;
  const range = upward > 0 ? props.max - gesture.initial : gesture.initial;
  const distance = Math.max(1, Math.min(available, 84 * range / props.max));
  change(gesture.initial + upward * range / distance);
}

function finish(event: PointerEvent) {
  if (event.pointerId !== gesture?.id) return;
  clearTimeout(touchHold);
  if (event.type === 'pointerup') move(event);
  suppressClick = held || dragging.value || event.type !== 'pointerup';
  dragging.value = false;
  gesture = undefined;
}

function click(event: MouseEvent) {
  if (!suppressClick || event.detail === 0) emit('toggle');
  suppressClick = false;
}

function stepVolume(direction: 1 | -1) {
  emit('activate');
  change(props.volume + direction * props.step);
}
</script>

<template>
  <button type="button" class="participant-state participant-state-button volume-button"
    :class="{ 'is-off': volume === 0, 'is-dragging': dragging }" :aria-label="label"
    :aria-pressed="volume === 0" :aria-description="`当前音量 ${Math.round(volume * 100)}%`"
    @pointerenter="$event.pointerType !== 'touch' && emit('hover')"
    @focus="($event.currentTarget as HTMLElement).matches(':focus-visible') && emit('activate')"
    @pointerdown="begin" @pointermove="move" @pointerup="finish" @pointercancel="finish" @lostpointercapture="finish"
    @pointerleave="scroll.reset" @click.stop="click" @contextmenu.prevent @wheel="wheel"
    @keydown.up.prevent="stepVolume(1)" @keydown.down.prevent="stepVolume(-1)">
    <slot />
  </button>
</template>

<style scoped>
.volume-button { position: relative; width: 24px; height: 32px; margin: -6px -2px; touch-action: none; user-select: none; }
</style>
