<script setup lang="ts">
import { computed } from 'vue';
import { formatMessageTime } from '../chat/messageTime';

const props = defineProps<{ value: string; now: Date }>();
const time = computed(() => formatMessageTime(props.value, props.now));
</script>

<template>
  <span class="chat-message-time">
    <time :datetime="value" :aria-label="time.full">{{ time.short }}</time>
    <span class="chat-time-detail" aria-hidden="true" :data-short="time.short" :data-seconds="time.seconds">
      <span v-if="time.detail" class="chat-time-date">{{ time.detail }}</span>
    </span>
  </span>
</template>
