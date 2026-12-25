<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue';
import { Plus, Volume2 } from '@lucide/vue';
import type { GroupSummary } from '../group/groupApi';
import HoverHint from './HoverHint.vue';

const props = defineProps<{
  groups: GroupSummary[];
  selectedId: string | null;
  joinedId: string | null;
  unread: ReadonlyMap<string, number>;
  label: (group: GroupSummary) => string;
  detail: (groupId: string) => string | undefined;
  blocked: boolean;
  expanded?: boolean;
}>();
const emit = defineEmits<{
  prepare: [id: string];
  cancelPreparation: [];
  preview: [id: string];
  join: [id: string];
  create: [];
  move: [from: number, to: number];
}>();

const list = ref<HTMLElement>();
const selectedIndex = computed(() => props.groups.findIndex(group => group.id === props.selectedId));
const drag = ref<{ from: number; to: number }>();
const movingSelection = ref(false);
let press: { pointer: number; from: number; x: number; y: number; currentY: number; scrollTop: number; step: number } | undefined;
let scrollFrame = 0;
let suppressClick = false;
let suppressDoubleClick = false;

function unreadBadge(id: string) {
  const count = props.unread.get(id);
  return count !== undefined && count > 99 ? '99+' : count;
}

function preview(event: MouseEvent, id: string) {
  if (event.detail === 0 || (!suppressClick && (event.detail === 1 || suppressDoubleClick))) emit('preview', id);
}

async function moveByKey(event: KeyboardEvent, from: number, to: number) {
  if (press || props.blocked || to < 0 || to >= props.groups.length) return;
  const button = event.currentTarget as HTMLButtonElement;
  movingSelection.value = true;
  emit('move', from, to);
  await nextTick();
  button.focus();
}

function position(index: number) {
  const moving = drag.value;
  if (!moving) return index;
  if (index > moving.from && index <= moving.to) return index - 1;
  if (index < moving.from && index >= moving.to) return index + 1;
  return index;
}

function begin(event: PointerEvent, from: number) {
  if (!event.isPrimary || event.button !== 0 || press || props.blocked) return;
  // 拖动后紧接着的一次点击也可能被浏览器算成双击。
  suppressDoubleClick = suppressClick || event.pointerType === 'touch';
  suppressClick = false;
  // 触屏滑动只滚动群列表，连点群头像也不能接管语音。
  if (event.pointerType === 'touch') return;
  const rail = list.value!;
  const button = event.currentTarget as HTMLButtonElement;
  const step = button.offsetHeight + parseFloat(getComputedStyle(rail).rowGap);
  press = { pointer: event.pointerId, from, x: event.clientX, y: event.clientY, currentY: event.clientY, scrollTop: rail.scrollTop, step };
  button.setPointerCapture(event.pointerId);
  const groupId = props.groups[from].id;
  if (event.pointerType === 'mouse' && groupId !== props.selectedId) emit('prepare', groupId);
  window.addEventListener('blur', cancel);
  window.addEventListener('resize', cancel);
  document.addEventListener('keydown', escape);
}

function updatePosition() {
  if (!press || !drag.value) return;
  const rail = list.value!;
  const delta = press.currentY - press.y + rail.scrollTop - press.scrollTop;
  const top = Math.max(0, Math.min((props.groups.length - 1) * press.step, press.from * press.step + delta));
  // 逐帧只移动手里的头像和蓝条，跨过半格才让相邻群让位。
  rail.style.setProperty('--drag-y', `${top}px`);
  drag.value.to = Math.round(top / press.step);
}

function scrollAtEdge() {
  scrollFrame = 0;
  if (!press || !drag.value) return;
  const rail = list.value!;
  const bounds = rail.getBoundingClientRect();
  const edge = press.step / 2;
  const direction = press.currentY < bounds.top + edge ? -1 : press.currentY > bounds.bottom - edge ? 1 : 0;
  if (!direction || (direction < 0 ? rail.scrollTop <= 0 : rail.scrollTop + rail.clientHeight >= rail.scrollHeight)) return;
  rail.scrollTop += direction * 6;
  updatePosition();
  scrollFrame = requestAnimationFrame(scrollAtEdge);
}

function move(event: PointerEvent) {
  if (!press || press.pointer !== event.pointerId) return;
  const vertical = Math.abs(event.clientY - press.y) >= 5;
  if (!suppressClick && (vertical || Math.abs(event.clientX - press.x) >= 5)) {
    suppressClick = true;
    emit('cancelPreparation');
  }
  if (!drag.value && !vertical) return;
  if (!drag.value) {
    movingSelection.value = true;
    drag.value = { from: press.from, to: press.from };
  }
  press.currentY = event.clientY;
  updatePosition();
  if (!scrollFrame) scrollFrame = requestAnimationFrame(scrollAtEdge);
}

function finish(event: PointerEvent) {
  if (press?.pointer !== event.pointerId) return;
  if (event.type !== 'pointerup') return cancel();
  move(event);
  const dropped = drag.value;
  clearPress();
  if (dropped && dropped.from !== dropped.to) emit('move', dropped.from, dropped.to);
}

function escape(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  cancel();
}

function cancel() {
  if (!press) return;
  suppressClick = true;
  emit('cancelPreparation');
  clearPress();
}

function clearPress() {
  press = undefined;
  drag.value = undefined;
  cancelAnimationFrame(scrollFrame);
  scrollFrame = 0;
  list.value?.style.removeProperty('--drag-y');
  window.removeEventListener('blur', cancel);
  window.removeEventListener('resize', cancel);
  document.removeEventListener('keydown', escape);
}

watch(() => props.groups, (groups, previous) => {
  if (groups.length !== previous.length || groups.some((group, i) => group.id !== previous[i].id)) cancel();
});
watch(() => props.blocked, blocked => { if (blocked) cancel(); });
watch(() => props.selectedId, () => { movingSelection.value = false; });
onScopeDispose(cancel);
</script>

<template>
  <nav class="group-rail" aria-label="群组">
    <div ref="list" class="group-list" :class="{ 'is-sorting': drag }" :style="{ '--group-count': groups.length }"
      @scroll="updatePosition">
      <span v-if="drag" class="group-drop-slot" aria-hidden="true" :style="{ '--group-index': drag.to }" />
      <span v-if="selectedIndex >= 0" class="group-selection-marker" aria-hidden="true"
        :class="{ 'is-held': drag?.from === selectedIndex, 'is-reordering': movingSelection }"
        :style="{ '--group-index': position(selectedIndex) }" />
      <HoverHint v-for="(group, index) in groups" :key="group.id" boundary=".group-rail" :text="group.name"
        :detail="detail(group.id)" :disabled="blocked || !!drag || expanded" class="group-slot"
        :class="{ 'is-held': drag?.from === index }" :style="{ '--group-index': position(index) }">
        <template #default="{ descriptionId }">
          <button type="button" class="group-button"
            :class="{ 'is-selected': selectedId === group.id, 'is-in-call': joinedId === group.id }"
            :aria-label="label(group)" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
            :aria-pressed="selectedId === group.id" :aria-describedby="descriptionId"
            @pointerdown="begin($event, index)" @pointermove="move" @pointerup="finish" @pointercancel="finish" @lostpointercapture="finish"
            @keydown.alt.up.prevent="moveByKey($event, index, index - 1)" @keydown.alt.down.prevent="moveByKey($event, index, index + 1)"
            @click="preview($event, group.id)"
            @dblclick="!suppressClick && !suppressDoubleClick && emit('join', group.id)" @keydown.enter.prevent="emit('join', group.id)">
            <img v-if="group.avatar" :src="group.avatar" class="group-rail-avatar" draggable="false" alt="" />
            <span v-else>{{ group.name.slice(0, 1) }}</span>
            <span v-if="expanded" class="rail-name">{{ group.name }}</span>
            <span v-if="unread.has(group.id)" class="group-unread-badge" aria-hidden="true">{{ unreadBadge(group.id) }}</span>
            <span v-if="joinedId === group.id" class="group-call-badge" aria-hidden="true"><Volume2 :size="12" :stroke-width="2.6" /></span>
          </button>
        </template>
      </HoverHint>
    </div>
    <button class="group-button add-group" type="button" aria-label="创建群组" @click="emit('create')"><Plus :size="17" /><span v-if="expanded">创建群组</span></button>
  </nav>
</template>
