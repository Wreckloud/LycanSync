<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { keepDialogFocus } from './dialogFocus';

const emit = defineEmits<{ answer: [allowed: boolean] }>();
const skipButton = ref<HTMLButtonElement | null>(null);
onMounted(() => skipButton.value?.focus());
</script>

<template>
  <div class="dialog-backdrop" @keydown.esc.stop.prevent="emit('answer', false)">
    <section class="dialog-panel capture-access-dialog" role="dialog" aria-modal="true"
      aria-labelledby="capture-access-title" aria-describedby="capture-access-description" @keydown="keepDialogFocus">
      <header><h2 id="capture-access-title">尝试无黄框共享</h2></header>
      <div id="capture-access-description">
        <p>这个游戏以管理员身份运行。继续授权后，Windows 会询问是否允许采集组件使用管理员权限，LycanSync 会尝试无黄框共享。本次操作不会开启长期授权。</p>
        <p>跳过也会继续共享这个窗口，Win10 可能显示系统黄框。</p>
      </div>
      <footer class="card-actions">
        <button ref="skipButton" type="button" @click="emit('answer', false)">跳过并共享</button>
        <button type="button" class="confirm-button card-actions-end" @click="emit('answer', true)">继续授权</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.capture-access-dialog > div { display: grid; gap: 12px; margin: 16px 0; color: var(--muted); }
.capture-access-dialog p { margin: 0; line-height: 1.65; }
.capture-access-dialog .card-actions > button:focus { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
