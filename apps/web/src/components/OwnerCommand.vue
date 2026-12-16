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
    <button type="button" class="settings-button" :disabled="state === 'copying'" @click="copyCommand">
      <span>{{ state === 'copied' ? '已复制' : '复制命令' }}</span>
    </button>
    <span v-if="state === 'failed'" role="alert">复制失败，请手动选中并复制命令。</span>
  </div>
</template>

<style scoped>
.owner-command {
  --command-padding: 12px;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  padding: 10px var(--command-padding);
  /* 背景延伸到正文留白，复制按钮与同页操作右对齐。 */
  margin-inline-end: calc(-1 * var(--command-padding));
  border-radius: 6px;
  background: var(--background);
}
/* 并排时至少留出一条完整服主登录命令的宽度。 */
code { flex: 1 1 37ch; min-width: 0; overflow-wrap: anywhere; text-wrap: balance; user-select: all; }
button { margin-left: auto; }
button span { min-width: 4em; }
[role='alert'] { flex-basis: 100%; color: var(--danger); }
</style>
