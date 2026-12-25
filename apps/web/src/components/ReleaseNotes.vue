<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{ title: string; notes?: string | string[] }>();
const changes = computed(() => Array.isArray(props.notes)
  ? props.notes : props.notes?.split('\n').map(line => line.trim()).filter(Boolean) ?? []);
</script>

<template>
  <div v-if="changes.length" class="release-notes">
    <strong>{{ title }}</strong>
    <ul><li v-for="(change, index) in changes" :key="index">{{ change }}</li></ul>
  </div>
</template>

<style scoped>
.release-notes { margin-top: 18px; padding-top: 15px; border-top: 1px solid var(--border-soft); overflow-wrap: anywhere; }
.release-notes strong { font-weight: 600; }
ul { margin: 7px 0 0; padding-left: 19px; }
li { padding-left: 1px; line-height: 24px; }
li::marker { color: var(--muted); font-size: 11px; }
</style>
