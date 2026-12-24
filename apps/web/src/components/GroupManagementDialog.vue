<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue';
import { ArrowRight, ArrowRightLeft, ChevronDown, ChevronRight, LogOut, Trash2, UserPlus, X } from '@lucide/vue';
import MemberIdentity from './MemberIdentity.vue';
import SegmentedControl from './SegmentedControl.vue';
import type { NotificationMode } from '../chat/useChatActivity';
import InlineFeedback from './InlineFeedback.vue';
import MemberPicker, { type MemberOption } from './MemberPicker.vue';
import GroupAccountInvitations from './GroupAccountInvitations.vue';
import { motionDurationMs } from '../styles/motion';
import { addGroupMember, dissolveGroup, findGroupCandidates, getGroupInviteCode,
  removeGroupMember, setGroupMemberInvitations, setGroupMemberProfileEditing, transferGroupOwner, type GroupDetail, type GroupSummary } from '../group/groupApi';
import { useBackdropDismiss } from './useBackdropDismiss';
import { keepDialogFocus } from './dialogFocus';
import { groupInvitationUrl } from '../group/groupInvitation';

const props = defineProps<{
  group: GroupSummary & Partial<Pick<GroupDetail, 'members'>>;
  userId: string;
  mode: 'invite' | 'settings' | 'members' | 'transfer' | 'leave' | 'dissolve' | 'resolve';
  remaining?: number; pending?: boolean; membersError?: string; serverOrigin?: string;
  notificationMode?: NotificationMode;
  setNotificationMode?: (groupId: string, mode: NotificationMode) => Promise<void>;
}>();
const notificationOptions = [
  { id: 'ALL', label: '所有消息' }, { id: 'PRIORITY', label: '仅 @ 和回复' }, { id: 'MUTED', label: '免打扰' },
] as const;
const disposition = ref<'transfer' | 'dissolve' | null>(null);
const invitingFromMembers = ref(false);
const mode = computed(() => {
  if (props.mode === 'resolve') return disposition.value ?? 'resolve';
  if (props.mode === 'members' && invitingFromMembers.value) return 'invite';
  return props.mode;
});
const emit = defineEmits<{ close: []; updated: [group: GroupDetail]; 'member-removed': [groupId: string, userId: string];
  removed: [groupId: string]; notice: [message: string]; navigate: [mode: 'settings' | 'transfer' | 'dissolve' | 'leave'] }>();
const dialog = ref<HTMLElement | null>(null);
const search = ref('');
const candidateSearch = ref('');
const showNewcomers = ref(false);
const memberScroll = ref(0);
const listError = computed(() => props.membersError && props.membersError + '请关闭此窗口后重新打开。');
const code = ref('');
const invitationUrl = computed(() => code.value && props.serverOrigin ? groupInvitationUrl(props.serverOrigin, code.value) : '');
const loadingCode = ref(false);
const error = ref('');
const busy = ref(false);
const backdropEvents = useBackdropDismiss(close);
const confirmation = ref<MemberOption | null>(null);
const showingConfirmation = ref(false);
const dissolveName = ref('');
const dissolveNameMatches = computed(() => dissolveName.value === props.group.name);
const ownerInvitation = computed(() => invitingFromMembers.value && props.group.role === 'OWNER');
const title = computed(() => ({ invite: '邀请成员', settings: '群组设置', members: '管理成员', transfer: '转让群主', leave: '退出群聊', dissolve: '解散群聊', resolve: '处理群组' })[mode.value]);
const confirming = computed(() => mode.value !== 'resolve' && (showingConfirmation.value && !!confirmation.value || mode.value === 'leave' || mode.value === 'dissolve'));
const confirmationTitle = computed(() => {
  if (mode.value === 'leave') return `退出「${props.group.name}」？`;
  if (mode.value === 'dissolve') return `解散「${props.group.name}」？`;
  if (mode.value === 'transfer') return `将群主转让给${confirmation.value?.nickname}？`;
  return `将${confirmation.value?.nickname}移出群聊？`;
});
const closeInHeader = computed(() => !confirming.value && (props.mode !== 'resolve' || mode.value === 'resolve'));
const transferName = ref('');
const transferNameMatches = computed(() => !!confirmation.value && transferName.value === confirmation.value.nickname);
const stage = ref<HTMLElement | null>(null);
const pageKey = computed(() => `${mode.value}-${confirming.value}`);
let animation: Animation | undefined;
let motionGeneration = 0;
let disposed = false;

async function chooseDisposition(next: 'transfer' | 'dissolve') {
  if (busy.value) return;
  disposition.value = next;
  error.value = '';
  await nextTick();
  dialog.value?.focus();
}

function close() {
  if (busy.value || props.pending) return;
  if (showingConfirmation.value && confirmation.value && mode.value !== 'dissolve') { showingConfirmation.value = false; error.value = ''; }
  else if (props.mode === 'members' && invitingFromMembers.value) {
    invitingFromMembers.value = false;
    error.value = '';
  }
  else if (props.mode === 'transfer' || props.mode === 'leave' || props.mode === 'dissolve') emit('navigate', 'settings');
  else emit('close');
}

const joinedIds = computed(() => props.group.members && new Set(props.group.members.map(member => member.userId)));
function isJoined(member: MemberOption) {
  // 候选页只在群名单首次到达前提供加入状态，之后以群变更通知带来的名单为准。
  return joinedIds.value?.has(member.userId) ?? member.joined === true;
}

function loadCandidates(search: string, offset: number, signal: AbortSignal) {
  return findGroupCandidates(props.group.id, search, offset, signal);
}
function selectMember(member: MemberOption) {
  if (confirmation.value?.userId !== member.userId) transferName.value = '';
  confirmation.value = member; showingConfirmation.value = true; error.value = '';
}

async function action(operation: () => Promise<void>) {
  if (busy.value || disposed) return;
  busy.value = true;
  error.value = '';
  try { await operation(); }
  catch (exception) { if (!disposed) error.value = exception instanceof Error ? exception.message : '操作失败。'; }
  finally { if (!disposed) busy.value = false; }
}

async function refreshCode() {
  await action(async () => { const result = await getGroupInviteCode(props.group.id, true); if (!disposed) code.value = result.code; });
}

async function addMember(member: MemberOption) {
  // 添加按钮随后变为不可用，先让焦点留在对话框内以便继续操作或按 Esc。
  dialog.value?.focus({ preventScroll: true });
  await action(async () => {
    const result = await addGroupMember(props.group.id, member.userId);
    if (disposed) return;
    emit('updated', result);
  });
}

async function copyInvitation() {
  await action(async () => {
    const result = await getGroupInviteCode(props.group.id);
    if (disposed) return;
    code.value = result.code;
    const url = invitationUrl.value;
    if (!url) throw new Error('无法读取服务器地址，请重新连接后重试。');
    if (window.lycanDesktop) await window.lycanDesktop.copyText(url);
    else await navigator.clipboard.writeText(url);
    if (!disposed) emit('notice', '入群链接已复制。');
  });
}

function updateNotifications(next: NotificationMode) {
  const save = props.setNotificationMode;
  if (save && props.notificationMode && next !== props.notificationMode) void action(() => save(props.group.id, next));
}

async function updatePermission(event: Event, permission: 'membersCanInvite' | 'membersCanEditProfile') {
  const input = event.target as HTMLInputElement;
  const enabled = input.checked;
  input.checked = !!props.group[permission];
  if (props.group.role !== 'OWNER' || input.disabled) return;
  const save = permission === 'membersCanInvite' ? setGroupMemberInvitations : setGroupMemberProfileEditing;
  await action(async () => {
    const updated = await save(props.group.id, enabled);
    if (disposed) return;
    emit('updated', updated);
  });
}

async function confirm() {
  if (mode.value === 'dissolve' && !dissolveNameMatches.value) return;
  if (mode.value === 'transfer' && !transferNameMatches.value) return;
  await action(async () => {
    if (mode.value === 'dissolve') {
      await dissolveGroup(props.group.id);
      if (!disposed) {
        emit('notice', `群聊“${props.group.name}”已解散。`);
        emit('removed', props.group.id);
      }
    } else if (mode.value === 'leave') {
      await removeGroupMember(props.group.id, props.userId);
      if (!disposed) emit('removed', props.group.id);
    } else if (confirmation.value) {
      const target = confirmation.value;
      if (mode.value === 'members') {
        const groupId = props.group.id;
        await removeGroupMember(groupId, target.userId);
        if (disposed) return;
        confirmation.value = null;
        emit('member-removed', groupId, target.userId);
        return;
      }
      const result = await transferGroupOwner(props.group.id, target.userId);
      if (disposed) return;
      emit('updated', result);
      if (props.mode !== 'resolve') {
        confirmation.value = null;
        emit('close');
      }
    }
  });
}

function retirePage(element: Element) {
  const page = element as HTMLElement;
  page.inert = true;
  page.setAttribute('aria-hidden', 'true');
  page.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button').forEach(control => { control.disabled = true; });
}
watch(pageKey, async () => {
  const element = stage.value;
  if (!element) return;
  const from = element.getBoundingClientRect().height;
  animation?.cancel();
  element.style.height = `${from}px`;
  const generation = ++motionGeneration;
  await nextTick();
  if (disposed || generation !== motionGeneration) return;
  const page = element.querySelector<HTMLElement>('.management-page:not([inert])');
  if (!page) { element.style.removeProperty('height'); return; }
  const to = page.getBoundingClientRect().height;
  const style = getComputedStyle(element);
  if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches && typeof element.animate === 'function') {
    element.style.height = `${to}px`;
    const current = element.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: motionDurationMs(style.getPropertyValue('--motion-layout-duration')), easing: style.getPropertyValue('--motion-ease').trim(),
    });
    animation = current;
    current.finished.then(() => { if (animation === current) element.style.removeProperty('height'); }, () => {});
  } else element.style.removeProperty('height');
  const focus = page.querySelector<HTMLInputElement>('input:not([readonly])') ?? dialog.value?.querySelector<HTMLButtonElement>('.card-actions button');
  (focus ?? dialog.value)?.focus({ preventScroll: true });
});
watch(() => props.mode, () => {
  // 返回设置后重新进入一项操作时，必须重新选择对象并输入确认文字。
  error.value = '';
  search.value = '';
  memberScroll.value = 0;
  confirmation.value = null;
  showingConfirmation.value = false;
  dissolveName.value = '';
  transferName.value = '';
});
watch(() => [props.group.role, props.group.membersCanInvite, props.group.suspendedAt] as const, ([role, allowed, suspended], [previousRole]) => {
  if (role !== previousRole || (mode.value === 'invite' && (suspended || (role !== 'OWNER' && !allowed)))) emit('close');
});

watch(mode, (page, _, onCleanup) => {
  if (page !== 'invite') return;
  const request = new AbortController();
  onCleanup(() => {
    request.abort();
    code.value = '';
    candidateSearch.value = '';
    showNewcomers.value = false;
  });
  loadingCode.value = true;
  void getGroupInviteCode(props.group.id, false, request.signal).then(result => {
    if (!request.signal.aborted) code.value = result.code;
  }).catch(reason => {
    if (!request.signal.aborted) error.value = reason instanceof Error ? reason.message : '无法读取邀请码。';
  }).finally(() => { if (!request.signal.aborted) loadingCode.value = false; });
}, { immediate: true });

onMounted(() => {
  const cancel = dialog.value?.querySelector<HTMLButtonElement>('.card-actions button');
  (cancel ?? dialog.value)?.focus();
});
onScopeDispose(() => {
  disposed = true; motionGeneration++; animation?.cancel();
});
</script>

<template>
  <div class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="close">
    <section ref="dialog" class="group-management"
      :class="{ 'dialog-panel': confirming, 'dialog-confirm': confirming && (mode === 'leave' || mode === 'members'),
        'dialog-complex': confirming && (mode === 'transfer' || mode === 'dissolve') }"
      :inert="pending" role="dialog" aria-modal="true" :aria-label="title" tabindex="-1" @keydown="keepDialogFocus">
      <header class="management-header"><div>
          <h2 :class="{ 'confirmation-copy': confirming }">{{ confirming ? confirmationTitle : title }}</h2>
          <p v-if="!confirming || mode === 'members' || mode === 'transfer'">{{ group.name }}<span v-if="props.mode === 'members' && !confirming"> · {{ group.memberCount }} 位成员</span><span v-if="remaining && remaining > 1"> · 还有 {{ remaining - 1 }} 个群聊待处理</span></p>
          <p v-else-if="remaining && remaining > 1">还有 {{ remaining - 1 }} 个群聊待处理</p>
        </div>
        <button v-if="props.mode === 'resolve' && mode !== 'resolve'" type="button" class="card-header-action" :disabled="busy"
          @click="chooseDisposition(mode === 'transfer' ? 'dissolve' : 'transfer')">{{ mode === 'transfer' ? '解散群聊' : '转让群主' }}<ArrowRight :size="16" aria-hidden="true" /></button>
        <button v-else-if="closeInHeader" type="button" class="dialog-close" :disabled="busy || pending" @click="close"><X :size="16" aria-hidden="true" /><span>{{ ownerInvitation || props.mode === 'resolve' || mode === 'transfer' ? '返回' : '关闭' }}</span></button>
      </header>
      <div ref="stage" class="management-stage">
      <Transition name="entry-mode" @before-leave="retirePage">
      <div :key="pageKey" class="management-page">
      <div v-if="mode === 'resolve'" class="management-body">
        <p>将群组交给另一位成员，或解散群组。</p>
        <button type="button" @click="chooseDisposition('transfer')">转让群主</button>
        <button type="button" @click="chooseDisposition('dissolve')">解散群聊</button>
      </div>
      <div v-else-if="confirming" class="management-confirm">
        <template v-if="mode === 'dissolve'">
          <p>群组、聊天记录和附件将被删除，当前语音、共享和远控会结束。此操作无法撤销。</p>
          <form id="group-dissolve-form" class="management-dissolve" @submit.prevent="confirm">
            <label for="group-dissolve-name">输入群聊名称以确认</label>
            <input id="group-dissolve-name" v-model="dissolveName" :disabled="busy" maxlength="32"
              autocomplete="off" :spellcheck="false" placeholder="输入完整群聊名称" />
          </form>
        </template>
        <template v-else-if="mode === 'leave'"><p>退出后将结束你在本群的语音、共享和远控。再次加入需要群主添加，或使用当前邀请码。</p></template>
        <template v-else-if="mode === 'transfer'">
          <MemberIdentity v-if="confirmation" :member="confirmation" />
          <p>对方将拥有资料、成员和邀请码的管理权限，你将成为普通成员。当前邀请码会更换。</p>
          <form id="group-transfer-form" class="management-dissolve" @submit.prevent="confirm">
            <label for="group-transfer-name">输入对方昵称以确认</label>
            <input id="group-transfer-name" v-model="transferName" :disabled="busy" maxlength="32" autocomplete="off" :spellcheck="false" placeholder="输入完整昵称" />
          </form>
        </template>
        <template v-else><p>对方将无法访问本群，语音、共享和远控也会断开。邀请码会更换，其他成员不受影响。</p></template>
      </div>
      <div v-else-if="mode === 'settings'" class="management-body group-settings">
        <strong>消息通知</strong>
        <SegmentedControl label="消息通知" :model-value="notificationMode" :options="notificationOptions"
          :disabled="busy || !notificationMode || !setNotificationMode || !!group.suspendedAt" @update:model-value="updateNotifications" />
        <small class="notification-hint">{{ group.suspendedAt ? '群组已停用，暂时无法设置通知。' :
          !notificationMode ? '暂时无法读取本群通知设置。' : '仅影响你在本群的提醒，未读消息仍会保留。' }}</small>
        <div class="management-section permission-heading"><strong>成员权限</strong><small v-if="group.role !== 'OWNER'">仅群主可修改</small></div>
        <div class="settings-toggle"><span><strong>允许群成员邀请朋友进群</strong><small>{{ group.suspendedAt ? '群组已停用，暂时无法邀请成员。' : '仅限已有本服账号。关闭后，之前分享的入群链接会失效。' }}</small></span>
          <input v-if="group.membersCanInvite !== undefined" type="checkbox" aria-label="允许群成员邀请朋友进群" :checked="group.membersCanInvite" :disabled="group.role !== 'OWNER' || busy || !!group.suspendedAt" @change="updatePermission($event, 'membersCanInvite')" />
          <small v-else>暂不可用</small>
        </div>
        <div class="settings-toggle">
          <span><strong>编辑群组资料</strong><small>允许普通成员修改群名、头像和描述。</small></span>
          <input v-if="group.membersCanEditProfile !== undefined" type="checkbox" aria-label="编辑群组资料" :checked="group.membersCanEditProfile" :disabled="group.role !== 'OWNER' || busy" @change="updatePermission($event, 'membersCanEditProfile')" />
          <small v-else>暂不可用</small>
        </div>
        <div class="management-section">
          <template v-if="group.role === 'OWNER'">
            <button type="button" class="menu-action" :disabled="busy" @click="emit('navigate', 'transfer')"><ArrowRightLeft :size="15"/>转让群主<ChevronRight :size="15"/></button>
            <button type="button" class="menu-action is-danger" :disabled="busy" @click="emit('navigate', 'dissolve')"><Trash2 :size="15"/>解散群聊<ChevronRight :size="15"/></button>
          </template>
          <button v-else type="button" class="menu-action is-danger" :disabled="busy" @click="emit('navigate', 'leave')"><LogOut :size="15" />退出群聊<ChevronRight :size="15" /></button>
        </div>
      </div>
      <div v-else-if="mode === 'invite'" class="management-body">
        <div class="management-code"><label for="group-invite-code">入群链接</label>
          <div><input id="group-invite-code" :value="invitationUrl" :placeholder="loadingCode ? '正在读取…' : undefined" readonly /><button type="button" :disabled="busy || !invitationUrl" @click="copyInvitation">复制入群链接</button></div>
          <small>已有本服账号的朋友可打开链接或粘贴到「加入群组」。<button v-if="group.role === 'OWNER'" type="button" :disabled="busy || loadingCode" @click="refreshCode">更换入群链接</button></small>
        </div>
        <template v-if="ownerInvitation">
          <div class="management-section">
            <button type="button" class="menu-action" :aria-expanded="showNewcomers" @click="showNewcomers = !showNewcomers">新人邀请与记录<ChevronDown :size="15" /></button>
            <GroupAccountInvitations v-if="showNewcomers" :group-id="group.id" @notice="emit('notice', $event)" />
          </div>
          <div class="management-section candidates">
            <strong>添加本服成员</strong>
            <MemberPicker v-model:search="candidateSearch" :load="loadCandidates" :disabled="busy" action="添加" label="搜索服务器成员"
              :is-joined="isJoined" :members-error="listError" @select="addMember" />
          </div>
        </template>
      </div>
      <div v-else class="management-body">
        <MemberPicker v-model:search="search" v-model:scroll-position="memberScroll" :members="group.members"
          :pending-members="!group.members" :members-error="listError"
          :selected="confirmation?.userId" :disabled="busy" :action="mode === 'transfer' ? '选择' : '移出'" @select="selectMember">
          <template v-if="mode === 'members' && group.role === 'OWNER'" #search-action>
            <button type="button" class="settings-button invite-members" :disabled="busy || !!group.suspendedAt" @click="invitingFromMembers = true"><UserPlus :size="15" />邀请成员</button>
          </template>
        </MemberPicker>
      </div>
      </div>
      </Transition>
      </div>
      <InlineFeedback v-if="closeInHeader" :message="error" :pending="busy ? '正在处理…' : ''" />
      <footer v-else class="card-actions" :class="{ 'card-actions-no-primary': !confirming }">
        <button type="button" class="settings-button" :disabled="busy" @click="close">{{ props.mode === 'resolve' || showingConfirmation ? '返回' : '取消' }}</button>
        <InlineFeedback class="card-feedback" :message="error" :pending="busy ? '正在处理…' : ''" />
        <button v-if="mode === 'dissolve'" type="submit" form="group-dissolve-form" class="confirm-button is-danger card-actions-end" :disabled="busy || !dissolveNameMatches">确认解散</button>
        <button v-else-if="mode === 'transfer' && confirming" type="submit" form="group-transfer-form" class="confirm-button is-danger card-actions-end" :disabled="busy || !transferNameMatches">确认转让</button>
        <button v-else-if="confirming" type="button" class="confirm-button is-danger card-actions-end" :disabled="busy" @click="confirm">{{ mode === 'leave' ? '退出群聊' : '移出成员' }}</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.group-management:where(:not(.dialog-panel)) { width: min(480px, 100%); max-height: calc(100dvh - 36px); overflow-y: auto; padding: 24px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel-soft); font-size: 14px; line-height: 20px; }
.management-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
h2 { margin: 0; font-size: 22px; line-height: 32px; }
header p { margin: 4px 0 0; color: var(--muted); font-size: 13px; }
.management-body { display: grid; gap: 12px; margin: 20px 0; }
.management-body.group-settings, .management-body:has(.invite-members, .candidates) { margin-bottom: 0; }
.permission-heading { display: flex; align-items: center; justify-content: space-between; }
.permission-heading small, .settings-toggle > small { flex: none; color: var(--muted); font-size: 12px; }
.group-settings .settings-toggle input:disabled { opacity: .65; cursor: default; }
.notification-hint { margin-top: -6px; color: var(--muted); font-size: 12px; }
.management-body .menu-action { padding-inline: 0; font-size: 14px; }
.management-body .menu-action svg:last-child { margin-left: auto; }
.management-body > p { margin: 0; color: var(--muted); }
.management-body input:not([type="checkbox"]), .management-dissolve input { height: 40px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--panel); color: var(--text); font: inherit; }
.management-body input:not([type="checkbox"]):focus, .management-dissolve input:focus { border-color: var(--subtle); }
.management-dissolve { display: grid; gap: 6px; margin-top: 16px; }
.management-dissolve input { min-width: 0; width: 100%; }
.management-code { display: grid; gap: 6px; }
.invite-members { flex: none; white-space: nowrap; }
.management-section { min-width: 0; border-top: 1px solid var(--border); padding-top: 10px; }
.management-section button[aria-expanded="true"] svg { transform: rotate(180deg); }
.candidates > strong { display: block; font-weight: 500; margin-bottom: 10px; }
.candidates :deep(.member-picker-list) { height: 156px; }
.management-code > div { display: flex; gap: 8px; }
.management-code input { flex: 1; min-width: 0; font-family: monospace; }
.management-code small { color: var(--muted); font-size: 13px; }
.management-code small button { padding: 0 0 0 6px; border: 0; background: transparent; font-size: 12px; color: var(--muted); }
.management-stage { position: relative; overflow: clip; }
.management-page { display: flow-root; min-width: 0; }
.management-page.entry-mode-leave-active { position: absolute; inset: 0 0 auto; }
.confirmation-copy { user-select: text; cursor: text; }
.management-confirm { margin-top: 8px; }
.management-confirm p { margin: 0; }
.management-confirm .member-identity { margin-bottom: 8px; }
.management-header > div { min-width: 0; }
@media (max-width: 420px) { .group-management { padding: 20px; } }
</style>
