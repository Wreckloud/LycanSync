<script setup lang="ts">
import { onScopeDispose, ref } from 'vue';
import { Check, Copy } from '@lucide/vue';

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
    <Check v-if="copied" :size="13" /><Copy v-else :size="13" />
  </button>
</template>
