<script setup lang="ts">
import IconButton from './IconButton.vue';

defineProps<{ label: string; expanded: boolean }>();
</script>

<template>
  <IconButton class="sidebar-toggle" :label="label" :aria-expanded="expanded">
    <svg width="8" height="16" viewBox="6 0 12 24" fill="none" stroke="currentColor"
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="m7 17 5-5-5-5 M17 6v12" :transform="expanded ? undefined : 'translate(24 0) scale(-1 1)'" />
    </svg>
  </IconButton>
</template>

<style scoped>
.sidebar-toggle.icon-button { width: 28px; height: 28px; justify-items: end; padding: 0; border: 0; background: transparent; transition: color var(--motion-feedback-duration) ease; }
.sidebar-toggle.icon-button:is(:hover, :focus-visible):not(:disabled) { background: transparent; color: var(--text); }
</style>
