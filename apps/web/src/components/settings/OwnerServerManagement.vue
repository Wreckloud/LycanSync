<script setup lang="ts">
import { onMounted, onScopeDispose, ref } from 'vue';
import { ApiRequestError } from '../../auth/authApi';
import { managementRequest, type GroupCreationPolicy } from '../../settings/serverManagement';
import { useSettingsRead } from '../../settings/useSettingsRead';
import DialogTransition from '../DialogTransition.vue';
import InlineFeedback from '../InlineFeedback.vue';
import ServerManagementDialog from './ServerManagementDialog.vue';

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

function open(next: 'groups' | 'members') {
  trigger.value = next === 'groups' ? groupsButton.value : membersButton.value;
  mode.value = next;
}

async function setCreation(event: Event) {
  const input = event.target as HTMLInputElement;
  const requested = input.checked;
  input.checked = !!value.value?.membersCanCreateGroups;
  if (saving.value || !value.value) return;
  saving.value = true;
  saveError.value = '';
  try {
    const confirmed = await managementRequest<GroupCreationPolicy>('creation', 'PUT', { membersCanCreateGroups: requested }, lifetime.signal);
    if (!lifetime.signal.aborted) value.value = confirmed;
  } catch (cause) {
    if (lifetime.signal.aborted) return;
    saveError.value = cause instanceof Error ? cause.message : '无法保存建群权限。';
    if (cause instanceof ApiRequestError && (cause.status === 401 || cause.status === 403)) emit('denied', saveError.value);
  } finally { saving.value = false; }
}

onMounted(() => void policy.refresh());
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
      <input type="checkbox" aria-label="允许普通成员创建群聊" :checked="value?.membersCanCreateGroups ?? false" :disabled="!value || loading || saving" @change="setCreation" />
    </label>
    <InlineFeedback :message="error || saveError" :pending="saving ? '正在保存…' : ''" />
    <button v-if="error" type="button" class="settings-button" :disabled="loading" @click="policy.refresh()">重新读取建群权限</button>
  </section>
  <DialogTransition :focus-fallback="trigger">
    <ServerManagementDialog v-if="mode" :key="mode" :mode="mode" @close="mode = undefined" @denied="emit('denied', $event)" />
  </DialogTransition>
</template>

<style scoped>
.management-entries { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
</style>
