<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import { AudioLines, Mic, MicOff, MonitorPlay } from '@lucide/vue';
import type { AndroidVoiceMember } from '../androidChat';
import Avatar from './Avatar.vue';
import MobileScreenStage from './MobileScreenStage.vue';

const props = defineProps<{
  groupId: string;
  blocked: boolean;
  covered: boolean;
  members: AndroidVoiceMember[];
  locked?: boolean;
  name: (identity: string, fallback: string) => string;
  avatar: (identity: string) => string;
}>();

const focus = defineModel<string>('focus');
const screens = computed(() => props.locked ? [] : props.members.filter(person => person.screen));
const focused = computed(() => screens.value.find(person => person.screen === focus.value));
// 收起会停止订阅。只允许恢复用户明确点过、仍在发布的同一路画面。
const previousScreen = ref(focus.value);
const canRestore = computed(() => previousScreen.value && screens.value.some(person => person.screen === previousScreen.value));
const grid = ref(false);
const full = ref(false);
const wanted = defineModel<number>('wanted');
const muted = defineModel<boolean>('muted', { required: true });
const available = ref(0);
const strip = ref<HTMLElement>();
const cardsHeight = ref(0);
const folded = ref(false);
const pulling = ref<number>();
const direction = ref(0);
const maximum = computed(() => (focused.value || grid.value || canRestore.value) ? Math.max(cardsHeight.value, available.value) : cardsHeight.value);
const height = computed(() => {
  if (pulling.value !== undefined) return pulling.value;
  if (folded.value || (!full.value && available.value < cardsHeight.value)) return 0;
  if (!focused.value && !grid.value) return cardsHeight.value;
  const natural = cardsHeight.value + 44 + (strip.value?.clientWidth ?? 0) * 9 / 16;
  return Math.min(maximum.value, wanted.value ?? natural);
});
const stageHeight = computed(() => Math.max(0, height.value - cardsHeight.value));
const gripLabel = computed(() => folded.value ? '展开成员卡片' : focused.value || grid.value ? '收起共享画面'
  : canRestore.value ? '展开共享画面' : '收起成员卡片');
let observer: ResizeObserver | undefined;
let drag: { id: number; y: number; last: number; start: number; moved: boolean } | undefined;

onMounted(() => {
  const chat = strip.value!.closest('.group-main')!.querySelector<HTMLElement>('.conversation-main')!;
  observer = new ResizeObserver(() => {
    cardsHeight.value = strip.value!.offsetHeight;
    // 留出手柄、输入框和最近的消息。键盘遮挡时不覆盖用户之前选定的高度。
    available.value = Math.max(0, chat.clientHeight - 180);
  });
  observer.observe(strip.value!);
  observer.observe(chat);
});
onScopeDispose(() => observer?.disconnect());

function closeScreen(remember = false) {
  previousScreen.value = remember ? focus.value : undefined;
  full.value = false;
  grid.value = false;
  focus.value = undefined;
  if (!remember) wanted.value = undefined;
}

function select(sid: string) {
  if (!screens.value.some(person => person.screen === sid)) return;
  previousScreen.value = sid;
  focus.value = sid;
  grid.value = false;
  folded.value = false;
}

function tap() {
  if (folded.value) folded.value = false;
  else if (focus.value || grid.value) closeScreen(true);
  else if (canRestore.value) select(previousScreen.value!);
  else folded.value = true;
}

function back() {
  if (full.value) full.value = false;
  else if (focus.value || grid.value) closeScreen();
  else return false;
  return true;
}
defineExpose({ back, closeScreen });

watch(screens, list => {
  if (!canRestore.value) previousScreen.value = undefined;
  if (!list.length || (!grid.value && !focused.value && !canRestore.value)) closeScreen();
});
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
  pulling.value = Math.max(0, Math.min(maximum.value, drag.start + distance));
}

function finish(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.id) return;
  if (event.type === 'pointerup') {
    move(event);
    if (!drag.moved) tap();
    else if (height.value > cardsHeight.value + 78 && (grid.value || canRestore.value)) {
      if (!grid.value && !focus.value) select(previousScreen.value!);
      wanted.value = height.value;
    } else {
      if (focus.value || grid.value) closeScreen(true);
      folded.value = height.value < cardsHeight.value / 2;
    }
  }
  drag = undefined;
  pulling.value = undefined;
  direction.value = 0;
}
</script>

<template>
  <div class="mobile-well" :style="{ height: height + 'px' }" :class="{ pulling: pulling !== undefined }" :inert="folded">
    <div v-if="focused || grid || stageHeight > 0" class="stage-space" :style="{ height: stageHeight + 'px' }">
      <MobileScreenStage v-if="focused || grid" v-model:muted="muted" :group-id="groupId" :screens="screens" :focus="focused" :name="name"
        :grid="grid" :full="full" :covered="covered" :blocked="blocked || (!full && stageHeight < 60)"
        @select="select" @full="full = !full" @close="closeScreen"
        @grid="grid && !focus ? select(screens[0].screen!) : grid = !grid" />
    </div>
    <div ref="strip" class="mobile-cards">
      <article v-for="person in members" :key="person.identity" class="participant-card" :class="{ 'is-speaking': person.speaking }">
        <div class="participant-media">
          <button v-if="person.screen && !locked" type="button" class="watch-share" :aria-label="'观看' + name(person.identity, person.name) + '的共享画面'"
            @click="select(person.screen)"><MonitorPlay :size="22" />{{ focus === person.screen ? '观看中' : '观看画面' }}</button>
          <Avatar v-else :src="avatar(person.identity)" class="large-avatar" placeholder-class="profile-avatar-placeholder" />
        </div>
        <div class="participant-meta">
          <strong>{{ name(person.identity, person.name) }}</strong>
          <AudioLines v-if="!locked && person.speaking" class="speaking" :size="16" aria-label="正在说话" />
          <Mic v-else-if="!locked && person.mic" :size="15" aria-label="麦克风已开" /><MicOff v-else-if="!locked" :size="15" aria-label="麦克风已关" />
        </div>
      </article>
    </div>
  </div>
  <button type="button" class="mobile-grip" :aria-label="gripLabel" :aria-expanded="!folded"
    @pointerdown="start" @pointermove="move" @pointerup="finish" @pointercancel="finish" @lostpointercapture="finish"
    @click="!$event.detail && tap()">
    <span v-if="folded"><AudioLines :size="16" />语音中</span>
    <svg viewBox="0 0 22 10" aria-hidden="true">
      <path :d="direction > 0 ? 'M2 3 L11 7 L20 3' : direction < 0 ? 'M2 7 L11 3 L20 7' : 'M2 5 L11 5 L20 5'" />
    </svg>
  </button>
</template>

<style scoped>
.stage-space { overflow: hidden; background: #050608; }
.watch-share { width: 100%; height: 100%; display: grid; place-content: center; justify-items: center; gap: 6px; background: transparent; border: 0; color: var(--link); font-size: 13px; }
.mobile-well { overflow: hidden; transition: height var(--motion-surface-duration) var(--motion-ease); }
.mobile-well.pulling, .mobile-well:has(.stage-space) { transition: none; }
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
