<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { AUDIO_VOLUME_MAX, AUDIO_VOLUME_STEP, normalizeAudioVolume } from '../rtc/audioPreferences';

const props = withDefaults(defineProps<{ volume: number; label: string; max?: number; step?: number; sliderLabel?: string }>(),
  { max: AUDIO_VOLUME_MAX, step: AUDIO_VOLUME_STEP });
const emit = defineEmits<{ toggle: []; change: [volume: number]; activate: [] }>();
const dragging = ref(false);
let gesture: { id: number; x: number; y: number; initial: number } | undefined;
let suppressClick = false;
let wheelPixels = 0;
let touchHold: ReturnType<typeof setTimeout> | undefined;
let held = false;
onBeforeUnmount(() => clearTimeout(touchHold));

function change(value: number) {
  const next = normalizeAudioVolume(value, props.max, props.step);
  if (next !== props.volume) emit('change', next);
}

function wheel(event: WheelEvent) {
  if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  event.preventDefault();
  event.stopPropagation();
  emit('activate');
  if (gesture) return;
  const delta = event.deltaMode === 0 ? event.deltaY : Math.sign(event.deltaY) * 24;
  if (Math.sign(delta) !== Math.sign(wheelPixels)) wheelPixels = 0;
  wheelPixels += delta;
  if (Math.abs(wheelPixels) >= 24) {
    change(props.volume - Math.sign(wheelPixels) * AUDIO_VOLUME_STEP);
    wheelPixels = 0;
  }
}

function begin(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || gesture) return;
  suppressClick = false;
  held = false;
  gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, initial: props.volume };
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  if (event.pointerType === 'touch') touchHold = setTimeout(() => { held = true; emit('activate'); }, 360);
}

function move(event: PointerEvent) {
  if (!gesture || event.pointerId !== gesture.id) return;
  const upward = gesture.y - event.clientY;
  if (!dragging.value && Math.hypot(event.clientX - gesture.x, upward) < 3) return;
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

function stepVolume(delta: number) {
  emit('activate');
  change(props.volume + delta);
}
</script>

<template>
  <span v-if="sliderLabel" class="inline-volume" @wheel="wheel" @pointerleave="wheelPixels = 0">
    <button type="button" :aria-label="label" :aria-pressed="volume === 0" @click.stop="emit('toggle')">
      <slot />
    </button>
    <input class="inline-volume-slider volume-track" type="range" min="0" :max="max" :step="step" :value="volume"
      :aria-label="sliderLabel" :aria-valuetext="Math.round(volume * 100) + '%'"
      @input="change(($event.target as HTMLInputElement).valueAsNumber)" />
  </span>
  <button v-else type="button" class="participant-state participant-state-button volume-button"
    :class="{ 'is-off': volume === 0, 'is-dragging': dragging }" :aria-label="label"
    :aria-pressed="volume === 0" :aria-description="`当前音量 ${Math.round(volume * 100)}%`"
    @pointerenter="$event.pointerType !== 'touch' && emit('activate')"
    @focus="($event.currentTarget as HTMLElement).matches(':focus-visible') && emit('activate')"
    @pointerdown="begin" @pointermove="move" @pointerup="finish" @pointercancel="finish" @lostpointercapture="finish"
    @pointerleave="wheelPixels = 0" @click.stop="click" @contextmenu.prevent @wheel="wheel"
    @keydown.up.prevent="stepVolume(AUDIO_VOLUME_STEP)" @keydown.down.prevent="stepVolume(-AUDIO_VOLUME_STEP)">
    <slot />
  </button>
</template>

<style scoped>
.inline-volume { position: relative; display: inline-flex; align-items: center; }
.inline-volume > button { display: grid; place-items: center; }
.inline-volume-slider { position: absolute; right: 100%; inset-block: 0; width: var(--view-volume-width, 84px); margin: auto 0; padding: 0 5px; opacity: 0; pointer-events: none; transform: scaleX(.85); transform-origin: right center; }
.inline-volume:is(:hover, :has(:focus-visible, :active)) .inline-volume-slider { opacity: 1; transform: none; pointer-events: auto; }
@media (hover: none) { .inline-volume-slider { opacity: 1; transform: none; pointer-events: auto; } }
@media (prefers-reduced-motion: no-preference) { .inline-volume-slider { transition: opacity var(--motion-surface-duration) ease, transform var(--motion-surface-duration) var(--motion-ease); } }
.volume-button { position: relative; width: 24px; height: 32px; margin: -6px -2px; touch-action: none; user-select: none; }
</style>
