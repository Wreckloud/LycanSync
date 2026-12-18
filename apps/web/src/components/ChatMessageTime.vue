<script setup lang="ts">
import { computed } from 'vue';
import { formatFullMessageTime, formatMessageTime } from '../chat/messageTime';
import HoverHint from './HoverHint.vue';

const props = defineProps<{ value: string; now: Date; edited?: boolean }>();
const time = computed(() => props.edited
  ? { short: '已修改', full: '最后修改于 ' + formatFullMessageTime(props.value) }
  : formatMessageTime(props.value, props.now));
</script>

<template>
  <HoverHint :class="edited ? 'chat-edited' : 'chat-message-time'" :text="time.full">
    <time :datetime="value" :aria-label="time.full">{{ time.short }}</time>
  </HoverHint>
</template>
