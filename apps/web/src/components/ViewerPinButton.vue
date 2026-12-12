<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from 'vue';
import { Pin, PinOff } from '@lucide/vue';
import type { ViewerWindowState } from '../viewing/viewerPage';

const props = defineProps<{ viewerWindow: Window; titlebar?: boolean }>();
const emit = defineEmits<{ notice: [message: string]; state: [state: ViewerWindowState] }>();
const bridge = props.viewerWindow.lycanViewerWindow;
const pinned = ref(false);
const pending = ref(false);
const label = computed(() => pinned.value ? '取消窗口置顶' : '窗口置顶');
let disposed = false;
let receivedState = false;
let stopState: (() => void) | undefined;

function updateState(state: ViewerWindowState) {
  pinned.value = state.pinned;
  emit('state', state);
}

async function togglePinned() {
  if (!bridge || pending.value) return;
  pending.value = true;
  emit('notice', '');
  try {
    const state = await bridge.setPinned(!pinned.value);
    if (!disposed) updateState(state);
  } catch {
    if (!disposed) emit('notice', '未能确认窗口置顶状态。');
  } finally {
    if (!disposed) pending.value = false;
  }
}

onMounted(async () => {
  if (!bridge) return;
  stopState = bridge.onState(state => { receivedState = true; updateState(state); });
  try {
    const state = await bridge.ready();
    if (!disposed && !receivedState && !pending.value) updateState(state);
  } catch {
    if (!disposed) emit('notice', '未能确认窗口置顶状态。');
  }
});
onScopeDispose(() => { disposed = true; stopState?.(); });
</script>

<template>
  <button v-if="bridge" type="button" :class="{ 'is-active': pinned && !titlebar }" :aria-label="label"
    :aria-pressed="pinned" :title="label" :disabled="pending" @click="togglePinned">
    <svg v-if="titlebar" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path :fill="pinned ? 'currentColor' : 'none'" d="M3.5 1.5h5L8 3l-.6.5v2.1l2.4 2v.9H2.2v-.9l2.4-2V3.5L4 3z" />
      <path d="M6 8.5v2.5" />
    </svg>
    <PinOff v-else-if="pinned" :size="16" /><Pin v-else :size="16" />
  </button>
</template>
