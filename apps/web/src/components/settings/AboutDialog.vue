<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { X } from '@lucide/vue';
import { keepDialogFocus } from '../dialogFocus';
import { useBackdropDismiss } from '../useBackdropDismiss';

const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLElement | null>(null);
const backdropEvents = useBackdropDismiss(() => emit('close'));
onMounted(() => dialog.value?.focus());
</script>

<template>
  <div class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="emit('close')">
    <section ref="dialog" class="dialog-panel about-dialog" role="dialog" aria-modal="true"
      aria-labelledby="about-lycansync-title" tabindex="-1" @keydown="keepDialogFocus">
      <header class="about-heading">
        <h2 id="about-lycansync-title">关于 LycanSync</h2>
        <button type="button" class="dialog-close" @click="emit('close')"><X :size="16" aria-hidden="true" /><span>关闭</span></button>
      </header>
      <article class="about-content"><p>这里还在施工中</p></article>
    </section>
  </div>
</template>

<style scoped>
.about-dialog { --dialog-width: 540px; }
.about-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.about-content { margin-top: 12px; overflow-wrap: anywhere; }
.about-content > p { margin: 0; }
</style>
