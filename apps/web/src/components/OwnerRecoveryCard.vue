<script setup lang="ts">
import { onScopeDispose, ref } from 'vue';
import { authRequest, type AuthUser } from '../auth/authApi';
import InlineFeedback from './InlineFeedback.vue';
import PasswordField from './PasswordField.vue';

defineProps<{ activation: boolean; checking: boolean }>();
const desktop = window.lycanDesktop;
const usePassword = ref(false);
const emit = defineEmits<{ cancel: []; recovered: [result: { sessionToken?: string; user: AuthUser }] }>();
const password = ref('');
const busy = ref(false);
const error = ref('');
const bytes = crypto.getRandomValues(new Uint8Array(32));
const recoveryKey = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
let disposed = false;
onScopeDispose(() => { disposed = true; password.value = ''; });
async function recover() {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const result = await authRequest<{ sessionToken?: string; user: AuthUser }>('account/recover', 'POST', { password: password.value, recoveryKey });
    if (!disposed) { password.value = ''; emit('recovered', result); }
  } catch (reason) {
    if (!disposed) error.value = reason instanceof Error ? reason.message : '恢复未完成，请重试。';
  } finally { if (!disposed) busy.value = false; }
}
</script>

<template>
  <section class="auth-card owner-recovery-card">
    <h1>{{ activation ? '首次激活服主' : '服主登录' }}</h1>
    <template v-if="!usePassword">
      <p>在服务器终端进入部署目录，运行以下命令。</p>
      <code>{{ activation ? 'sudo docker compose exec -T api cat /var/bootstrap/admin-activation.txt' : 'sudo python3 install.py --owner-login' }}</code>
      <p>{{ desktop ? '将生成的链接粘贴到下方，检查后再确认。' : '将生成的链接复制到这台电脑，在浏览器打开后点「打开应用」。' }}</p>
      <p>{{ activation ? '激活链接 12 小时内有效。' : '登录链接 10 分钟内有效。' }}仅限本人使用一次，请勿转发。</p>
      <slot />
      <footer class="card-actions">
        <button type="button" class="settings-button" :disabled="checking" @click="emit('cancel')">返回</button>
        <button v-if="!activation" type="button" class="settings-button card-actions-end" :disabled="checking" @click="usePassword = true">使用恢复密码</button>
      </footer>
    </template>
    <form v-else @submit.prevent="recover">
      <p>登录后，旧设备会退出，待确认的服主转让将自动取消。</p>
      <PasswordField id="owner-recovery-password" v-model="password" label="恢复密码" :disabled="busy" required />
      <footer class="card-actions">
        <button type="button" class="settings-button" :disabled="busy" @click="usePassword = false; password = ''; error = ''">返回</button>
        <InlineFeedback class="card-feedback" :message="error" :pending="busy ? '正在恢复…' : ''" />
        <button type="submit" class="confirm-button card-actions-end" :disabled="busy">恢复登录</button>
      </footer>
    </form>
  </section>
</template>

<style scoped>
.owner-recovery-card { width: min(480px, 100%); }
.owner-recovery-card code { display: block; margin: 12px 0; padding: 12px; border-radius: 6px; background: var(--panel); overflow-wrap: anywhere; user-select: all; }
.owner-recovery-card > .card-actions { margin-top: 20px; }
.owner-recovery-card form { display: grid; gap: 20px; margin-top: 20px; }
</style>
