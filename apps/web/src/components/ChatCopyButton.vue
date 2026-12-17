<script setup lang="ts">
import { onScopeDispose, ref } from 'vue';
import { Check, LoaderCircle } from '@lucide/vue';

const props = defineProps<{ text: string; target?: never; write?: never }
  | { text?: never; target: '图片' | '视频文件'; write: (signal: AbortSignal) => Promise<void> }>();
const emit = defineEmits<{ copyStart: []; copyError: [message?: string] }>();
const copied = ref(false);
const copying = ref(false);
const lifetime = new AbortController();
let feedbackTimer: ReturnType<typeof setTimeout> | undefined;

async function copy() {
  if (copying.value) return;
  copying.value = true;
  copied.value = false;
  clearTimeout(feedbackTimer);
  emit('copyStart');
  try {
    if (props.write) await props.write(lifetime.signal);
    else if (window.lycanDesktop) await window.lycanDesktop.copyText(props.text);
    else await navigator.clipboard.writeText(props.text);
  } catch (reason) {
    if (!lifetime.signal.aborted && !(reason instanceof DOMException && reason.name === 'AbortError')) {
      emit('copyError', props.write && reason instanceof Error ? reason.message : undefined);
    }
    return;
  } finally {
    copying.value = false;
  }
  if (lifetime.signal.aborted) return;
  copied.value = true;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { copied.value = false; }, 1500);
}

onScopeDispose(() => {
  lifetime.abort();
  clearTimeout(feedbackTimer);
});
</script>

<template>
  <button type="button" class="chat-message-action chat-copy-action"
    :aria-label="`${copying ? '正在复制' : copied ? '已复制' : '复制'}${target || '正文'}`"
    :title="`${copying ? '正在复制' : copied ? '已复制' : '复制'}${target || '正文'}`" :aria-busy="copying" @click="copy">
    <LoaderCircle v-if="copying && write" class="chat-pending-icon" :size="12" />
    <Check v-else-if="copied" :size="12" />
    <svg v-else width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M15 3H5a2 2 0 0 0-2 2v10" />
    </svg>
  </button>
</template>
