<script setup lang="ts">
import { onScopeDispose, ref, watch } from 'vue';
import { ApiRequestError } from '../../auth/authApi';
import { managementRequest, type GroupCreationPolicy } from '../../settings/serverManagement';
import { useSettingsRead } from '../../settings/useSettingsRead';
import DialogTransition from '../DialogTransition.vue';
import InlineFeedback from '../InlineFeedback.vue';
import { useLoadingHint } from '../useLoadingHint';
import ServerManagementDialog from './ServerManagementDialog.vue';

const props = defineProps<{ active: boolean }>();
const emit = defineEmits<{ denied: [message: string] }>();
const mode = ref<'groups' | 'members'>();
const groupsButton = ref<HTMLButtonElement>();
const membersButton = ref<HTMLButtonElement>();
const trigger = ref<HTMLButtonElement>();
const saving = ref(false);
const saveError = ref('');
const lifetime = new AbortController();
const policy = useSettingsRead(signal => managementRequest<GroupCreationPolicy>('creation', 'GET', undefined, signal),
  '无法读取建群权限', message => emit('denied', message));
const { value, error, loading } = policy;
const invitations = useSettingsRead(signal => managementRequest<{ groupOwnersCanInviteNewAccounts: boolean }>('invitations', 'GET', undefined, signal),
  '无法读取新人邀请权限', message => emit('denied', message));
const { value: invitationPolicy, loading: readingInvitations } = invitations;
const creationHint = useLoadingHint(() => props.active && loading.value && !value.value);
const invitationHint = useLoadingHint(() => props.active && readingInvitations.value && !invitationPolicy.value);
const invitationSaving = ref(false);
const invitationError = ref('');

function open(next: 'groups' | 'members') {
  trigger.value = next === 'groups' ? groupsButton.value : membersButton.value;
  mode.value = next;
}

async function setCreation(event: Event) {
  const input = event.target as HTMLInputElement;
  const requested = input.checked;
  input.checked = !!value.value?.membersCanCreateGroups;
  if (loading.value || saving.value || !value.value) return;
  saving.value = true;
  saveError.value = '';
  try {
    const confirmed = await managementRequest<GroupCreationPolicy>('creation', 'PUT', { membersCanCreateGroups: requested }, lifetime.signal);
    if (lifetime.signal.aborted) return;
    value.value = confirmed;
    error.value = '';
  } catch (cause) {
    if (lifetime.signal.aborted) return;
    saveError.value = cause instanceof Error ? cause.message : '无法保存建群权限。';
    if (cause instanceof ApiRequestError && (cause.status === 401 || cause.status === 403)) emit('denied', saveError.value);
  } finally { saving.value = false; }
}

async function setInvitations(event: Event) {
  const input = event.target as HTMLSelectElement;
  const allowed = input.value === 'group-owners';
  const previous = invitationPolicy.value;
  input.value = previous?.groupOwnersCanInviteNewAccounts ? 'group-owners' : 'owner';
  if (!previous || readingInvitations.value || invitationSaving.value) return;
  invitationSaving.value = true;
  invitationError.value = '';
  try {
    const result = await managementRequest<{ groupOwnersCanInviteNewAccounts: boolean }>('invitations', 'PUT', { groupOwnersCanInviteNewAccounts: allowed }, lifetime.signal);
    if (lifetime.signal.aborted) return;
    invitationPolicy.value = result;
    invitations.error.value = '';
  } catch (cause) {
    if (lifetime.signal.aborted) return;
    invitationError.value = cause instanceof Error ? cause.message : '无法保存新人邀请权限。';
    if (cause instanceof ApiRequestError && (cause.status === 401 || cause.status === 403)) emit('denied', invitationError.value);
  } finally { invitationSaving.value = false; }
}

watch(() => props.active, active => {
  if (!active) { mode.value = undefined; return; }
  // 保存结果会带回最新权限，切回时不要用并行查询覆盖它。
  if (!saving.value) void policy.refresh();
  if (!invitationSaving.value) void invitations.refresh();
}, { immediate: true });
onScopeDispose(() => lifetime.abort());
</script>

<template>
  <section class="settings-block">
    <h2>群组与成员</h2>
    <div class="management-entries">
      <button ref="groupsButton" type="button" class="settings-button" @click="open('groups')">群组管理</button>
      <button ref="membersButton" type="button" class="settings-button" @click="open('members')">成员管理</button>
    </div>
    <label class="settings-toggle">
      <span><strong>允许普通成员创建群聊</strong><small>关闭后由服主开通群组，成员仍可加入已有群组。</small></span>
      <input v-if="value" type="checkbox" aria-label="允许普通成员创建群聊" :checked="value.membersCanCreateGroups" :disabled="loading || saving" @change="setCreation" />
      <span v-else class="settings-toggle-placeholder" role="status" aria-label="建群权限尚未确认">{{ creationHint ? '读取中' : '—' }}</span>
    </label>
    <InlineFeedback :message="error || saveError" :pending="saving ? '正在保存…' : ''" />
    <button v-if="error" type="button" class="settings-button" :disabled="loading || saving" @click="policy.refresh()">重新读取建群权限</button>
    <label class="settings-field invitation-policy">
      <span>谁可以邀请新人加入服务器<small>群主发出的链接只能用于加入自己的群。</small></span>
      <select aria-label="谁可以邀请新人加入服务器" :value="!invitationPolicy ? '' : invitationPolicy.groupOwnersCanInviteNewAccounts ? 'group-owners' : 'owner'"
        :disabled="!invitationPolicy || readingInvitations || invitationSaving" @change="setInvitations">
        <option v-if="!invitationPolicy" value="" disabled>{{ invitationHint ? '读取中' : '—' }}</option>
        <option value="owner">仅服主</option><option value="group-owners">服主和群主</option>
      </select>
    </label>
    <InlineFeedback :message="invitationError || invitations.error.value" :pending="invitationSaving ? '正在保存…' : ''" />
    <button v-if="invitations.error.value" type="button" class="settings-button" :disabled="readingInvitations || invitationSaving" @click="invitations.refresh()">重新读取新人邀请权限</button>
  </section>
  <DialogTransition :focus-fallback="trigger">
    <ServerManagementDialog v-if="mode" :key="mode" :mode="mode" @close="mode = undefined" @denied="emit('denied', $event)" />
  </DialogTransition>
</template>

<style scoped>
.management-entries { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.invitation-policy { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 12px; }
.invitation-policy small { display: block; margin-top: 3px; }
.invitation-policy > select { width: auto; min-width: 116px; }
</style>
