<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue';
import { multiDeviceEnabled } from '../../auth/multiDevice';
import LoginDevices from './LoginDevices.vue';
import { X } from '@lucide/vue';
import { authRequest, setBrowserSession } from '../../auth/authApi';
import InlineFeedback from '../InlineFeedback.vue';
import OwnerCommand from '../OwnerCommand.vue';
import { OWNER_LOGIN_COMMAND } from '../../auth/accountAccess';
import DialogTransition from '../DialogTransition.vue';
import { useBackdropDismiss } from '../useBackdropDismiss';
import { keepDialogFocus } from '../dialogFocus';
import GroupManagementDialog from '../GroupManagementDialog.vue';
import OwnerTransferDialog, { type PendingOwnerTransfer } from '../OwnerTransferDialog.vue';
import { findGroup, type GroupDetail } from '../../group/groupApi';

const props = defineProps<{ active: boolean; leaving: boolean; administrator?: boolean; section: 'account' | 'owner'; userId?: string; nickname?: string }>();
const emit = defineEmits<{ groupUpdated: [group: GroupDetail]; groupRemoved: [id: string]; notice: [message: string] }>();
interface LifecycleStatus {
  administrator: boolean;
  ownedGroups: { id: string; name: string }[];
  incomingTransfer: { ownerNickname: string; expiresAt: string } | null;
  transferTargetId: string | null;
  outgoingTransfer: PendingOwnerTransfer | null;
}
const status = ref<LifecycleStatus | null>(null);
const expanded = ref<'transfer' | 'close' | 'accept' | null>(null);
const closingAccount = ref(false);
const closeConfirmation = ref('');
const closeNameMatches = computed(() => !!props.nickname && closeConfirmation.value === props.nickname);
const busy = ref(false);
const loading = ref(false);
const management = ref<{ group: GroupDetail; mode: 'transfer' | 'dissolve' | 'resolve' } | null>(null);
const resolvingGroups = ref(false);
const groupProcessing = ref(false);
const groupNames = computed(() => status.value?.ownedGroups.map(group => group.name).join('、') ?? '');
const canClose = computed(() => !!status.value && !loading.value && !status.value.administrator && !status.value.ownedGroups.length);
const error = ref('');
const closeDialog = ref<HTMLElement | null>(null);
const acceptDialog = ref<HTMLFormElement | null>(null);
const backdropEvents = useBackdropDismiss(() => toggle(null));
let revision = 0;
let disposed = false;
let request: AbortController | undefined;
let groupRequest: AbortController | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleClosureCheck() {
  clearTimeout(closeTimer);
  if (!disposed && props.active && expanded.value === 'close' && status.value?.transferTargetId && document.visibilityState === 'visible') {
    closeTimer = setTimeout(() => { if (busy.value || loading.value) scheduleClosureCheck(); else void refresh(); }, 5_000);
  }
}
async function refresh() {
  request?.abort();
  request = new AbortController();
  const current = ++revision;
  loading.value = true;
  error.value = '';
  try {
    const result = await authRequest<LifecycleStatus>('account', 'GET', undefined, request.signal);
    if (disposed || current !== revision) return;
    status.value = result;
  } catch (reason) {
    if (!disposed && current === revision && !request.signal.aborted) {
      status.value = null;
      error.value = reason instanceof Error ? reason.message : '无法读取账号状态';
    }
  } finally {
    if (!disposed && current === revision) { loading.value = false; scheduleClosureCheck(); }
  }
}
async function beginClose() {
  if (busy.value || props.leaving) return;
  toggle('close');
  closingAccount.value = expanded.value === 'close';
  if (!closingAccount.value) return;
  await refresh();
}
async function beginTransfer() {
  if (busy.value || props.leaving) return;
  const origin = expanded.value;
  await refresh();
  if (disposed || !props.active || expanded.value !== origin || !status.value?.administrator) return;
  toggle('transfer');
}
async function manageGroup(id: string, mode: 'transfer' | 'dissolve' | 'resolve') {
  if (busy.value || props.leaving || !props.userId) return;
  groupRequest?.abort();
  const current = new AbortController();
  groupRequest = current;
  error.value = '';
  try {
    const group = await findGroup(id, current.signal);
    if (!current.signal.aborted && props.active) { management.value = { group, mode }; resolvingGroups.value = true; return true; }
  } catch (reason) {
    if (!current.signal.aborted) error.value = reason instanceof Error ? reason.message : '无法读取群组，请重试。';
  }
  return false;
}
async function groupUpdated(group: GroupDetail) {
  emit('groupUpdated', group);
  await nextGroup();
}
async function groupRemoved(id: string) {
  emit('groupRemoved', id);
  await nextGroup();
}
async function nextGroup() {
  groupProcessing.value = true;
  await refresh();
  if (disposed || !props.active || !resolvingGroups.value) { groupProcessing.value = false; return; }
  const next = status.value?.ownedGroups[0];
  if (next) {
    if (!await manageGroup(next.id, 'resolve')) management.value = null;
  } else management.value = null;
  if (!management.value) resolvingGroups.value = false;
  groupProcessing.value = false;
}
function closeManagement() {
  groupRequest?.abort(); management.value = null; resolvingGroups.value = false;
}
function toggle(section: typeof expanded.value) {
  if (busy.value) return;
  groupRequest?.abort();
  management.value = null; resolvingGroups.value = false;
  const returning = section === null && closingAccount.value && expanded.value !== 'close';
  expanded.value = returning ? 'close' : expanded.value === section ? null : section;
  if (!expanded.value) closingAccount.value = false;
  closeConfirmation.value = ''; error.value = '';
  if (returning) void refresh();
}
async function submit(operation: 'accept' | 'cancel' | 'close') {
  if (busy.value || props.leaving || !status.value) return;
  if (operation === 'close' && (!canClose.value || !closeNameMatches.value)) return;
  busy.value = true; error.value = '';
  const current = revision;
  try {
    if (operation === 'accept') await authRequest('account/transfer/accept', 'POST');
    if (operation === 'cancel') await authRequest('account/transfer', 'DELETE');
    if (operation === 'close') await authRequest('account/close', 'POST', { confirmation: closeConfirmation.value });
    if (disposed || current !== revision) return;
    closeConfirmation.value = '';
    expanded.value = null;
    if (operation === 'close') {
      setBrowserSession(null);
      window.dispatchEvent(new Event('lycan:unauthorized'));
      return;
    }
    if (operation === 'accept') emit('notice', '已接任服主。');
    if (operation === 'cancel') emit('notice', '已拒绝转让。');
    await refresh();
    if (operation === 'accept') window.dispatchEvent(new Event('lycan:account-updated'));
  } catch (reason) {
    if (!disposed && current === revision) {
      const message = reason instanceof Error ? reason.message : '操作未完成，请重试。';
      if (operation === 'close') await refresh();
      if (!disposed && props.active) error.value = message;
    }
  } finally { if (!disposed) busy.value = false; }
}
watch(() => [expanded.value, props.active] as const, async ([section, active]) => {
  scheduleClosureCheck();
  if (!section || !active) return;
  await nextTick();
  if (section === 'close') closeDialog.value?.focus();
  else if (section === 'accept') acceptDialog.value?.focus();
});
watch(() => [props.active, props.administrator, props.section] as const, ([active]) => {
  closeConfirmation.value = '';
  expanded.value = null; closingAccount.value = false; resolvingGroups.value = false;
  if (active) { error.value = ''; void refresh(); }
  else { revision++; request?.abort(); groupRequest?.abort(); management.value = null; loading.value = false; }
}, { immediate: true });
function closureVisibilityChanged() {
  if (document.visibilityState === 'visible' && props.active && expanded.value === 'close' && !busy.value && !loading.value) void refresh();
  else clearTimeout(closeTimer);
}
onMounted(() => document.addEventListener('visibilitychange', closureVisibilityChanged));
onScopeDispose(() => { document.removeEventListener('visibilitychange', closureVisibilityChanged); clearTimeout(closeTimer); disposed = true; revision++; request?.abort(); groupRequest?.abort(); closeConfirmation.value = ''; });
</script>

<template>
  <section class="settings-block lifecycle-settings" :class="{ 'account-operation': section === 'account' }">
    <template v-if="section === 'owner' && status?.administrator">
      <h2>服主账号</h2>
      <div class="settings-toggle-group owner-account-actions">
        <div class="settings-action-row">
          <div><strong>服主登录</strong>
            <small>换设备时，在服务器部署目录运行以下命令，生成一次性登录链接。</small>
            <OwnerCommand :command="OWNER_LOGIN_COMMAND" />
          </div>
        </div>
        <div class="settings-action-row">
          <div><strong>转让服主</strong><small>选择接任人后，在服务器终端确认发起转让。</small></div>
          <button type="button" :disabled="busy || loading || leaving" @click="beginTransfer">转让服主</button>
        </div>
      </div>
    </template>
    <LoginDevices v-if="section === 'account' && active && multiDeviceEnabled()" :disabled="leaving || busy" />
    <template v-if="section === 'account' && status?.incomingTransfer">
      <h2>接任服主</h2><p>{{ status.incomingTransfer.ownerNickname }} 希望将服主转让给你。请先确认已接管服务器。</p>
      <button type="button" class="settings-button settings-control" :disabled="busy || leaving" @click="toggle('accept')">查看转让</button>
    </template>
    <template v-if="section === 'account'">
      <div class="settings-action-row"><h3>注销账号</h3>
        <button type="button" class="settings-button account-danger settings-control" :disabled="busy || leaving" @click="beginClose">注销账号</button>
      </div>
      <p>注销后无法再次登录，头像和签名会清除，昵称改为“账号已注销”。消息和共同语音记录会保留。</p>
      <p v-if="status?.administrator || status?.ownedGroups.length" class="closure-requirements">
        <span v-if="status?.administrator">请先完成服主转让，再注销账号。</span>
        <span v-if="status?.ownedGroups.length">请先转让或解散名下的 {{ status.ownedGroups.length }} 个群组。</span>
      </p>
    </template>
    <InlineFeedback v-if="!expanded" :message="error" :pending="busy ? '正在处理…' : ''" />
    <button v-if="!expanded && error && !status" type="button" :disabled="busy" @click="refresh">重新读取</button>
  </section>
  <DialogTransition>
    <OwnerTransferDialog v-if="expanded === 'transfer' && active && status?.administrator" :initial-offer="status.outgoingTransfer" :disabled="busy || leaving" :returning="closingAccount"
      @close="toggle(null)" @changed="refresh" @notice="emit('notice', $event)" />
  </DialogTransition>
  <DialogTransition>
    <div v-if="expanded === 'accept' && active && status?.incomingTransfer" class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="toggle(null)">
      <form ref="acceptDialog" class="account-lifecycle-dialog" role="dialog" aria-modal="true" aria-label="接任服主" tabindex="-1" @keydown="keepDialogFocus" @submit.prevent="submit('accept')">
        <header class="lifecycle-heading">
          <h2>接任服主</h2>
          <button type="button" class="dialog-close" :disabled="busy" @click="toggle(null)"><X :size="16" aria-hidden="true" /><span>关闭</span></button>
        </header>
        <p>{{ status.incomingTransfer.ownerNickname }} 邀请你接任服主，管理这个服务器。</p>
        <p>请在 {{ new Date(status.incomingTransfer.expiresAt).toLocaleString() }} 前接受。确认后立即交接权限，原服主将成为普通成员。</p>
        <p>请确认已接管服务器并收回原服主的终端权限。能操作终端的人可以登录你的服主账号。</p>
        <div class="card-actions">
          <button type="button" class="settings-button is-danger" :disabled="busy || leaving" @click="submit('cancel')">拒绝</button>
          <InlineFeedback class="card-feedback" :message="error" :pending="busy ? '正在处理…' : ''" />
          <button class="confirm-button card-actions-end" :disabled="busy || leaving">确认接任</button>
        </div>
      </form>
    </div>
  </DialogTransition>
  <DialogTransition>
    <div v-if="expanded === 'close' && active && !resolvingGroups" class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="toggle(null)">
      <section ref="closeDialog" class="account-lifecycle-dialog" role="dialog" aria-modal="true" aria-label="注销账号" tabindex="-1" @keydown="keepDialogFocus">
        <header class="lifecycle-heading"><h2>注销账号</h2><button v-if="!canClose" type="button" class="dialog-close" :disabled="busy" @click="toggle(null)"><X :size="16" aria-hidden="true" /><span>关闭</span></button></header>
        <p>{{ canClose ? '注销后无法再次登录，此操作不能撤回。' : '完成下面的事项后，即可继续注销。' }}</p>
        <p v-if="canClose">注销后会解除已绑定的 QQ，历史消息和共同语音记录会保留。</p>
          <div v-if="status?.administrator" class="settings-action-row">
            <div><strong>服主转让</strong><small>{{ status.transferTargetId ? '等待接任者确认后，才能继续注销。' : '由另一位成员接任服主后，再继续注销。' }}</small></div>
            <button type="button" :disabled="busy || loading || leaving" @click="beginTransfer">{{ status.transferTargetId ? '查看转让' : '去转让服主' }}</button>
          </div>
          <div v-if="status?.ownedGroups.length" class="closure-groups">
            <p>这些群聊需要处理，可转交给群成员或解散群组：</p>
            <p class="closure-group-names" :title="groupNames">{{ groupNames }}</p>
            <button type="button" :disabled="busy || loading || leaving" @click="manageGroup(status.ownedGroups[0].id, 'resolve')">处理群组</button>
          </div>
        <InlineFeedback :message="error" :pending="busy ? '正在处理…' : loading ? '正在检查注销条件…' : ''" />
        <form v-if="canClose" class="lifecycle-form" @submit.prevent="submit('close')">
          <label class="settings-field" for="close-account-confirmation">请输入你的昵称“{{ nickname }}”确认，此操作不能撤回
            <input id="close-account-confirmation" v-model="closeConfirmation" required maxlength="32" :disabled="busy || leaving" autocomplete="off" />
          </label>
          <div class="card-actions"><button type="button" :disabled="busy" @click="toggle(null)">取消</button><button class="settings-button account-danger card-actions-end" :disabled="busy || leaving || !closeNameMatches">确认注销</button></div>
        </form>
      </section>
    </div>
  </DialogTransition>
  <DialogTransition>
    <GroupManagementDialog v-if="management && userId" :key="management.group.id" :group="management.group" :mode="management.mode" :user-id="userId"
      :remaining="status?.ownedGroups.length" :pending="groupProcessing" @notice="emit('notice', $event)" @updated="groupUpdated" @removed="groupRemoved" @close="closeManagement" />
  </DialogTransition>
</template>

<style scoped>
.lifecycle-settings { display: grid; gap: 12px; }
.owner-account-actions .owner-command { margin-top: 6px; }
.owner-account-actions { grid-template-columns: minmax(0, 1fr) max-content; }
.owner-account-actions > .settings-action-row { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; }
.lifecycle-settings p { margin: 0; color: var(--muted); line-height: 1.6; }
.lifecycle-settings > button { justify-self: start; }
.lifecycle-form { display: grid; gap: 12px; padding-top: 12px; max-width: 480px; }
.account-danger { color: var(--danger); }
.closure-requirements > span { display: block; }
.closure-groups { display: grid; gap: 8px; min-width: 0; }
.closure-group-names { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.account-lifecycle-dialog { display: grid; gap: 12px; width: min(420px, calc(100vw - 32px)); max-height: calc(100vh - 32px); overflow-y: auto; box-sizing: border-box; padding: 24px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); font-size: 14px; line-height: 22px; }
.account-lifecycle-dialog p { margin: 0; color: var(--muted); }
.account-lifecycle-dialog h2 { margin: 0 0 4px; font-size: 22px; line-height: 32px; }
.lifecycle-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
@media (max-width: 420px) { .account-lifecycle-dialog { padding: 20px; } }
</style>
