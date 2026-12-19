<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { MicOff, Volume2, VolumeX } from '@lucide/vue';
import { AUDIO_VOLUME_MAX, AUDIO_VOLUME_STEP, PARTICIPANT_SHARE_VOLUME_STEP, SHARE_VOLUME_MAX, type MediaKind } from '../rtc/audioPreferences';
import MemberVolumeButton from './MemberVolumeButton.vue';
import VoiceLevelMic from './VoiceLevelMic.vue';
import { useOutsidePress } from './useOutsidePress';
import { createVolumeWheel } from './volumeWheel';

type Channel = MediaKind | 'voice';
const props = defineProps<{
  name: string;
  media?: { kind: MediaKind; volume: number };
  voice?: { volume: number; label: string; speaking: boolean };
}>();
const emit = defineEmits<{
  toggleMedia: [kind: MediaKind];
  toggleVoice: [];
  changeMedia: [volume: number, kind: MediaKind];
  changeVoice: [volume: number];
}>();
const ranges = {
  share: { max: SHARE_VOLUME_MAX, step: PARTICIPANT_SHARE_VOLUME_STEP, name: '媒体' },
  music: { max: SHARE_VOLUME_MAX, step: PARTICIPANT_SHARE_VOLUME_STEP, name: '伴奏' },
  voice: { max: AUDIO_VOLUME_MAX, step: AUDIO_VOLUME_STEP, name: '语音' },
};
const channels = computed(() => [
  ...(props.media ? [{ channel: props.media.kind, volume: props.media.volume,
    label: (props.media.volume === 0 ? '恢复' : '静音') + (props.media.kind === 'music' ? '这路伴奏' : '这路共享声音') }] : []),
  ...(props.voice ? [{ channel: 'voice' as const, ...props.voice }] : []),
]);
const active = ref<Channel>();
const animatedVolume = ref<Channel>();
const controls = ref<HTMLElement | null>(null);
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let hoverTimer: ReturnType<typeof setTimeout> | undefined;
let sliderPointer: number | undefined;
let restoringFocus = false;
const sliderWheel = createVolumeWheel();

function cancelHover() { clearTimeout(hoverTimer); }

function queueHover(channel: Channel) {
  cancelHover();
  if (active.value !== channel && sliderPointer === undefined) {
    hoverTimer = setTimeout(() => {
      if (channels.value.some(item => item.channel === channel)) open(channel);
    }, 250);
  }
}

function open(channel: Channel) {
  cancelHover();
  clearTimeout(closeTimer);
  if (sliderPointer !== undefined || restoringFocus) return;
  if (active.value !== channel) {
    sliderWheel.reset();
    animatedVolume.value = undefined;
  }
  active.value = channel;
}

function close() {
  cancelHover();
  clearTimeout(closeTimer);
  sliderPointer = undefined;
  active.value = undefined;
  animatedVolume.value = undefined;
}

function closeSoon() {
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => {
    if (sliderPointer === undefined && !controls.value?.matches(':hover, :has(:focus-visible)')) close();
  }, 150);
}

function keepOpen() { clearTimeout(closeTimer); }

function beginSlider(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0) return;
  clearTimeout(closeTimer);
  sliderPointer = event.pointerId;
  (event.currentTarget as HTMLInputElement).setPointerCapture(event.pointerId);
}

function finishSlider(event: PointerEvent) {
  if (event.pointerId !== sliderPointer) return;
  sliderPointer = undefined;
  closeSoon();
}

function closeWithKeyboard(event: KeyboardEvent) {
  cancelHover();
  if (!active.value) return;
  event.stopPropagation();
  restoringFocus = true;
  controls.value?.querySelector<HTMLElement>('.is-volume-anchor button')?.focus();
  restoringFocus = false;
  close();
}

function setVolume(channel: Channel, volume: number) {
  animatedVolume.value = undefined;
  if (channel === 'voice') emit('changeVoice', volume);
  else emit('changeMedia', volume, channel);
}

function toggleVolume(channel: Channel) {
  animatedVolume.value = channel;
  if (channel === 'voice') emit('toggleVoice');
  else emit('toggleMedia', channel);
}

function wheel(channel: Channel, volume: number, event: WheelEvent) {
  if (sliderPointer !== undefined) return;
  const direction = sliderWheel.step(event);
  if (direction) setVolume(channel, volume + direction * ranges[channel].step);
}

watch(channels, available => { if (active.value && !available.some(item => item.channel === active.value)) close(); });
useOutsidePress(() => active.value ? controls.value : null, close);
onBeforeUnmount(() => { cancelHover(); clearTimeout(closeTimer); });
</script>

<template>
  <span ref="controls" class="member-audio-controls" @pointerenter="keepOpen" @pointerleave="closeSoon"
    @focusout="closeSoon" @keydown.esc="closeWithKeyboard">
    <span v-for="{ channel, volume, label } in channels" :key="channel" class="member-volume-anchor" :class="{ 'is-volume-anchor': active === channel }">
      <MemberVolumeButton class="member-volume-trigger" :max="ranges[channel].max" :step="ranges[channel].step" :volume="volume"
        :label="label" :wheel-enabled="active === channel"
        @hover="queueHover(channel)" @pointerleave="cancelHover"
        @activate="open(channel)" @toggle="toggleVolume(channel)" @change="setVolume(channel, $event)">
        <span class="member-volume-icon" :class="{ 'is-muted': volume === 0 }" aria-hidden="true">
          <span class="member-volume-icon-on">
            <VoiceLevelMic v-if="channel === 'voice'" :size="14" :level="voice?.speaking ? 1 : 0" :steps="1" /><Volume2 v-else :size="14" />
          </span>
          <span class="member-volume-icon-off">
            <MicOff v-if="channel === 'voice'" :size="14" /><VolumeX v-else :size="14" />
          </span>
        </span>
      </MemberVolumeButton>
      <Transition name="volume-rail">
        <span v-if="active === channel" class="volume-rail keep-hover-motion" @click.stop>
          <span class="volume-rail-surface keep-hover-motion">
            <span class="volume-rail-slider">
              <span class="volume-rail-track" aria-hidden="true" />
              <span class="volume-rail-thumb keep-hover-motion" :class="{ 'is-animated': animatedVolume === channel }" aria-hidden="true"
                :style="{ '--level': volume / ranges[channel].max }" />
              <input class="volume-track volume-rail-input" type="range" min="0"
                :max="ranges[channel].max" :step="ranges[channel].step" :value="volume"
                :aria-label="name + '的' + ranges[channel].name + '音量'" aria-orientation="vertical"
                :aria-valuetext="Math.round(volume * 100) + '%'"
                @pointerdown="beginSlider" @lostpointercapture="finishSlider" @wheel="wheel(channel, volume, $event)"
                @pointerleave="sliderWheel.reset"
                @input="setVolume(channel, ($event.target as HTMLInputElement).valueAsNumber)" />
            </span>
          </span>
        </span>
      </Transition>
    </span>
  </span>
</template>

<style scoped>
.member-audio-controls { display: inline-flex; gap: 6px; align-items: center; }
.member-audio-controls:has(.volume-rail) { position: relative; z-index: 4; }
.member-volume-anchor { position: relative; display: inline-flex; align-items: center; flex: none; }
.member-volume-trigger { z-index: 2; }
.member-volume-trigger:focus-visible { outline: 1px solid var(--accent); outline-offset: 2px; }
.member-volume-icon { display: grid; place-items: center; width: 14px; height: 14px; }
.member-volume-icon > span { display: grid; place-items: center; grid-area: 1 / 1; }
.member-volume-icon-off, .member-volume-icon.is-muted .member-volume-icon-on { opacity: 0; }
.member-volume-icon.is-muted .member-volume-icon-off { opacity: 1; }
.volume-rail {
  position: absolute; z-index: 1; bottom: calc(50% - 12px); left: 50%; translate: -50% 0;
  width: 24px; height: 78px;
}
.volume-rail-surface {
  position: relative; display: block; width: 100%; height: 100%; overflow: hidden;
  border: 1px solid var(--border); border-radius: 5px; background: var(--panel-raised);
}
.volume-rail-slider { position: absolute; inset: 7px 0 25px; }
.volume-rail-slider:has(:focus-visible) { outline: 1px solid var(--accent); outline-offset: -1px; border-radius: 4px; }
.volume-rail-track {
  position: absolute; inset-block: 0; left: 50%; translate: -50% 0;
  width: 3px; border-radius: 2px; background: var(--muted);
}
.volume-rail-thumb {
  position: absolute; inset-inline: 0; top: calc(4.5px + (100% - 9px) * (1 - var(--level))); translate: 0 -50%;
  height: 9px; background: radial-gradient(circle at center, var(--text) 4px, transparent 4.5px);
}
.volume-rail-input {
  position: absolute; inset: 0; width: 100%; height: 100%; margin: 0;
  opacity: 0; writing-mode: vertical-lr; direction: rtl; touch-action: none;
}
.volume-rail-input::-webkit-slider-runnable-track { height: 100%; width: 3px; }
.volume-rail-input::-webkit-slider-thumb { margin: 0; margin-block-start: -3px; }
.volume-rail-input::-moz-range-thumb { width: 9px; height: 9px; border: 0; }
.volume-rail-leave-active { pointer-events: none; }
@media (prefers-reduced-motion: no-preference) {
  .member-volume-icon > span { transition: opacity var(--motion-expand-duration) ease; }
  .volume-rail-thumb.is-animated { transition: top var(--motion-expand-duration) var(--motion-ease); }
  .volume-rail-enter-active, .volume-rail-leave-active { transition: opacity var(--motion-expand-duration) ease; }
  .volume-rail-enter-from, .volume-rail-leave-to { opacity: 0; }
  .volume-rail-enter-active .volume-rail-surface, .volume-rail-leave-active .volume-rail-surface {
    transition: clip-path var(--motion-expand-duration) var(--motion-ease);
  }
  .volume-rail-enter-from .volume-rail-surface, .volume-rail-leave-to .volume-rail-surface {
    clip-path: inset(calc(100% - 24px) 0 0);
  }
  .volume-rail-enter-to .volume-rail-surface, .volume-rail-leave-from .volume-rail-surface { clip-path: inset(0); }
}
</style>
