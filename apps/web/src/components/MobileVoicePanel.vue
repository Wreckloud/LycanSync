<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from 'vue';
import { AudioLines, Mic, MicOff } from '@lucide/vue';
import type { AndroidVoiceMember } from '../androidChat';
import Avatar from './Avatar.vue';

defineProps<{
  members: AndroidVoiceMember[];
  name: (identity: string, fallback: string) => string;
  avatar: (identity: string) => string;
}>();

const strip = ref<HTMLElement>();
const cardsHeight = ref(0);
const folded = ref(false);
const pulling = ref<number>();
const direction = ref(0);
const height = computed(() => pulling.value ?? (folded.value ? 0 : cardsHeight.value));
let observer: ResizeObserver | undefined;
let drag: { id: number; y: number; last: number; start: number; moved: boolean } | undefined;

onMounted(() => {
  observer = new ResizeObserver(() => { cardsHeight.value = strip.value!.offsetHeight; });
  observer.observe(strip.value!);
});
onScopeDispose(() => observer?.disconnect());

function start(event: PointerEvent) {
  if (drag || !event.isPrimary || event.button !== 0) return;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  drag = { id: event.pointerId, y: event.clientY, last: event.clientY, start: height.value, moved: false };
}

function move(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.id) return;
  const distance = event.clientY - drag.y;
  if (!drag.moved && Math.abs(distance) < 5) return;
  drag.moved = true;
  if (event.clientY !== drag.last) direction.value = Math.sign(event.clientY - drag.last);
  drag.last = event.clientY;
  pulling.value = Math.max(0, Math.min(cardsHeight.value, drag.start + distance));
}

function finish(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.id) return;
  if (event.type === 'pointerup') {
    move(event);
    folded.value = drag.moved ? height.value < cardsHeight.value / 2 : !folded.value;
  }
  drag = undefined;
  pulling.value = undefined;
  direction.value = 0;
}
</script>

<template>
  <div class="mobile-well" :style="{ height: height + 'px' }" :class="{ pulling: pulling !== undefined }" :inert="folded">
    <div ref="strip" class="mobile-cards">
      <article v-for="person in members" :key="person.identity" class="participant-card" :class="{ 'is-speaking': person.speaking }">
        <div class="participant-media">
          <Avatar :src="avatar(person.identity)" class="large-avatar" placeholder-class="profile-avatar-placeholder" />
        </div>
        <div class="participant-meta">
          <strong>{{ name(person.identity, person.name) }}</strong>
          <AudioLines v-if="person.speaking" class="speaking" :size="16" aria-label="正在说话" />
          <Mic v-else-if="person.mic" :size="15" aria-label="麦克风已开" /><MicOff v-else :size="15" aria-label="麦克风已关" />
        </div>
      </article>
    </div>
  </div>
  <button type="button" class="mobile-grip" :aria-label="folded ? '展开成员卡片' : '收起成员卡片'" :aria-expanded="!folded"
    @pointerdown="start" @pointermove="move" @pointerup="finish" @pointercancel="finish" @lostpointercapture="finish"
    @click="!$event.detail && (folded = !folded)">
    <span v-if="folded"><AudioLines :size="16" />语音中 · {{ members.length }}</span>
    <svg viewBox="0 0 22 10" aria-hidden="true">
      <path :d="direction > 0 ? 'M2 3 L11 7 L20 3' : direction < 0 ? 'M2 7 L11 3 L20 7' : 'M2 5 L11 5 L20 5'" />
    </svg>
  </button>
</template>

<style scoped>
.mobile-well { overflow: hidden; transition: height var(--motion-surface-duration) var(--motion-ease); }
.mobile-well.pulling { transition: none; }
.mobile-cards { display: flex; gap: 8px; overflow-x: auto; overscroll-behavior-x: contain; padding: 10px 12px 4px; scrollbar-width: none; }
.participant-card { flex: 0 0 clamp(132px, 39vw, 186px); }
.participant-media { min-height: 0; aspect-ratio: 16 / 9; }
.large-avatar { --avatar-size: 44px; width: 44px; height: 44px; border-radius: 50%; }
.participant-meta { padding: 4px 8px; min-height: 31px; color: var(--muted); }
.participant-meta strong { flex: 1; font-size: 13px; color: var(--text); }
.speaking { color: var(--good); }
.mobile-grip { position: relative; display: grid; place-items: center; width: 100%; height: 36px; padding: 0;
  background: transparent; border: 0; border-bottom: 1px solid var(--border); touch-action: none; cursor: ns-resize; }
.mobile-grip span { display: flex; align-items: center; gap: 6px; position: absolute; left: 14px; font-size: 13px; color: var(--good); }
.mobile-grip > svg { width: 36px; height: 16px; stroke: var(--muted); stroke-width: 2.3; stroke-linecap: round; stroke-linejoin: round; fill: none; }
.mobile-grip:active > svg { stroke: var(--text); }
</style>
