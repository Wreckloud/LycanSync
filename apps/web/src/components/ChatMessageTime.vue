<script setup lang="ts">
import { computed } from 'vue';
import { formatEditTime, formatFullMessageTime, formatMessageTime } from '../chat/messageTime';

const props = defineProps<{ value: string; editedAt?: string | null; now: Date }>();
const time = computed(() => formatMessageTime(props.value, props.now));
const label = computed(() => props.editedAt
  ? `${time.value.full}，最后修改于 ${formatFullMessageTime(props.editedAt)}` : time.value.full);
</script>

<template>
  <span class="chat-message-time">
    <time :datetime="value" :aria-label="label">{{ time.short }}</time>
    <span class="chat-time-detail" aria-hidden="true" :data-short="time.short" :data-seconds="time.seconds">
      <span v-if="time.detail" class="chat-time-date">{{ time.detail }}</span>
      <span v-if="editedAt" class="chat-edit-time">最后修改于 {{ formatEditTime(editedAt) }}</span>
    </span>
  </span>
</template>
