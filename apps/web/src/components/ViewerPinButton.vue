<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from 'vue';
import { Pin, PinOff } from '@lucide/vue';

const props = defineProps<{ viewerWindow: Window }>();
const emit = defineEmits<{ notice: [message: string] }>();
const bridge = props.viewerWindow.lycanViewerWindow;
const pinned = ref(false);
const pending = ref(false);
const label = computed(() => pinned.value ? '取消窗口置顶' : '窗口置顶');
let disposed = false;
let receivedState = false;
let stopState: (() => void) | undefined;

async function togglePinned() {
  if (!bridge || pending.value) return;
  pending.value = true;
  emit('notice', '');
  try {
    const state = await bridge.setPinned(!pinned.value);
    if (!disposed) pinned.value = state.pinned;
  } catch {
    if (!disposed) emit('notice', '未能确认窗口置顶状态。');
  } finally {
    if (!disposed) pending.value = false;
  }
}

onMounted(async () => {
  if (!bridge) return;
  stopState = bridge.onState(state => { receivedState = true; pinned.value = state.pinned; });
  try {
    const state = await bridge.ready();
    if (!disposed && !receivedState && !pending.value) pinned.value = state.pinned;
  } catch {
    if (!disposed) emit('notice', '未能确认窗口置顶状态。');
  }
});
onScopeDispose(() => { disposed = true; stopState?.(); });
</script>

<template>
  <button v-if="bridge" type="button" :class="{ 'is-active': pinned }" :aria-label="label"
    :aria-pressed="pinned" :title="label" :disabled="pending" @click="togglePinned">
    <PinOff v-if="pinned" :size="16" /><Pin v-else :size="16" />
  </button>
</template>
