<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import { X } from '@lucide/vue';
import InlineFeedback from './InlineFeedback.vue';
import { authRequest, type AuthUser } from '../auth/authApi';
import { redemptionKey, type EntryOffer, type AccessPreview } from '../auth/accountAccess';
const props = defineProps<{ offer: EntryOffer; currentUser: AuthUser | null; currentServer: string; ownerOnly?: boolean; qqAvailable?: boolean; qqBusy?: boolean; qqFinishing?: boolean; qqError?: string }>();
const emit = defineEmits<{ cancel: []; 'login-existing': []; joined: [result: { sessionToken?: string; user: AuthUser }, kind: string]; 'qq-login': [token: string] }>();
const preview = ref<AccessPreview | null>(null);
const error = ref('');
const busy = ref(false);
const canRetryRedemption = ref(false);
const heading = ref<HTMLElement | null>(null);
const offerToken = computed(() => 'token' in props.offer ? props.offer.token : props.offer.groupCode);
const groupInvite = computed(() => 'groupCode' in props.offer);
const registrationAllowed = computed(() => preview.value?.registrationAllowed === true);
const invalidGroupInvite = computed(() => groupInvite.value && !!preview.value
  && (preview.value.kind !== 'INVITE' || typeof preview.value.groupId !== 'string' || !preview.value.groupId
    || typeof preview.value.registrationAllowed !== 'boolean'));
const wrongLink = computed(() => invalidGroupInvite.value
  || (props.ownerOnly && preview.value && !['ACTIVATE', 'OWNER_LOGIN'].includes(preview.value.kind)));
const title = computed(() => {
  const server = preview.value?.serverName ?? 'LycanSync';
  if (props.currentUser || wrongLink.value) return server;
  if (preview.value?.kind === 'ACTIVATE') return `激活 ${server}`;
  if (preview.value?.kind === 'OWNER_LOGIN') return `服主登录 · ${server}`;
  if (preview.value?.kind === 'RECOVERY') return `恢复登录 · ${server}`;
  return `加入 ${preview.value?.groupName || server}`;
});
const subtitle = computed(() => {
  switch (preview.value?.kind) {
    case 'OWNER_LOGIN':
    case 'ACTIVATE': return props.currentServer;
    case 'RECOVERY': return '回到熟悉的小队';
    default: return '一起开黑，一起看';
  }
});
const action = computed(() => {
  switch (preview.value?.kind) {
    case 'OWNER_LOGIN': return '确认登录';
    case 'ACTIVATE': return '确认激活';
    case 'RECOVERY': return '恢复登录';
    default: return groupInvite.value ? '注册并加入' : '确认加入';
  }
});
const canRedeem = computed(() => !wrongLink.value && (preview.value?.status === 'PENDING'
  || (preview.value?.status === 'COMPLETED' && canRetryRedemption.value))
  && (!groupInvite.value || registrationAllowed.value));
const qqRegister = computed(() => !wrongLink.value && !props.currentUser && props.qqAvailable
  && preview.value?.kind === 'INVITE' && preview.value.status === 'PENDING'
  && (!groupInvite.value || registrationAllowed.value));
const closeInHeader = computed(() => !!props.currentUser
  || props.offer.server === props.currentServer && !canRedeem.value && !error.value);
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
    const result = await authRequest<AccessPreview>('access/preview', 'POST', { token: offerToken.value },
      AbortSignal.any([previewController.signal, AbortSignal.timeout(15_000)]));
    if (task !== generation) return;
    preview.value = result;
    if (result.status === 'COMPLETED') {
      const key = sessionStorage.getItem(`lycan:redeem:${offerToken.value}`);
      canRetryRedemption.value = key !== null && /^[A-Za-z0-9_-]{43}$/.test(key);
    }
  } catch (exception) { if (task === generation) error.value = exception instanceof Error ? exception.message : '链接检查失败'; }
}

function close() { if (!busy.value && !props.qqFinishing) emit('cancel'); }
watch(() => [offerToken.value, props.offer.server, props.currentServer], () => { void checkLink(); }, { immediate: true });
onMounted(() => heading.value?.focus());
onScopeDispose(() => { generation++; previewController?.abort(); });

async function join() {
  if (busy.value || props.qqBusy || props.currentUser || !canRedeem.value || !preview.value) return;
  busy.value = true;
  error.value = '';
  const token = offerToken.value;
  const task = generation;
  const kind = preview.value.kind;
  try {
    const result = await authRequest<{ sessionToken?: string; user: AuthUser }>('access/redeem', 'POST', {
      token, redemptionKey: redemptionKey(token),
    });
    if (task !== generation) return;
    // 服务端兑换已完成；临时重试凭据清理失败不能把成功登录误报为兑换失败。
    try { sessionStorage.removeItem(`lycan:redeem:${token}`); }
    catch { console.warn('登录已完成，但本页临时重试凭据未能清理。'); }
    emit('joined', result, kind);
  } catch (exception) { if (task === generation) error.value = exception instanceof Error ? exception.message : '操作未完成，请重试'; }
  finally { busy.value = false; }
}

async function switchServer() {
  if (busy.value || props.currentUser) return;
  busy.value = true;
  try { await window.lycanDesktop?.prepareAccessLink({ ...props.offer }); }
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
        <p v-if="wrongLink">{{ groupInvite ? '这不是有效的群组邀请，请索取新链接。' : '请返回并粘贴服务器终端生成的服主链接。' }}</p>
        <p v-else-if="!canRedeem && preview.kind === 'OWNER_LOGIN'">登录链接已失效，请在服务器终端重新生成。</p>
        <p v-else-if="!canRedeem && preview.status === 'PENDING' && groupInvite && !registrationAllowed">此群组邀请只支持已有账号登录加入，不能注册新账号。</p>
        <p v-else-if="!canRedeem">链接已使用、过期或撤销，请联系服主获取新链接。</p>
        <p v-else-if="preview.kind === 'OWNER_LOGIN'">将登录当前服主的原账号。旧设备会退出登录，待确认的服主转让将自动取消。</p>
        <p v-else-if="preview.kind === 'ACTIVATE'">确认后将创建服主账号，你可以邀请和管理成员。</p>
        <p v-else-if="preview.kind === 'RECOVERY'">即将确认并恢复账号资料，旧设备将退出登录。</p>
        <p v-else-if="preview.groupName">注册后会直接加入 {{ preview.serverName }} 的「{{ preview.groupName }}」。</p>
        <p v-else>这是你的专属邀请，使用并加入 LycanSync 吧！</p>
        <p v-if="canRedeem && preview.kind === 'INVITE'">同一通话中的成员手动上传诊断报告时，服主可能看到你的昵称和账号 ID。</p>
        <button v-if="groupInvite && !wrongLink && preview.status === 'PENDING'" type="button" class="settings-button invitation-qq"
          :disabled="busy || qqFinishing" @click="emit('login-existing')">已有账号登录</button>
        <button v-if="qqRegister" type="button" class="settings-button invitation-qq"
          :disabled="busy || qqBusy" @click="emit('qq-login', offerToken)">用 QQ 注册</button>
      </template>
      <InlineFeedback v-else-if="!error" pending="正在检查邀请…" />
      <p v-else>暂时无法检查此链接，请重试。</p>
    </div>
    <InlineFeedback v-if="closeInHeader" :message="error" :pending="busy ? '正在处理…' : ''" />
    <footer v-else class="card-actions">
      <button type="button" class="settings-button" :disabled="busy || qqFinishing" @click="close">取消</button>
      <InlineFeedback class="card-feedback" :message="error || qqError" :pending="qqBusy ? '请在浏览器完成 QQ 授权…' : busy ? '正在处理…' : ''" />
      <button v-if="offer.server !== currentServer" type="button" class="confirm-button card-actions-end" :disabled="busy" @click="switchServer">连接并重启</button>
      <button v-else-if="canRedeem" type="button" class="confirm-button card-actions-end" :disabled="busy || qqBusy" @click="join">{{ action }}</button>
      <button v-else-if="error" type="button" class="confirm-button card-actions-end" :disabled="busy" @click="checkLink">重新检查</button>
    </footer>
  </section>
</template>

<style scoped>
.access-prompt { width: min(480px, 100%); padding: 24px; }
.access-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.access-header > div { min-width: 0; }
.access-header h1 { margin: 0; font-size: 22px; line-height: 32px; overflow-wrap: anywhere; }
.access-header p { overflow-wrap: anywhere; margin: 4px 0 0; font-size: 13px; line-height: 20px; }
.access-body { min-height: 64px; margin: 20px 0; }
.access-body p { margin: 0; color: var(--muted); font-size: 14px; line-height: 22px; overflow-wrap: anywhere; }
.invitation-qq { margin-top: 10px; }
@media (max-width: 420px) { .access-prompt { padding: 20px; } .access-header h1 { font-size: 20px; } }
</style>
