<script setup lang="ts">
import { ref } from 'vue';
import ViewerPinButton from './ViewerPinButton.vue';

defineProps<{ viewerWindow: Window; groupName: string }>();
const pinNotice = ref('');
</script>

<template>
  <template v-if="viewerWindow.lycanViewerWindow">
    <header class="watching-titlebar">
      <span>{{ groupName }} · 观看 · LycanSync</span>
      <ViewerPinButton :viewer-window="viewerWindow" titlebar class="viewer-action" @notice="pinNotice = $event" />
    </header>
    <span v-if="pinNotice" class="watching-pin-notice" role="status">{{ pinNotice }}</span>
  </template>
</template>
