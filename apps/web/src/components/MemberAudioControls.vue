<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { MicOff, Volume2, VolumeX } from '@lucide/vue';
import { AUDIO_VOLUME_MAX, AUDIO_VOLUME_STEP, SHARE_VOLUME_MAX } from '../rtc/audioPreferences';
import MemberVolumeButton from './MemberVolumeButton.vue';
import VoiceLevelMic from './VoiceLevelMic.vue';

type Channel = 'media' | 'voice';
const props = defineProps<{ name: string; shareAudio: boolean; shareVolume: number; voiceVolume: number; voiceLabel: string; speaking: boolean }>();
const emit = defineEmits<{ toggleMedia: []; toggleVoice: []; changeMedia: [volume: number]; changeVoice: [volume: number] }>();
const active = ref<Channel>('voice');
const expanded = ref(false);
const controls = ref<HTMLElement | null>(null);
const sliderVolume = computed(() => active.value === 'voice' ? props.voiceVolume : props.shareVolume);
const volumeText = computed(() => `${Math.round(sliderVolume.value * 100)}%`);
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let sliderDragging = false;
let restoringFocus = false;

function open(channel: Channel) {
  clearTimeout(closeTimer);
  if (sliderDragging || restoringFocus) return;
  active.value = channel;
  expanded.value = true;
}

function close() {
  clearTimeout(closeTimer);
  sliderDragging = false;
  expanded.value = false;
}

function closeSoon() {
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => {
    if (!sliderDragging && !controls.value?.matches(':hover, :has(:focus-visible)')) close();
  }, 100);
}

function leaveSlider() {
  sliderDragging = false;
  closeSoon();
}

function beginSlider(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0) return;
  sliderDragging = true;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}

function keepOpen() { clearTimeout(closeTimer); }

function closeWithKeyboard(event: KeyboardEvent) {
  if (!expanded.value) return;
  event.stopPropagation();
  restoringFocus = true;
  controls.value?.querySelector<HTMLElement>('.is-volume-anchor')?.focus();
  restoringFocus = false;
  close();
}

function setSliderVolume(volume: number) {
  if (active.value === 'voice') emit('changeVoice', volume);
  else emit('changeMedia', volume);
}

function wheel(event: WheelEvent) {
  if (sliderDragging || event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  event.preventDefault();
  event.stopPropagation();
  setSliderVolume(sliderVolume.value - Math.sign(event.deltaY) * AUDIO_VOLUME_STEP);
}

watch(() => props.shareAudio, available => { if (!available && active.value === 'media') close(); });
watch(expanded, (openNow, _, onCleanup) => {
  const element = controls.value;
  if (!openNow || !element) return;
  const closeOutside = (event: PointerEvent) => { if (!event.composedPath().includes(element)) close(); };
  element.ownerDocument.addEventListener('pointerdown', closeOutside, true);
  onCleanup(() => element.ownerDocument.removeEventListener('pointerdown', closeOutside, true));
});
onBeforeUnmount(() => clearTimeout(closeTimer));
</script>

<template>
  <span ref="controls" class="member-audio-controls" @pointerenter="keepOpen" @pointerleave="closeSoon"
    @focusout="closeSoon" @keydown.esc="closeWithKeyboard">
    <MemberVolumeButton v-if="shareAudio" :class="{ 'is-volume-anchor': active === 'media' }" :max="SHARE_VOLUME_MAX"
      :volume="shareVolume" :label="shareVolume === 0 ? '恢复这路共享声音' : '静音这路共享声音'"
      @activate="open('media')" @toggle="emit('toggleMedia')" @change="emit('changeMedia', $event)">
      <VolumeX v-if="shareVolume === 0" :size="14" /><Volume2 v-else :size="14" />
    </MemberVolumeButton>
    <MemberVolumeButton :class="{ 'is-volume-anchor': active === 'voice' }" :volume="voiceVolume" :label="voiceLabel"
      @activate="open('voice')" @toggle="emit('toggleVoice')" @change="emit('changeVoice', $event)">
      <VoiceLevelMic v-if="voiceVolume > 0" :size="14" :level="speaking ? 1 : 0" :steps="1" /><MicOff v-else :size="14" />
    </MemberVolumeButton>
    <span class="member-volume-slider" :class="{ 'is-open': expanded, 'is-voice': active === 'voice' }"
      :aria-hidden="!expanded" :inert="!expanded" @wheel="wheel" @click.stop>
      <input class="volume-track" type="range" min="0" :max="active === 'voice' ? AUDIO_VOLUME_MAX : SHARE_VOLUME_MAX"
        :step="AUDIO_VOLUME_STEP" :value="sliderVolume" :aria-label="`${name}的${active === 'voice' ? '语音' : '媒体'}音量`"
        :aria-valuetext="volumeText" @input="setSliderVolume(($event.target as HTMLInputElement).valueAsNumber)"
        @pointerdown="beginSlider"
        @lostpointercapture="leaveSlider" />
      <output>{{ volumeText }}</output>
    </span>
  </span>
</template>

<style scoped>
.member-audio-controls { display: inline-flex; gap: 6px; align-items: center; }
.is-volume-anchor { position: relative; z-index: 2; }
.member-volume-slider {
  position: absolute; z-index: 1; inset-block-start: 50%; right: 32px; transform: translateY(-50%);
  display: flex; align-items: center; gap: 5px; width: min(116px, calc(100% - 40px)); height: 28px;
  padding: 0 26px 0 8px; overflow: hidden; border: 1px solid var(--border); border-radius: 5px;
  background: var(--panel-raised); font-size: 11px;
  opacity: 0; clip-path: inset(0 0 0 calc(100% - 24px)); pointer-events: none;
  transition: clip-path var(--motion-expand-duration) var(--motion-ease), opacity var(--motion-expand-duration) ease;
}
.member-volume-slider.is-voice { right: 6px; width: min(130px, calc(100% - 14px)); }
.member-volume-slider.is-open { clip-path: inset(0); opacity: 1; pointer-events: auto; }
.member-volume-slider input { flex: 1; min-width: 0; margin: 0; }
.member-volume-slider input:focus-visible { outline: 1px solid var(--accent); outline-offset: -1px; border-radius: 4px; }
.member-volume-slider output { flex: 0 0 calc(3ch + 1em); min-width: 0; white-space: nowrap; text-align: right; color: var(--muted); font-variant-numeric: tabular-nums; }
</style>
