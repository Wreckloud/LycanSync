<script setup lang="ts">
import { onScopeDispose, ref } from 'vue';
import { Check } from '@lucide/vue';

const props = defineProps<{ text: string }>();
const emit = defineEmits<{ copyError: [] }>();
const copied = ref(false);
let feedbackTimer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;

async function copy() {
  try {
    if (window.lycanDesktop) await window.lycanDesktop.copyText(props.text);
    else await navigator.clipboard.writeText(props.text);
  } catch {
    if (!disposed) emit('copyError');
    return;
  }
  if (disposed) return;
  copied.value = true;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { copied.value = false; }, 1500);
}

onScopeDispose(() => {
  disposed = true;
  clearTimeout(feedbackTimer);
});
</script>

<template>
  <button type="button" class="chat-message-action chat-copy-action"
    :aria-label="copied ? '已复制正文' : '复制正文'" :title="copied ? '已复制正文' : '复制正文'" @click="copy">
    <Check v-if="copied" :size="12" />
    <svg v-else width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="9" y="9" width="12" height="12" rx="1.8" />
      <path d="M15 5H5v10" />
    </svg>
  </button>
</template>
