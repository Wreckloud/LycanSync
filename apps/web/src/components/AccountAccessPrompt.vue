<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import { X } from '@lucide/vue';
import InlineFeedback from './InlineFeedback.vue';
import PasswordField from './PasswordField.vue';
import { authRequest, type AuthUser } from '../auth/authApi';
import { redemptionKey, type AccessOffer, type AccessPreview } from '../auth/accountAccess';
const props = defineProps<{ offer: AccessOffer; currentUser: AuthUser | null; currentServer: string; qqAvailable?: boolean; qqBusy?: boolean; qqFinishing?: boolean; qqError?: string }>();
const emit = defineEmits<{ cancel: []; joined: [result: { sessionToken?: string; user: AuthUser }, kind: string]; 'qq-login': [token: string] }>();
const preview = ref<AccessPreview | null>(null);
const error = ref('');
const busy = ref(false);
const recoveryPassword = ref('');
const recoveryConfirmation = ref('');
const canRetryRedemption = ref(false);
const heading = ref<HTMLElement | null>(null);
const title = computed(() => {
  const server = preview.value?.serverName ?? 'LycanSync';
  if (props.currentUser) return server;
  if (preview.value?.kind === 'ACTIVATE') return `激活 ${server}`;
  if (preview.value?.kind === 'RECOVERY') return `恢复登录 · ${server}`;
  return `加入 ${preview.value?.groupName || server}`;
});
const subtitle = computed(() => preview.value?.kind === 'RECOVERY' ? '回到熟悉的小队'
  : preview.value?.kind === 'ACTIVATE' ? '让朋友们有个相聚的地方' : '一起开黑，一起看');
const canRedeem = computed(() => preview.value?.status === 'PENDING'
  || (preview.value?.status === 'COMPLETED' && canRetryRedemption.value));
const closeInHeader = computed(() => !!props.currentUser || props.offer.server === props.currentServer && !canRedeem.value && !error.value);
let generation = 0;
let previewController: AbortController | undefined;
async function checkLink() {
  const task = ++generation;
  previewController?.abort();
  previewController = undefined;
  preview.value = null;
  canRetryRedemption.value = false;
  error.value = '';
  if (props.offer.server !== props.currentServer) return;
  previewController = new AbortController();
  try {
    const result = await authRequest<AccessPreview>('access/preview', 'POST', { token: props.offer.token },
      AbortSignal.any([previewController.signal, AbortSignal.timeout(15_000)]));
    if (task !== generation) return;
    preview.value = result;
    if (result.status === 'COMPLETED') {
      const key = sessionStorage.getItem(`lycan:redeem:${props.offer.token}`);
      canRetryRedemption.value = key !== null && /^[A-Za-z0-9_-]{43}$/.test(key);
    }
  } catch (exception) { if (task === generation) error.value = exception instanceof Error ? exception.message : '链接检查失败'; }
}

function close() { if (!busy.value && !props.qqFinishing) emit('cancel'); }
watch(() => [props.offer.token, props.offer.server, props.currentServer], () => { void checkLink(); }, { immediate: true });
onMounted(() => heading.value?.focus());
onScopeDispose(() => { generation++; previewController?.abort(); recoveryPassword.value = ''; recoveryConfirmation.value = ''; });

async function join() {
  if (busy.value || props.qqBusy || props.currentUser || !canRedeem.value || !preview.value) return;
  busy.value = true;
  error.value = '';
  const token = props.offer.token;
  const task = generation;
  const kind = preview.value.kind;
  if (kind === 'ACTIVATE' && (recoveryPassword.value.length < 6 || recoveryPassword.value !== recoveryConfirmation.value)) {
    error.value = '请设置至少 6 位的恢复密码，并确保两次输入一致。'; busy.value = false; return;
  }
  try {
    const result = await authRequest<{ sessionToken?: string; user: AuthUser }>('access/redeem', 'POST', {
      token, redemptionKey: redemptionKey(token), ...(kind === 'ACTIVATE' ? { recoveryPassword: recoveryPassword.value } : {}),
    });
    if (task !== generation) return;
    // 服务端兑换已完成；临时重试凭据清理失败不能把成功登录误报为兑换失败。
    try { sessionStorage.removeItem(`lycan:redeem:${token}`); }
    catch { console.warn('登录已完成，但本页临时重试凭据未能清理。'); }
    recoveryPassword.value = ''; recoveryConfirmation.value = '';
    emit('joined', result, kind);
  } catch (exception) { if (task === generation) error.value = exception instanceof Error ? exception.message : '操作未完成，请重试'; }
  finally { busy.value = false; }
}

async function switchServer() {
  if (busy.value || props.currentUser) return;
  busy.value = true;
  const { server, token } = props.offer;
  // Electron IPC 无法序列化 Vue 的响应式代理。
  try { await window.lycanDesktop?.prepareAccessLink({ server, token }); }
  catch (exception) {
    error.value = exception instanceof Error
      ? exception.message.replace(/^Error invoking remote method 'auth:access:prepare': Error: /, '')
      : '服务器切换失败，请重试。';
    busy.value = false;
  }
}
</script>

<template>
  <section class="auth-card access-prompt" aria-labelledby="access-prompt-title" @keydown.esc.stop="close">
    <header class="access-header">
      <div><h1 id="access-prompt-title" ref="heading" tabindex="-1">{{ title }}</h1><p>{{ subtitle }}</p></div>
      <button v-if="closeInHeader" type="button" class="dialog-close" :disabled="busy" @click="close"><X :size="16" aria-hidden="true" /><span>{{ currentUser ? '返回' : '取消' }}</span></button>
    </header>
    <div class="access-body">
      <template v-if="currentUser">
        <p>本机已保存 {{ currentUser.nickname }} 的账号。如需使用其他账号，请先返回并清除本机登录凭据。</p>
      </template>
      <template v-else-if="offer.server !== currentServer">
        <p>即将连接到 {{ offer.server }} 并重启应用。</p>
      </template>
      <template v-else-if="preview">
        <p v-if="!canRedeem">链接已使用、过期或撤销，请联系服主获取新链接。</p>
        <p v-else>{{ preview.kind === 'ACTIVATE' ? '即将确认并成为本服务器的服主，即可邀请并管理成员。' : preview.kind === 'RECOVERY' ? '即将确认并恢复账号资料，旧设备将退出登录。' : preview.groupName ? `注册后会直接加入 ${preview.serverName} 的「${preview.groupName}」。` : '这是你的专属邀请，使用并加入 LycanSync 吧！' }}</p>
        <button v-if="qqAvailable && preview.kind === 'INVITE' && preview.status === 'PENDING'" type="button" class="settings-button invitation-qq"
          :disabled="busy || qqBusy" @click="emit('qq-login', offer.token)">用 QQ 注册</button>
        <div v-if="preview.kind === 'ACTIVATE' && canRedeem" class="activation-passwords">
          <PasswordField id="activation-password" v-model="recoveryPassword" label="恢复密码（至少 6 位）" :disabled="busy" new-password required />
          <PasswordField id="activation-password-confirm" v-model="recoveryConfirmation" label="确认恢复密码" :disabled="busy" new-password required />
          <p>请妥善保管恢复密码，无法登录时可用此恢复权限。</p>
        </div>
      </template>
      <InlineFeedback v-else-if="!error" pending="正在检查邀请…" />
      <p v-else>暂时无法检查此链接，请重试。</p>
    </div>
    <InlineFeedback v-if="closeInHeader" :message="error" :pending="busy ? '正在处理…' : ''" />
    <footer v-else class="card-actions">
      <button type="button" class="settings-button" :disabled="busy || qqFinishing" @click="close">取消</button>
      <InlineFeedback class="card-feedback" :message="error || qqError" :pending="qqBusy ? '请在浏览器完成 QQ 授权…' : busy ? '正在处理…' : ''" />
      <button v-if="offer.server !== currentServer" type="button" class="confirm-button card-actions-end" :disabled="busy" @click="switchServer">连接并重启</button>
      <button v-else-if="canRedeem" type="button" class="confirm-button card-actions-end" :disabled="busy || qqBusy" @click="join">{{ preview?.kind === 'ACTIVATE' ? '确认激活' : preview?.kind === 'RECOVERY' ? '恢复登录' : '确认加入' }}</button>
      <button v-else-if="error" type="button" class="confirm-button card-actions-end" :disabled="busy" @click="checkLink">重新检查</button>
    </footer>
  </section>
</template>

<style scoped>
.access-prompt { width: min(480px, 100%); padding: 24px; }
.access-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.access-header > div { min-width: 0; }
.access-header h1 { margin: 0; font-size: 22px; line-height: 32px; overflow-wrap: anywhere; }
.access-header p { margin: 4px 0 0; font-size: 13px; line-height: 20px; }
.access-body { min-height: 64px; margin: 20px 0; }
.access-body p { margin: 0; color: var(--muted); font-size: 14px; line-height: 22px; overflow-wrap: anywhere; }
.invitation-qq { margin-top: 10px; }
.activation-passwords { display: grid; gap: 12px; margin-top: 16px; }
@media (max-width: 420px) { .access-prompt { padding: 20px; } .access-header h1 { font-size: 20px; } }
</style>
