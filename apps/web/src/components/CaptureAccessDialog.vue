<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { keepDialogFocus } from './dialogFocus';

const emit = defineEmits<{ answer: [allowed: boolean] }>();
const skipButton = ref<HTMLButtonElement | null>(null);
onMounted(() => skipButton.value?.focus());
</script>

<template>
  <div class="dialog-backdrop" @keydown.esc.stop.prevent="emit('answer', false)">
    <section class="dialog-panel dialog-confirm" role="dialog" aria-modal="true"
      aria-labelledby="capture-access-title" aria-describedby="capture-access-description" @keydown="keepDialogFocus">
      <header><h2 id="capture-access-title">尝试无黄框共享？</h2></header>
      <p id="capture-access-description">这个游戏以管理员身份运行。继续后，Windows 会询问是否临时授权采集组件。跳过也会继续共享，Win10 可能显示黄框。</p>
      <footer class="card-actions">
        <button ref="skipButton" type="button" @click="emit('answer', false)">跳过并共享</button>
        <button type="button" class="confirm-button card-actions-end" @click="emit('answer', true)">继续授权</button>
      </footer>
    </section>
  </div>
</template>
