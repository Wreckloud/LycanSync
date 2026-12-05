<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, watch } from 'vue';
import { ApiRequestError, authRequest } from '../../auth/authApi';
import { useQqLogin } from '../../auth/useQqLogin';
import { useSettingsRead } from '../../settings/useSettingsRead';
import InlineFeedback from '../InlineFeedback.vue';
import DialogTransition from '../DialogTransition.vue';
import { keepDialogFocus } from '../dialogFocus';
import { useBackdropDismiss } from '../useBackdropDismiss';
import { useLoadingHint } from '../useLoadingHint';
import AccountLifecycleSettings from './AccountLifecycleSettings.vue';
import type { GroupDetail } from '../../group/groupApi';

const props = defineProps<{ active: boolean; leaving: boolean; administrator?: boolean; userId: string; nickname: string }>();
const emit = defineEmits<{ logout: []; notice: [message: string]; manageRecovery: []; groupUpdated: [group: GroupDetail]; groupRemoved: [id: string] }>();
interface QqBinding { bound: boolean; nickname: string; revision?: string | null }
const qqAvailable = ref(false);
const { value: binding, error: qqError, loading, refresh, clear } = useSettingsRead(async signal => {
  const options = await authRequest<{ qqAvailable: boolean }>('options', 'GET', undefined, signal);
  signal.throwIfAborted();
  qqAvailable.value = options.qqAvailable;
  return authRequest<QqBinding>('qq/binding', 'GET', undefined, signal);
}, '无法读取 QQ 绑定状态', () => { qqAvailable.value = false; });
function bindingChanged() {
  clear();
  if (props.active) return refresh();
}
defineExpose({ bindingChanged });
const qq = useQqLogin(() => {}, bindingChanged);
const unlinkTarget = ref<{ revision: string; nickname: string } | null>(null);
const unlinkDialog = ref<HTMLElement>();
const bindButton = ref<HTMLButtonElement>();
const unlinkError = ref('');
const unlinkBusy = ref(false);
const checkingRecovery = ref(false);
const recoveryCheckFailed = ref(false);
const needsRecovery = ref(false);
const bindingChangedDuringUnlink = ref(false);
let unlinkRequest: AbortController | undefined;
const backdropEvents = useBackdropDismiss(cancelUnlink);
const readingBinding = useLoadingHint(() => props.active && qqAvailable.value && loading.value && !binding.value);
const bindingDescription = computed(() => {
  if (readingBinding.value) return '正在读取绑定状态…';
  if (!binding.value) return loading.value ? '—' : '尚未确认绑定状态。';
  return binding.value.bound ? `已绑定 QQ · ${binding.value.nickname}` : '绑定 QQ，方便下次登录当前账号。';
});

async function openUnlink() {
  const current = binding.value;
  if (!current?.bound || !current.revision || props.leaving || qq.busy.value || unlinkTarget.value) return;
  unlinkTarget.value = { revision: current.revision, nickname: current.nickname };
  needsRecovery.value = false;
  recoveryCheckFailed.value = false;
  bindingChangedDuringUnlink.value = false;
  unlinkError.value = '';
  if (props.administrator) void checkRecovery();
  await nextTick();
  unlinkDialog.value?.focus();
}

async function checkRecovery() {
  if (checkingRecovery.value || !unlinkTarget.value) return;
  const request = unlinkRequest = new AbortController();
  checkingRecovery.value = true;
  recoveryCheckFailed.value = false;
  unlinkError.value = '';
  try {
    const status = await authRequest<{ administrator: boolean; recoveryConfigured: boolean }>('account', 'GET', undefined, request.signal);
    if (!request.signal.aborted) needsRecovery.value = status.administrator && !status.recoveryConfigured;
  } catch (reason) {
    if (!request.signal.aborted) {
      recoveryCheckFailed.value = true;
      unlinkError.value = reason instanceof Error ? reason.message : '无法确认恢复密码设置。';
    }
  } finally {
    if (unlinkRequest === request) { checkingRecovery.value = false; unlinkRequest = undefined; }
  }
}

function cancelUnlink() {
  if (unlinkBusy.value) return;
  unlinkRequest?.abort();
  unlinkRequest = undefined;
  checkingRecovery.value = false;
  unlinkTarget.value = null;
}

function manageRecovery() {
  cancelUnlink();
  emit('manageRecovery');
}

async function confirmUnlink() {
  const target = unlinkTarget.value;
  if (!target || unlinkBusy.value || checkingRecovery.value || recoveryCheckFailed.value
    || needsRecovery.value || bindingChangedDuringUnlink.value || props.leaving) return;
  const request = unlinkRequest = new AbortController();
  unlinkBusy.value = true;
  unlinkError.value = '';
  try {
    const result = await authRequest<QqBinding>('qq/binding', 'DELETE', { revision: target.revision }, request.signal);
    if (request.signal.aborted) return;
    clear();
    binding.value = result;
    unlinkTarget.value = null;
    emit('notice', '已解除 QQ 绑定。');
  } catch (reason) {
    if (request.signal.aborted) return;
    if (reason instanceof ApiRequestError && reason.status === 409) {
      bindingChangedDuringUnlink.value = true;
      void refresh();
    }
    unlinkError.value = reason instanceof Error ? reason.message : '无法解除 QQ 绑定，请重试。';
  } finally {
    if (unlinkRequest === request) { unlinkBusy.value = false; unlinkRequest = undefined; }
  }
}

watch(() => props.active, (active) => {
  if (!active) { qq.cancel(); cancelUnlink(); return; }
  qq.error.value = '';
  void refresh();
}, { immediate: true });
onScopeDispose(() => unlinkRequest?.abort());
</script>

<template>
  <section class="settings-section account-settings">
    <h2>账号操作</h2>
    <section v-if="qqAvailable || binding?.bound" class="settings-block account-operation">
      <div class="settings-action-row qq-binding-row"><h3>绑定第三方账号</h3>
        <span class="settings-actions settings-control settings-control-buttons">
          <button v-if="qqAvailable && binding && !binding.bound" ref="bindButton" type="button" class="settings-button qq-login-button"
            :disabled="leaving || qq.busy.value || !!qqError" @click="qq.start(true)">绑定 QQ</button>
          <button v-if="binding?.bound && binding.revision" type="button" :disabled="leaving || loading || qq.busy.value || !!qqError" @click="openUnlink">解除绑定</button>
          <button v-if="qq.busy.value" type="button" :disabled="qq.finishing.value" @click="qq.cancel">取消等待</button>
        </span>
      </div>
      <p>{{ bindingDescription }}</p>
      <InlineFeedback :message="qq.error.value || qqError" :status="qq.busy.value && !qq.finishing.value ? '请在浏览器确认 QQ 绑定' : ''"
        :pending="qq.finishing.value ? '正在确认绑定…' : ''" />
    </section>
    <InlineFeedback v-if="!qqAvailable && !binding?.bound" :message="qqError" />
    <button v-if="qqError" type="button" :disabled="loading || leaving || qq.busy.value" @click="refresh">重试</button>
    <section class="settings-block account-operation">
      <div class="settings-action-row"><h3>退出当前账号</h3>
        <button type="button" class="settings-button settings-control" :disabled="leaving" @click="emit('logout')">退出登录</button></div>
      <p>返回登录页，并记住此账号，方便下次登录。</p>
    </section>
    <AccountLifecycleSettings :active="active" :leaving="leaving" :administrator="administrator" :user-id="userId" :nickname="nickname" section="account"
      @notice="emit('notice', $event)" @group-updated="emit('groupUpdated', $event)" @group-removed="emit('groupRemoved', $event)" />
    <DialogTransition :focus-fallback="bindButton">
      <div v-if="unlinkTarget" class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="cancelUnlink">
        <section ref="unlinkDialog" class="dialog-panel" role="dialog" aria-modal="true" aria-labelledby="qq-unlink-title"
          aria-describedby="qq-unlink-description" tabindex="-1" @keydown="keepDialogFocus">
          <header><h2 id="qq-unlink-title">解除 QQ 绑定？</h2>
            <p id="qq-unlink-description">解除「{{ unlinkTarget.nickname }}」的绑定后，当前登录会保留。以后无法用这个 QQ 登录原账号。</p>
          </header>
          <p v-if="needsRecovery">请先在「服主管理」设置恢复密码，以便下次登录。</p>
          <p v-else>{{ administrator
            ? '需要找回账号时，可使用服主恢复密码。'
            : '换绑请在当前登录中完成。若之后无法登录，请联系服主获取恢复链接。' }}</p>
          <footer class="card-actions">
            <button type="button" :disabled="unlinkBusy" @click="cancelUnlink">取消</button>
            <InlineFeedback class="card-feedback" :message="unlinkError"
              :pending="checkingRecovery ? '正在检查恢复方式…' : unlinkBusy ? '正在解除绑定…' : ''" />
            <button v-if="needsRecovery" type="button" class="confirm-button card-actions-end" @click="manageRecovery">前往服主管理</button>
            <button v-else-if="recoveryCheckFailed"
              type="button" class="confirm-button card-actions-end" @click="checkRecovery">重试检查</button>
            <button v-else type="button" class="confirm-button card-actions-end"
              :disabled="checkingRecovery || unlinkBusy || bindingChangedDuringUnlink || leaving" @click="confirmUnlink">解除绑定</button>
          </footer>
        </section>
      </div>
    </DialogTransition>
  </section>
</template>

<style scoped>
.account-settings { max-width: 820px; }
.qq-binding-row { min-height: var(--button-height); }
@media (max-width: 520px) { .account-operation .settings-action-row { align-items: flex-start; } }
</style>
