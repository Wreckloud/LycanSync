<script setup lang="ts">
import { onScopeDispose, ref } from 'vue';

const props = defineProps<{ command: string }>();
const state = ref<'idle' | 'copying' | 'copied' | 'failed'>('idle');
let timer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
onScopeDispose(() => { disposed = true; clearTimeout(timer); });

async function copyCommand() {
  clearTimeout(timer);
  state.value = 'copying';
  try {
    if (window.lycanDesktop) await window.lycanDesktop.copyText(props.command);
    else await navigator.clipboard.writeText(props.command);
    if (disposed) return;
    state.value = 'copied';
    timer = setTimeout(() => { state.value = 'idle'; }, 1500);
  } catch {
    state.value = 'failed';
  }
}
</script>

<template>
  <div class="owner-command">
    <code>{{ command }}</code>
    <button type="button" class="settings-button" :disabled="state === 'copying'" @click="copyCommand">{{ state === 'copied' ? '已复制' : '复制命令' }}</button>
    <span v-if="state === 'failed'" role="alert">复制失败，请手动选中并复制命令。</span>
  </div>
</template>

<style scoped>
.owner-command { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px 12px; border-radius: 6px; background: var(--background); }
code { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; user-select: all; }
button { margin-left: auto; }
span { flex-basis: 100%; color: var(--danger); }
</style>
