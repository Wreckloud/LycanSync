<script setup lang="ts">
import OwnerCommand from './OwnerCommand.vue';
import { OWNER_LOGIN_COMMAND } from '../auth/accountAccess';

defineProps<{ activation: boolean; checking: boolean }>();
const desktop = window.lycanDesktop;
const emit = defineEmits<{ cancel: [] }>();
</script>

<template>
  <section class="auth-card owner-recovery-card">
    <h1>{{ activation ? '首次激活服主' : '服主登录' }}</h1>
    <p>在服务器终端进入部署目录，运行以下命令。</p>
    <OwnerCommand :command="activation ? 'sudo docker compose exec -T api cat /var/bootstrap/admin-activation.txt' : OWNER_LOGIN_COMMAND" />
    <p>{{ desktop ? '将生成的链接粘贴到下方，检查后再确认。' : '将生成的链接复制到这台电脑，在浏览器打开后点「打开应用」。' }}</p>
    <p>{{ activation ? '激活链接 12 小时内有效。' : '登录链接 10 分钟内有效。' }}仅限本人使用一次，请勿转发。</p>
    <p v-if="!activation">确认登录后，其他设备会退出，待确认的服主转让将取消。</p>
    <slot />
    <footer class="card-actions">
      <button type="button" class="settings-button" :disabled="checking" @click="emit('cancel')">返回</button>
    </footer>
  </section>
</template>

<style scoped>
.owner-recovery-card { width: min(480px, 100%); }
.owner-recovery-card .owner-command { margin-block: 12px; background: var(--panel); }
.owner-recovery-card > .card-actions { margin-top: 20px; }
</style>
