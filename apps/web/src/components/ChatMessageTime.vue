<script setup lang="ts">
import { computed } from 'vue';
import { formatMessageTime } from '../chat/messageTime';

const props = defineProps<{ value: string; now: Date }>();
const time = computed(() => formatMessageTime(props.value, props.now));
</script>

<template>
  <time :datetime="value" :aria-label="time.full" :data-seconds="time.seconds"
    :data-date="time.detail || undefined">{{ time.short }}</time>
</template>
