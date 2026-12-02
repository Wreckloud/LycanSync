<script setup lang="ts">
import { nextTick, ref, useId, watch } from 'vue';
import { ChevronRight } from '@lucide/vue';
import ExpandSection from '../ExpandSection.vue';
import { authenticatedFetch, authRequest, readApiError } from '../../auth/authApi';
import { loadServerMembers } from '../../settings/loadServerMembers';
import { useSettingsRead } from '../../settings/useSettingsRead';
import InlineFeedback from '../InlineFeedback.vue';
import { useLoadingHint } from '../useLoadingHint';
import AccountLifecycleSettings from './AccountLifecycleSettings.vue';
import MemberAccessSettings from './MemberAccessSettings.vue';
import UploadSettings from './UploadSettings.vue';
import QqLoginSettings from './QqLoginSettings.vue';
import DialogTransition from '../DialogTransition.vue';
import ReceivedDiagnosticReports from './ReceivedDiagnosticReports.vue';
import MemberPicker, { type MemberOption } from '../MemberPicker.vue';

const props = defineProps<{ active: boolean; leaving: boolean; userId: string }>();
const emit = defineEmits<{ notice: [message: string]; qqSettingsSaved: [] }>();
interface ServerSettingsStatus {
  serverName: string;
  publicUrlConfigured: boolean;
  mediaConfigured: boolean;
}
const advancedOpen = ref(false);
const advancedId = useId();
const accessError = ref('');
const summary = useSettingsRead(signal => authRequest<ServerSettingsStatus>('server-settings', 'GET', undefined, signal),
  '无法读取服务器配置状态', revokeAccess);
const { value: status, error, loading } = summary;
const readingSummary = useLoadingHint(() => props.active && loading.value && !status.value);
const inboxOpen = ref(false);
const inboxButton = ref<HTMLButtonElement>();
const desktop = window.lycanDesktop;
const syncingLogs = ref(false);
const requestingLogs = ref(false);
const selectingLogMember = ref(false);
const logMessage = ref('');
const logError = ref('');
async function openLogs() {
  if (!desktop) { inboxOpen.value = true; return; }
  if (syncingLogs.value) return;
  syncingLogs.value = true;
  logError.value = logMessage.value = '';
  try {
    const result = await desktop.openDiagnosticInbox();
    logMessage.value = result.capacityReached ? '本机日志空间已满，剩余报告仍在服务器上。'
      : result.receivedCount ? `已收到 ${result.receivedCount} 份新日志。` : '没有新的成员日志。';
  } catch (cause) { logError.value = cause instanceof Error ? cause.message : '无法接收日志，请重试。'; }
  finally { syncingLogs.value = false; }
}
async function requestLogs(member: MemberOption) {
  if (requestingLogs.value) return;
  requestingLogs.value = true;
  logError.value = logMessage.value = '';
  try {
    const response = await authenticatedFetch('/api/diagnostics/reports/request?memberId=' + encodeURIComponent(member.userId),
      { method: 'POST', signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw await readApiError(response);
    logMessage.value = `已请求 ${member.nickname} 的日志。成员在线且允许上报时会发送。`;
    selectingLogMember.value = false;
    await nextTick();
    if (props.active) requestLogsButton.value?.focus();
  } catch (cause) { logError.value = cause instanceof Error ? cause.message : '请求日志失败，请重试。'; }
  finally { requestingLogs.value = false; }
}
const requestLogsButton = ref<HTMLButtonElement>();
function revokeAccess(message: string) {
  summary.clear();
  inboxOpen.value = false;
  advancedOpen.value = false;
  accessError.value = message;
}
async function refreshOwner() {
  await summary.refresh();
  if (status.value && !error.value) accessError.value = '';
}
watch(() => props.active, active => {
  if (active) void refreshOwner();
  else { advancedOpen.value = false; inboxOpen.value = false; selectingLogMember.value = false; }
}, { immediate: true });
</script>

<template>
  <section v-if="active && accessError" class="settings-section">
    <InlineFeedback :message="error || accessError" />
    <button type="button" class="settings-button" :disabled="loading" @click="refreshOwner">重试</button>
  </section>
  <section v-else-if="active" class="settings-section owner-settings">
    <MemberAccessSettings :active="active" @notice="emit('notice', $event)" />
    <section class="settings-block">
      <h2>成员日志</h2>
      <div class="settings-action-row">
        <small v-if="desktop">在文件夹里查看成员报告。打开时补收新日志。</small>
        <button ref="inboxButton" type="button" class="settings-button" :disabled="syncingLogs" @click="openLogs">{{ desktop ? '打开收到的日志' : '查看收到的日志' }}</button>
      </div>
      <button v-if="desktop" ref="requestLogsButton" type="button" class="disclosure-trigger" :aria-expanded="selectingLogMember" @click="selectingLogMember = !selectingLogMember">
        <ChevronRight :size="12" class="disclosure-arrow" :class="{ 'is-open': selectingLogMember }" aria-hidden="true" />请求成员日志
      </button>
      <MemberPicker v-if="desktop && selectingLogMember" class="log-member-picker" :load="loadServerMembers" :disabled="requestingLogs" label="搜索服务器成员" action="请求日志" @select="requestLogs" />
      <InlineFeedback :message="logError" :status="logMessage" :pending="syncingLogs ? '正在补收日志…' : ''" />
    </section>
    <DialogTransition :focus-fallback="inboxButton">
      <ReceivedDiagnosticReports v-if="inboxOpen" :user-id="userId" @close="inboxOpen = false" @denied="revokeAccess" />
    </DialogTransition>
    <section class="settings-block">
      <h2>服务器配置</h2>
      <dl class="owner-status" :aria-busy="loading && !status">
        <dt>服务器名称</dt><dd>{{ status?.serverName ?? (readingSummary ? '正在读取…' : '—') }}</dd>
        <dt>邀请入口地址</dt><dd>{{ status ? (status.publicUrlConfigured ? '已配置' : '未配置') : '—' }}</dd>
        <dt>媒体服务</dt><dd>{{ status ? (status.mediaConfigured ? '已配置' : '未配置') : '—' }}</dd>
      </dl>
      <InlineFeedback :message="error" />
      <button v-if="error" type="button" class="settings-button" :disabled="loading || leaving" @click="summary.refresh()">重试</button>
      <button type="button" class="disclosure-trigger" :aria-expanded="advancedOpen" :aria-controls="advancedId" @click="advancedOpen = !advancedOpen">
        <ChevronRight :size="12" class="disclosure-arrow" :class="{ 'is-open': advancedOpen }" aria-hidden="true" />高级配置
      </button>
      <ExpandSection :open="advancedOpen" :id="advancedId">
        <div class="advanced-settings">
          <QqLoginSettings :active="active && advancedOpen" :leaving="leaving" @saved="emit('qqSettingsSaved')" />
          <UploadSettings :active="active && advancedOpen" :leaving="leaving" @notice="emit('notice', $event)" />
        </div>
      </ExpandSection>
    </section>
    <AccountLifecycleSettings :active="active" :leaving="leaving" :administrator="true" section="owner" @notice="emit('notice', $event)" />
  </section>
</template>

<style scoped>
.advanced-settings { display: grid; gap: 20px; padding-top: 12px; }
.log-member-picker { margin-top: 8px; }
.log-member-picker :deep(.member-picker-list) { height: auto; max-height: 176px; }
.owner-status { display: grid; grid-template-columns: minmax(100px, 1fr) minmax(0, 2fr); gap: 10px 20px; margin: 12px 0; font-size: 14px; line-height: 20px; }
.owner-status dt { color: var(--muted); }
.owner-status dd { margin: 0; overflow-wrap: anywhere; }
.owner-settings > :last-child { border-bottom: 0; padding-bottom: 0; }
</style>
