<script setup lang="ts">
import { androidChat, androidLab, androidQq, androidSession, handleAndroidBack } from './androidChat';
import { multiDeviceEnabled, setMultiDeviceEnabled } from './auth/multiDevice';
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import { ChevronDown, Minus, Square, UserRound, X } from '@lucide/vue';
import App from './App.vue';
import AccountAccessPrompt from './components/AccountAccessPrompt.vue';
import WelcomeProfile from './components/WelcomeProfile.vue';
import StartupUpdate from './components/StartupUpdate.vue';
import AppNotice from './components/AppNotice.vue';
import InlineFeedback from './components/InlineFeedback.vue';
import LogoutConfirmDialog from './components/LogoutConfirmDialog.vue';
import DialogTransition from './components/DialogTransition.vue';
import ExpandSection from './components/ExpandSection.vue';
import ManualAccessLink from './components/ManualAccessLink.vue';
import OwnerRecoveryCard from './components/OwnerRecoveryCard.vue';
import DeviceLoginCard from './components/DeviceLoginCard.vue';
import CacheSettings from './components/settings/CacheSettings.vue';
import type { EntryOffer } from './auth/accountAccess';
import { groupInvitationUrl } from './group/groupInvitation';
import {
  ApiRequestError,
  authRequest,
  authenticatedFetch,
  setBrowserSession,
  type AuthSessionStatus,
  type AuthUser,
  type ProfileUpdate,
} from './auth/authApi';
import { sendPresenceHeartbeat } from './presence/presenceApi';
import { useIdentityTransition } from './profile/useIdentityTransition';
import { useQqLogin } from './auth/useQqLogin';
import { clearRemovedAccountCache } from './cache/localCache';

const desktop = window.lycanDesktop;
const application = ref<InstanceType<typeof App> | null>(null);
if (androidChat) {
  const back = (event: Event) => handleAndroidBack(event, () => application.value?.returnToChat() ?? false);
  window.addEventListener('lycan:android-back', back);
  onScopeDispose(() => window.removeEventListener('lycan:android-back', back));
}
const pageOrigin = window.location.origin;
const SESSION_HEARTBEAT_INTERVAL_MS = 20_000;
const user = ref<AuthUser | null>(null);
const entryUser = ref<AuthUser | null>(null);
const autoLogin = ref(true);
const manualEntryRequired = ref(false);
const storedOnDevice = ref(false);
const preferenceSaving = ref(false);
const removeConfirm = ref(false);
const removing = ref(false);
const serverLoginRequired = ref(false);
let clearRequest: AbortController | null = null;
const logoutTarget = ref<{ id: string; impact: string } | null>(null);
const logoutBusy = ref(false);
const ready = ref(false);
const reconnecting = ref(false);
const qqAvailable = ref(false);
const initialized = ref<boolean | null>(null);
const recoveryOpen = ref(false);
const pairingOpen = ref(false);
const accessOffer = ref<EntryOffer | null>(null);
const groupInvitation = ref('');
const onboarding = ref(false);
const error = ref('');
const submitting = ref(false);
const checkingLink = ref(false);
const windowMaximized = ref(false);
const serverAddress = ref('');
const serverEditable = ref(false);
const serverSaving = ref(false);
const serverError = ref('');
const startupChecking = ref(Boolean(desktop));
const updateState = ref<StartupUpdateState | null>(null);
const manualUpdateActive = computed(() => Boolean(user.value && updateState.value?.intent === 'manual'
  && ['checking', 'downloading', 'preparing', 'installing'].includes(updateState.value.phase)));
const updateWarning = ref('');
const moreOpen = ref(false);
const applicationReady = ref(false);
watch(() => user.value?.id, () => { applicationReady.value = false; }, { flush: 'sync' });
let disposed = false;
// 同一账号重新认证也会更换响应资格，不能只比较账号 ID。
let sessionRevision = 0;
let cleanedSessionRevision = -1;
let sessionHeartbeat: number | null = null;
let sessionHeartbeatInFlight = false;
let logoutInProgress = false;
let initializationRequest: AbortController | null = null;
const qq = useQqLogin(async result => {
  const redeemedGroup = accessOffer.value && 'groupCode' in accessOffer.value;
  acceptSession(result);
  accessOffer.value = null;
  if (redeemedGroup && result.newAccount) groupInvitation.value = '';
  onboarding.value = result.newAccount;
  autoLogin.value = true;
  manualEntryRequired.value = true;
  if (desktop) {
    try { await desktop.setAutoLogin(result.user.id, true, true); }
    catch { autoLogin.value = false; error.value = '自动登录设置保存失败，请手动登录后重试。'; }
  }
});

useIdentityTransition(() => ({
  id: (user.value ?? entryUser.value)?.id ?? null,
  phase: startupChecking.value || accessOffer.value ? null
    : user.value ? (applicationReady.value ? 'main' : 'loading')
      : logoutBusy.value ? 'leaving' : onboarding.value ? 'profile' : 'account',
}));

function expired(event?: Event) {
  const accountId = (user.value ?? entryUser.value)?.id;
  const revision = ++sessionRevision;
  // 匿名探测 /me 也会返回 401。主动清除由原操作等待并报告结果。
  if (event && !(removing.value && removeConfirm.value) && (accountId || desktop || storedOnDevice.value)) {
    void clearRemovedAccountCache(accountId).catch(() => {
      if (!disposed && revision === sessionRevision) error.value += '本机缓存未清理，请在「更多」中重试。';
    });
  }
  initializationRequest?.abort();
  user.value = null;
  entryUser.value = null;
  onboarding.value = false;
  if (androidChat && event && storedOnDevice.value && androidSession) {
    storedOnDevice.value = !androidSession.clear();
    if (storedOnDevice.value) error.value = '登录已失效，请在「更多」中清除本机登录凭据。';
  }
  if (event && event instanceof CustomEvent && typeof event.detail === 'string') error.value = event.detail;
}
function receiveEntryOffer(offer: EntryOffer) {
  if (accessOffer.value || logoutInProgress || removing.value || pairingOpen.value || qq.busy.value) return;
  if ('groupCode' in offer) {
    // 保留邀请，登录后仍走原有入群确认；未登录时先预览并允许选择已有账号登录或注册并加入。
    groupInvitation.value = groupInvitationUrl(offer.server, offer.groupCode);
  }
  // 当前确认未结束前不切换链接，避免两次兑换的响应互相覆盖。
  if (!user.value && !entryUser.value) accessOffer.value = offer;
}
const removeAccessLink = desktop?.onAccessLink((offer) => {
  if (!('groupCode' in offer)) { receiveEntryOffer(offer); return; }
  // 领取主进程的邀请，避免下次启动更新或重建窗口时重新弹出。
  void desktop.getAccessLink().then((pending) => { if (pending && !disposed) receiveEntryOffer(pending); })
    .catch(() => { error.value = '无法读取邀请链接，请从网页重新打开。'; });
});
const removeMaximizedChange = desktop?.onMaximizedChange((maximized) => { windowMaximized.value = maximized; });
const removeUpdateState = desktop?.onUpdateState((state) => { updateState.value = state; });
const removeClose = desktop?.onClose(() => { if (!user.value && !logoutInProgress) desktop.finishClose(); });
void desktop?.isMaximized().then((maximized) => { windowMaximized.value = maximized; }).catch(() => undefined);
window.addEventListener('lycan:unauthorized', expired);
const accountUpdated = () => { void verifyCurrentSession(); };
window.addEventListener('lycan:account-updated', accountUpdated);
onScopeDispose(() => {
  disposed = true;
  initializationRequest?.abort();
  if (sessionHeartbeat !== null) window.clearInterval(sessionHeartbeat);
  clearRequest?.abort();
  removeMaximizedChange?.();
  removeClose?.();
  removeAccessLink?.();
  removeUpdateState?.();
  window.removeEventListener('lycan:unauthorized', expired);
  window.removeEventListener('lycan:account-updated', accountUpdated);
});

async function initialize(automatic = false) {
  if (disposed) return;
  initializationRequest?.abort();
  const request = new AbortController();
  initializationRequest = request;
  reconnecting.value = !!desktop && !automatic && !!error.value && !entryUser.value;
  error.value = '';
  // 整次桌面启动只补读一次，保留已取得的登录方式，不重放任何写操作。
  let canRetry = automatic && !!desktop;
  async function readLogin<T>(stage: 'loginOptions' | 'loginSession', read: () => Promise<T>, retry = false): Promise<T> {
    const startedAt = performance.now();
    const trigger = retry ? 'retry' : automatic ? 'startup' : 'manual';
    try {
      const result = await read();
      if (!request.signal.aborted) desktop?.reportStartupTiming?.(stage, performance.now() - startedAt,
        { trigger, outcome: result === null ? 'noSession' : 'success' });
      return result;
    } catch (reason) {
      if (request.signal.aborted || !desktop) throw reason;
      const httpStatus = reason instanceof ApiRequestError ? reason.status : undefined;
      const timeout = httpStatus === 504 || (reason instanceof Error && reason.name === 'TimeoutError');
      desktop.reportStartupTiming?.(stage, performance.now() - startedAt, {
        trigger, httpStatus, outcome: timeout ? 'timeout' : httpStatus ? 'httpError' : reason instanceof TypeError ? 'networkError' : 'failed',
      });
      if (timeout && canRetry) {
        canRetry = false;
        reconnecting.value = true;
        return readLogin(stage, read, true);
      }
      if (timeout) throw new Error('连接服务器超时，请重新连接。');
      if (reason instanceof TypeError) throw new Error('无法连接服务器，请检查网络后重试。');
      throw reason;
    }
  }
  try {
    setMultiDeviceEnabled(false);
    if (androidChat) {
      initialized.value = null;
      qqAvailable.value = false;
      if (androidSession && !entryUser.value && sessionRevision === 0) {
        const token = androidSession.restore();
        storedOnDevice.value = token !== '';
        if (token === null) throw new Error('无法读取本机登录信息，请重试或在「更多」中清除本机登录凭据。');
        setBrowserSession(token || null);
        manualEntryRequired.value = !!token && androidSession.requiresLogin();
      }
    }
    const options = await readLogin('loginOptions', () =>
      authRequest<{ multiDevice?: boolean; mode: 'invite'; qqAvailable?: boolean; initialized?: boolean }>('options', 'GET', undefined, request.signal));
    if (request.signal.aborted) return;
    if (options.mode !== 'invite') throw new Error('服务器尚未启用邀请登录，请联系服主。');
    if (androidChat && options.initialized !== true) throw new Error('服务器尚未激活，请联系服主。');
    setMultiDeviceEnabled(options.multiDevice === true);
    qqAvailable.value = Boolean(options.qqAvailable && (!androidChat || androidQq));
    initialized.value = typeof options.initialized === 'boolean' ? options.initialized : null;
    // 只让服务器确认账号和有效期，不缓存上次的身份或权限。
    const restoredUser = await readLogin('loginSession', async (): Promise<AuthUser | null> => {
      const response = await authenticatedFetch('/api/auth/me', {
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
      });
      if (request.signal.aborted || response.status === 401) return null;
      if (!response.ok) throw new ApiRequestError(response.status, 'SESSION_RESTORE_FAILED', '无法恢复登录，请稍后重试。');
      const account: AuthUser = await response.json();
      if (!account?.id) throw new Error('无法恢复登录，请稍后重试。');
      return account;
    });
    if (request.signal.aborted) return;
    if (restoredUser) {
      qq.cancel();
      entryUser.value = restoredUser;
      const previousPreference = autoLogin.value;
      autoLogin.value = false;
      const preference = desktop ? await desktop.getAutoLogin(restoredUser.id)
        : { enabled: previousPreference, manualEntryRequired: manualEntryRequired.value };
      // 只有进程启动可自动进入；退出、重连和勾选设置都只更新账号确认页。
      if (!request.signal.aborted) {
        autoLogin.value = preference.enabled;
        manualEntryRequired.value = preference.manualEntryRequired;
        entryUser.value = restoredUser;
        if (accessOffer.value && 'groupCode' in accessOffer.value) accessOffer.value = null;
        if (automatic && preference.enabled && !preference.manualEntryRequired && !accessOffer.value) { user.value = restoredUser; entryUser.value = null; }
      }
    }
    else entryUser.value = null;
  } catch (exception) {
    if (!request.signal.aborted) {
      error.value = androidChat && exception instanceof TypeError
        ? androidLab ? '连接不到本地测试服，请检查电脑上的联测服务和设备连接。' : '连接不到服务器，请检查网络后重试。'
        : exception instanceof Error ? exception.message : '无法连接服务器';
    }
  } finally {
    if (initializationRequest === request) {
      initializationRequest = null;
      reconnecting.value = false;
      if (!disposed) ready.value = true;
    }
  }
}

function acceptSession(result: { sessionToken?: string; user: AuthUser }) {
  if (!desktop) {
    if (!result.sessionToken) throw new Error('登录未完成，请重试。');
    setBrowserSession(result.sessionToken);
    if (androidChat && androidSession) {
      storedOnDevice.value = androidSession.remember(result.sessionToken);
      if (!storedOnDevice.value) error.value = '本次可以登录，但未能保存账号。关闭应用后需要重新登录。';
    }
  }
  sessionRevision++;
  qq.cancel();
  initializationRequest?.abort();
  entryUser.value = result.user;
  user.value = null;
}
async function completeAccess(result: { sessionToken?: string; user: AuthUser }, kind: string) {
  const redeemedGroup = accessOffer.value && 'groupCode' in accessOffer.value;
  acceptSession(result);
  accessOffer.value = null;
  if (redeemedGroup) groupInvitation.value = '';
  recoveryOpen.value = false;
  initialized.value = true;
  onboarding.value = kind === 'ACTIVATE' || kind === 'INVITE';
  autoLogin.value = true;
  manualEntryRequired.value = true;
  if (desktop) {
    preferenceSaving.value = true;
    try { await desktop.setAutoLogin(result.user.id, true, true); }
    catch { autoLogin.value = false; error.value = '自动登录设置保存失败，请重新选择后手动登录。'; }
    finally { preferenceSaving.value = false; }
  }
}

async function changeAutoLogin(event: Event) {
  const account = entryUser.value;
  if (!account || preferenceSaving.value || submitting.value || removing.value) return;
  const enabled = (event.target as HTMLInputElement).checked;
  const previous = autoLogin.value;
  autoLogin.value = enabled;
  preferenceSaving.value = true;
  error.value = '';
  try { if (desktop) await desktop.setAutoLogin(account.id, enabled, manualEntryRequired.value); }
  catch { autoLogin.value = previous; error.value = '自动登录设置保存失败，请重试。'; }
  finally { preferenceSaving.value = false; }
}

async function enterAccount() {
  if (!entryUser.value || submitting.value || preferenceSaving.value || logoutBusy.value || removing.value) return;
  const accountId = entryUser.value.id;
  submitting.value = true;
  error.value = '';
  let failureMessage = '通话资源尚未完全停止，请重试或重新打开应用。';
  try {
    // 退出失败或已换会话时仍要停掉旧资源，正常返回只需复核账号。
    if (desktop && cleanedSessionRevision !== sessionRevision) await desktop.returnToAccountEntry();
    await initialize();
    if (entryUser.value && !error.value && !disposed) {
      if (entryUser.value.id !== accountId) { error.value = '账号发生变化，请确认当前资料后重新尝试登录。'; return; }
      failureMessage = '登录设置保存失败，请检查安装目录权限后重试。';
      if (desktop) await desktop.setAutoLogin(entryUser.value.id, autoLogin.value, false);
      if (androidChat && storedOnDevice.value && !androidSession?.setManualLogin(false)) {
        error.value = '无法保存登录设置，请重试。';
        return;
      }
      if (disposed || !entryUser.value) return;
      manualEntryRequired.value = false;
      user.value = entryUser.value;
      entryUser.value = null;
    }
  } catch { error.value = failureMessage; }
  finally { submitting.value = false; }
}

async function verifyCurrentSession() {
  const requestUser = user.value;
  if (disposed || !requestUser || sessionHeartbeatInFlight) return;
  sessionHeartbeatInFlight = true;
  try {
    const session = await authRequest<AuthSessionStatus>('session');
    // 保存资料或重新登录后账号对象已更换，旧心跳不能覆盖新的资料与身份展示。
    if (disposed || user.value !== requestUser) return;
    if (requestUser.id === session.id
        && (requestUser.nickname !== session.nickname || requestUser.administrator !== session.administrator
          || requestUser.restrictionReason !== session.restrictionReason || requestUser.downloadsBlocked !== session.downloadsBlocked)) {
      user.value = { ...requestUser, nickname: session.nickname, administrator: session.administrator,
        restrictionReason: session.restrictionReason, downloadsBlocked: session.downloadsBlocked };
    }
  } catch {
    // 网络异常由下一次心跳重试；401 会由 authenticatedFetch 统一退出登录。
  } finally {
    sessionHeartbeatInFlight = false;
  }
}

async function saveProfile(profile: ProfileUpdate) {
  const currentUserId = (user.value ?? entryUser.value)?.id;
  const revision = sessionRevision;
  if (disposed || !currentUserId) throw new Error('当前未登录，请登录后再保存。');
  const updated = await authRequest<AuthUser>('me', 'PUT', profile);
  if (disposed || revision !== sessionRevision || (user.value ?? entryUser.value)?.id !== currentUserId) {
    throw new Error('登录状态已变化，请重新登录原账号查看保存结果。');
  }
  if (user.value) user.value = updated;
  else entryUser.value = updated;
  return updated;
}

watch(() => user.value?.id ?? null, (currentUserId) => {
  if (!logoutBusy.value && logoutTarget.value?.id !== currentUserId) logoutTarget.value = null;
  // 有效会话直接进入应用；打开邀请不能切换身份或遮住已有通话。
  if (currentUserId) {
    accessOffer.value = null;
    void verifyCurrentSession();
  }
  if (sessionHeartbeat !== null) window.clearInterval(sessionHeartbeat);
  sessionHeartbeat = currentUserId ? window.setInterval(() => {
    // 原登录被撤销或过期时，即使正在语音中也会及时收到 401 并退出。
    void verifyCurrentSession();
  }, SESSION_HEARTBEAT_INTERVAL_MS) : null;
});

function requestLogout() {
  if (!user.value || logoutInProgress || logoutBusy.value || logoutTarget.value) return;
  error.value = '';
  const impact = application.value?.logoutImpact() ?? '当前活动状态未知，退出会结束通话和共享。';
  if (impact) logoutTarget.value = { id: user.value.id, impact };
  else void confirmLogout(user.value);
}

async function confirmLogout(target: { id: string } | null = logoutTarget.value) {
  if (!target || logoutBusy.value || user.value?.id !== target.id) return;
  logoutBusy.value = true;
  try {
    await logout();
    if (user.value?.id !== target.id) logoutTarget.value = null;
  } finally { logoutBusy.value = false; }
}

async function logout() {
  // 先记住主动退出，避免清理途中进程被回收后又自动进入群聊。
  if (androidChat && storedOnDevice.value && !androidSession?.setManualLogin(true)) {
    if (user.value) logoutTarget.value = { id: user.value.id, impact: '' };
    error.value = '无法保存退出状态，请重试。';
    return;
  }
  const revision = ++sessionRevision;
  initializationRequest?.abort();
  error.value = '';
  const previousUser = user.value;
  const visibility = application.value?.prepareLogout();
  logoutInProgress = true;
  try {
    // 通知可与媒体清理并行，返回入口前仍等待旧会话的通知结束。
    const offline = sendPresenceHeartbeat('OFFLINE', null, AbortSignal.timeout(1_200), visibility).catch(() => undefined);
    try { await application.value?.releaseSession(); }
    finally {
      await offline;
      if (desktop) await desktop.returnToAccountEntry();
    }
    if (revision === sessionRevision) cleanedSessionRevision = revision;
  } catch {
    if (!disposed && revision === sessionRevision) error.value = '退出时发生问题，请关闭并重新打开应用。';
  } finally {
    // 会话失效期间仍完成资源清理，但旧退出结果不能恢复账号卡片。
    if (!disposed && revision === sessionRevision) {
      user.value = null;
      entryUser.value = previousUser;
      onboarding.value = false;
    }
    logoutInProgress = false;
  }
}

async function requestClearSession() {
  if (!ready.value || user.value || submitting.value || logoutBusy.value || removing.value || removeConfirm.value
    || preferenceSaving.value || qq.finishing.value || checkingLink.value) return;
  error.value = '';
  serverLoginRequired.value = false;
  const account = entryUser.value;
  // 无可用账号卡片时仍允许移除离线或损坏的本机凭据。
  if (!account) { removeConfirm.value = true; return; }
  const request = new AbortController();
  clearRequest = request;
  removing.value = true;
  const stale = () => disposed || request.signal.aborted || !!user.value || entryUser.value?.id !== account.id;
  try {
    const status = await authRequest<{ administrator: boolean }>('account', 'GET', undefined, request.signal);
    if (stale()) return;
    if (typeof status.administrator !== 'boolean') throw new Error('无法检查账号身份，请重试。');
    entryUser.value = { ...account, administrator: status.administrator };
    if (status.administrator && !androidChat) {
      const [binding, options] = await Promise.all([
        authRequest<{ bound: boolean }>('qq/binding', 'GET', undefined, request.signal),
        authRequest<{ qqAvailable: boolean }>('options', 'GET', undefined, request.signal),
      ]);
      if (stale()) return;
      if (typeof binding.bound !== 'boolean' || typeof options.qqAvailable !== 'boolean') throw new Error('无法检查 QQ 登录方式，请重试。');
      serverLoginRequired.value = !binding.bound || !options.qqAvailable;
    }
    removeConfirm.value = true;
  } catch (reason) {
    if (!stale()) error.value = reason instanceof Error ? reason.message : '无法检查登录方式，请重试。';
  } finally { removing.value = false; if (clearRequest === request) clearRequest = null; }
}

function cancelClearSession() {
  if (removing.value) return;
  serverLoginRequired.value = false;
  removeConfirm.value = false;
  error.value = '';
}
watch(() => entryUser.value?.id, () => {
  clearRequest?.abort();
  removeConfirm.value = false;
  serverLoginRequired.value = false;
});
async function confirmClearSession() {
  if (user.value || !removeConfirm.value || removing.value) return;
  removing.value = true;
  error.value = '';
  try { await clearLocalSession(); }
  finally { removing.value = false; }
}
async function clearLocalSession() {
  if (user.value || !removeConfirm.value || !removing.value) return;
  const account = entryUser.value;
  // 旧凭据失效可继续清除；新账号接入后，旧清除结果不再有资格生效。
  const canFinishClearing = () => !disposed && !user.value && (!entryUser.value || entryUser.value === account);
  initializationRequest?.abort();
  let revoked = false;
  try {
    try { await authRequest<void>('logout', 'POST'); revoked = true; }
    catch { /* 离线或损坏的凭据仍允许从本机移除。 */ }
    if (!canFinishClearing()) return;
    const clearResult = await desktop?.clearSession();
    if (!canFinishClearing()) return;
    if (androidChat && storedOnDevice.value) {
      if (!androidSession?.clear()) throw new Error('无法清除本机登录信息。');
      storedOnDevice.value = false;
    }
    setBrowserSession(null);
    expired();
    autoLogin.value = true;
    removeConfirm.value = false;
    if (!revoked) error.value = '本机登录信息已清除，但未能完成服务器端退出。';
    if (clearResult?.cleanupFailed) {
      error.value = (error.value || '本机登录信息已清除。') + '部分通话资源尚未回收，重新登录时会再尝试清理。';
    }
    const revision = sessionRevision;
    try { await clearRemovedAccountCache(account?.id); }
    catch {
      if (!disposed && revision === sessionRevision) {
        error.value = (error.value || '本机登录信息已清除。') + '本机缓存未清理，请在「更多」中重试。';
      }
    }
  } catch {
    if (canFinishClearing()) error.value = '无法清除本机登录信息，请检查数据目录的读写权限后重试。';
  }
}
async function saveServerAddress() {
  if (!desktop || checkingLink.value || submitting.value || serverSaving.value || entryUser.value || removing.value || logoutBusy.value) return;
  serverSaving.value = true;
  serverError.value = '';
  try { await desktop.setServerAddress(serverAddress.value); }
  catch (exception) {
    serverError.value = exception instanceof Error ? exception.message : '服务器地址保存失败';
    serverSaving.value = false;
  }
}
onMounted(async () => {
  if (desktop) {
    try {
      updateState.value = await desktop.getUpdateState();
      const result = await desktop.runStartupUpdate();
      if (result.error) updateWarning.value = result.message;
    } catch {
      updateWarning.value = '暂时无法启动更新，可继续使用当前版本。';
    }
    if (disposed) return;
    startupChecking.value = false;
  }
  // 更新期间不读走邀请、不恢复登录，也不挂载房间或启动心跳。
  void initialize(true);
  void desktop?.getAccessLink().then((offer) => { if (offer && !disposed) receiveEntryOffer(offer); })
    .catch(() => { error.value = '无法读取邀请链接，请从网页重新打开。'; });
  void desktop?.getServerSettings?.().then((settings) => {
    serverAddress.value = settings.apiUrl;
    serverEditable.value = settings.editable;
  }).catch(() => { serverError.value = '无法读取服务器地址。'; });
});
</script>

<template>
  <App v-if="user && !onboarding" v-show="!accessOffer" ref="application" :user="user" :window-maximized="windowMaximized" :save-profile="saveProfile"
    :interaction-blocked="Boolean(accessOffer || logoutTarget || logoutBusy || manualUpdateActive)"
    :server-origin="desktop ? serverAddress : pageOrigin" :group-invitation="applicationReady ? groupInvitation : ''"
    @group-invitation-opened="groupInvitation = ''"
    :startup-update-warning="updateWarning" @dismiss-update-warning="updateWarning = ''" @logout="requestLogout" @ready="applicationReady = true" />
  <DialogTransition>
    <div v-if="manualUpdateActive" class="dialog-backdrop">
      <StartupUpdate :state="updateState" modal @skip="desktop?.skipStartupUpdate()" />
    </div>
  </DialogTransition>
  <DialogTransition>
    <LogoutConfirmDialog v-if="logoutTarget" :impact="logoutTarget.impact" :busy="logoutBusy" :error="error"
      @cancel="logoutTarget = null" @confirm="confirmLogout" />
  </DialogTransition>
  <DialogTransition>
    <LogoutConfirmDialog v-if="removeConfirm" mode="remove" :server-login-required="serverLoginRequired" :administrator="entryUser?.administrator ?? false"
      :device-login="androidChat ? multiDeviceEnabled() ? 'pair' : 'link' : undefined" :qq-available="qqAvailable"
      :busy="removing" :error="error" @cancel="cancelClearSession" @confirm="confirmClearSession" />
  </DialogTransition>
  <Transition name="entry-shell" @before-enter="($event as HTMLElement).inert = false" @before-leave="($event as HTMLElement).inert = true">
  <div v-if="!user || onboarding || accessOffer" class="app-shell entry-shell">
    <header class="titlebar" :class="{ 'desktop-titlebar': desktop }">
      <div class="brand">LycanSync</div>
      <div v-if="desktop" class="window-actions">
        <button aria-label="最小化窗口" @click="desktop.minimize()"><Minus :size="16" /></button>
        <button :aria-label="windowMaximized ? '还原窗口' : '最大化窗口'" @click="desktop.toggleMaximize()"><Square :size="13" /></button>
        <button aria-label="关闭窗口" @click="desktop.close()"><X :size="17" /></button>
      </div>
    </header>
    <AppNotice v-if="updateWarning" :message="updateWarning" @dismiss="updateWarning = ''" />
    <div class="entry-pages">
    <Transition name="entry-page" @before-enter="($event as HTMLElement).inert = false" @before-leave="($event as HTMLElement).inert = true">
    <StartupUpdate v-if="startupChecking" key="startup" :state="updateState" @skip="desktop?.skipStartupUpdate()" />
    <WelcomeProfile v-else-if="entryUser && onboarding" key="profile" :user="entryUser" :save-profile="saveProfile" @finish="onboarding = false" />
    <main v-else :key="accessOffer ? 'invitation' : recoveryOpen ? 'recovery' : 'account'" class="auth-screen">
      <AccountAccessPrompt v-if="accessOffer && ready" :offer="accessOffer" :current-user="user ?? entryUser" :current-server="serverAddress || pageOrigin"
        :owner-only="recoveryOpen" :qq-available="qqAvailable && !!desktop" :qq-busy="qq.busy.value" :qq-finishing="qq.finishing.value" :qq-error="qq.error.value"
        @qq-login="qq.start(false, $event)" @cancel="qq.cancel(); accessOffer = null; groupInvitation = ''"
        @login-existing="qq.cancel(); accessOffer = null" @joined="completeAccess" />
      <DeviceLoginCard v-else-if="pairingOpen && !entryUser && multiDeviceEnabled()" @cancel="pairingOpen = false"
        @paired="pairingOpen = false; completeAccess($event, 'PAIRING')" />
      <OwnerRecoveryCard v-else-if="recoveryOpen && !entryUser" :activation="initialized === false" :checking="checkingLink" @cancel="recoveryOpen = false">
        <ManualAccessLink v-if="desktop" v-model:checking="checkingLink" :label="initialized === false ? '服主激活链接' : '服主登录链接'"
          owner-only @offer="receiveEntryOffer" />
      </OwnerRecoveryCard>
      <section v-else class="auth-card">
        <h1>一起开黑，一起看</h1>
        <p>登录 LycanSync，继续和朋友一起玩。</p>
        <p v-if="groupInvitation">登录本服账号后，可以确认加入邀请中的群组。</p>
        <p v-if="reconnecting" role="status">正在重新连接服务器…</p>
        <p v-else-if="!ready">正在连接服务器…</p>
        <template v-else-if="ready">
          <div v-if="entryUser" class="account-preview" data-identity="account">
            <img v-if="entryUser.avatar" :src="entryUser.avatar" alt="账号头像" referrerpolicy="no-referrer" data-identity-avatar />
            <span v-else class="account-avatar-placeholder" data-identity-avatar><UserRound :size="26" aria-hidden="true" /></span>
            <div><strong data-identity-name>{{ entryUser.nickname }}</strong><small>{{ entryUser.administrator ? '服主' : '成员' }} · {{ serverAddress || pageOrigin }}</small></div>
          </div>
          <template v-if="!entryUser && !storedOnDevice">
            <div class="auth-guest">
              <p v-if="androidChat && initialized && !multiDeviceEnabled()">当前只支持一台设备登录。恢复登录后，原设备会退出。</p>
              <p v-else-if="androidChat && initialized">{{ qqAvailable ? '可以用已绑定的 QQ 登录，或在其他设备的「账号设置 → 管理设备」中确认。' : '在已登录设备的「账号设置 → 管理设备」中确认，原设备会保持登录。' }}</p>
              <p v-else-if="initialized === false">服务器尚未激活，请等待服主完成激活。</p>
              <p v-else-if="initialized === true && multiDeviceEnabled()">已有账号可用已登录的设备确认登录。首次加入请使用邀请链接。</p>
              <p v-else-if="initialized === true && qqAvailable">已绑定 QQ 的账号可直接登录。首次注册请先打开邀请链接。</p>
              <p v-else-if="initialized === true">使用服主分享的邀请链接即可加入。更换设备或需要重新登录时，请向服主获取新的恢复链接。</p>
              <p v-else-if="!androidChat && !error">暂时无法确认服务器是否已激活，请重新连接。</p>
            </div>
          </template>
        </template>
        <p v-if="error && !removeConfirm && !logoutTarget" role="alert" class="auth-error">{{ error }}</p>
        <div v-if="ready && error && !removeConfirm && !logoutTarget" class="button-actions">
          <button :disabled="submitting || logoutBusy || removing || qq.busy.value" @click="initialize()">重新连接</button>
        </div>
        <section v-if="ready" class="auth-server-settings">
          <template v-if="!entryUser && !storedOnDevice">
            <ManualAccessLink v-if="androidChat && initialized && !multiDeviceEnabled()" v-model:checking="checkingLink"
              label="邀请或登录链接" :disabled="submitting || removing || qq.busy.value" @offer="receiveEntryOffer" />
            <button v-if="initialized && multiDeviceEnabled()" class="confirm-button" type="button"
              :disabled="qq.busy.value || checkingLink || serverSaving || submitting || removing" @click="pairingOpen = true">用其他设备登录</button>
            <div v-if="qqAvailable" class="auth-qq-login">
              <button type="button" class="settings-button qq-login-button"
                :disabled="qq.busy.value || checkingLink || submitting || removing" @click="qq.start()">QQ 登录</button>
              <button v-if="qq.busy.value" type="button" :disabled="qq.finishing.value" @click="qq.cancel">{{ qq.finishing.value ? '正在确认账号…' : '取消授权等待' }}</button>
              <InlineFeedback :message="qq.error.value" :status="qq.busy.value ? '请在系统浏览器确认 QQ 授权并返回 LycanSync' : ''" />
            </div>
            <p v-if="!androidChat" class="auth-guest-note"><button type="button" class="auth-recovery-link" :disabled="qq.busy.value || checkingLink || submitting || serverSaving"
              @click="recoveryOpen = true">{{ initialized === false ? '首次激活服主' : '服主登录' }}</button></p>
          </template>
          <div class="account-entry-actions">
            <button v-if="desktop || androidChat || serverEditable || entryUser || storedOnDevice" type="button" class="auth-more-toggle" :aria-expanded="moreOpen" aria-controls="account-more-options" @click="moreOpen = !moreOpen">
              更多<ChevronDown :size="14" :class="{ 'is-open': moreOpen }" />
            </button>
            <div v-if="entryUser" class="account-login-actions">
              <label v-if="!androidChat" class="auto-login-option"><input type="checkbox" :checked="autoLogin"
                :disabled="submitting || preferenceSaving || logoutBusy || removing" @change="changeAutoLogin" />记住账号</label>
              <button class="confirm-button" :disabled="submitting || preferenceSaving || logoutBusy || removing"
                @click="enterAccount">{{ submitting ? '正在登录…' : '登录' }}</button>
            </div>
          </div>
          <ExpandSection :open="moreOpen" id="account-more-options">
          <div class="auth-more-content">
          <CacheSettings v-if="desktop || androidChat" :active="moreOpen" />
          <ManualAccessLink v-if="desktop" v-model:checking="checkingLink" label="邀请或恢复登录链接"
            :disabled="serverSaving || qq.busy.value || submitting || removing" :saved-account="!!entryUser" @offer="receiveEntryOffer" />
          <form v-if="serverEditable" @submit.prevent="saveServerAddress">
            <label for="auth-server-address">服务器地址</label>
            <div class="auth-input-row">
              <input v-model="serverAddress" id="auth-server-address" type="url" required autocomplete="off"
                :aria-describedby="entryUser ? 'account-switch-feedback' : 'server-address-feedback'" :disabled="checkingLink || submitting || serverSaving || !!entryUser" />
              <button type="submit" class="confirm-button" :disabled="checkingLink || submitting || serverSaving || !!entryUser">{{ serverSaving ? '正在重启…' : '保存并重启' }}</button>
            </div>
            <InlineFeedback id="server-address-feedback" :message="serverError"
              :status="entryUser ? '' : serverSaving ? '正在重启…' : '保存后重启应用，使用该服务器的账号登录。'" />
          </form>
          <InlineFeedback v-if="entryUser && (desktop || serverEditable)" id="account-switch-feedback" class="account-switch-feedback"
            status="本机已保存当前账号。要使用邀请或恢复链接、修改服务器地址，请先清除本机登录凭据。" />
          <button v-if="desktop || entryUser || storedOnDevice" type="button" class="settings-button account-clear-session" :disabled="!ready || checkingLink || submitting || logoutBusy || preferenceSaving || qq.finishing.value"
            :aria-disabled="removing" @click="requestClearSession">清除本机登录凭据</button>
          <InlineFeedback :pending="removing && !removeConfirm ? '正在检查登录方式…' : ''" />
          </div>
          </ExpandSection>
        </section>
      </section>
    </main>
    </Transition>
    </div>
  </div>
  </Transition>
</template>

<style scoped>
.auth-qq-login { display: grid; justify-items: start; gap: 8px; margin-bottom: 18px; }
.auth-server-settings > button + .auth-qq-login { margin-top: 12px; }
.auth-recovery-link { padding: 0; border: 0; border-radius: 0; color: var(--link); background: transparent; text-decoration: underline; text-underline-offset: 3px; }
.auth-recovery-link:is(:hover, :focus-visible):not(:disabled) { color: var(--link-hover); }
.account-preview { display: flex; align-items: center; gap: 12px; margin: 20px 0; min-width: 0; }
.account-avatar-placeholder { display: grid; place-items: center; width: 48px; height: 48px; flex-shrink: 0; border-radius: 50%; background: var(--panel-raised); color: var(--muted); }
.account-preview img { width: 48px; height: 48px; border-radius: 50%; object-fit: cover; }
.account-preview > div { min-width: 0; }
.account-preview strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.account-preview small { display: block; color: var(--muted); overflow-wrap: anywhere; }
.auth-card .auto-login-option { display: flex; align-items: center; gap: 8px; margin: 0; }
.account-entry-actions { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.account-login-actions { display: flex; align-items: center; gap: 16px; margin-left: auto; }
.auth-card .auto-login-option input { flex-shrink: 0; width: 16px; height: 16px; margin: 0; padding: 0; }
.account-clear-session { width: 100%; margin-top: 20px; }
@media (max-width: 420px) {
  .account-entry-actions, .account-login-actions { gap: 8px; }
}
.auth-guest { display: grid; gap: 16px; }
.auth-guest p { margin: 4px 0 0; }
.auth-guest-note { margin: 0 0 16px; }

.entry-shell { display: flex; flex-direction: column; }
.entry-shell > .titlebar { flex: 0 0 var(--titlebar-height); }
.entry-pages { position: relative; display: flex; flex: 1; min-height: 0; }
.entry-shell :deep(.auth-screen), .entry-shell :deep(.startup-update-screen) { flex: 1; }
.auth-more-toggle { display: flex; align-items: center; gap: 6px; min-height: 24px; padding: 0; border: 0; background: transparent; color: var(--muted); font-size: 13px; }
.auth-more-toggle:hover { color: var(--text); }
.auth-more-toggle svg { transition: transform var(--motion-expand-duration) var(--motion-ease); }
.auth-more-toggle svg.is-open { transform: rotate(180deg); }
.auth-more-content { padding-top: 12px; }
.account-switch-feedback { margin-top: 8px; }
</style>
