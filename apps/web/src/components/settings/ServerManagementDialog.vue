<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref } from 'vue';
import { ChevronRight, Trash2, UsersRound, X } from '@lucide/vue';
import { ApiRequestError } from '../../auth/authApi';
import { formatAttachmentSize } from '../../chat/chatMedia';
import ServerActivityPanel from './ServerActivityPanel.vue';
import { eventLabel, eventReason, managementTitles, type ManagementMode, managementRequest, suspensionLabels, type ManagedGroup, type ManagedMember, type ManagementEvent, type ManagementPage, type SuspensionReason } from '../../settings/serverManagement';
import { readWithRetry } from '../../auth/readWithRetry';
import { useListEnd } from '../useListEnd';
import Avatar from '../Avatar.vue';
import ExpandSection from '../ExpandSection.vue';
import InlineFeedback from '../InlineFeedback.vue';
import { keepDialogFocus } from '../dialogFocus';
import { useBackdropDismiss } from '../useBackdropDismiss';

type Operation = 'suspend' | 'resume' | 'dissolve' | 'ban' | 'unban' | 'slots' | 'restrict' | 'restore' | 'handover';
const props = defineProps<{ mode: ManagementMode }>();
const emit = defineEmits<{ close: []; denied: [message: string] }>();
const dialog = ref<HTMLElement>();
const search = ref('');
const query = ref('');
const list = ref<HTMLElement>();
const items = ref<(ManagedGroup | ManagedMember)[]>([]);
let offset = 0;
const hasMore = ref(false);
const loading = ref(false);
const busy = ref(false);
const listError = ref('');
const detailsError = ref('');
const actionError = ref('');
const staleIds = ref(new Set<string>());
const notice = ref('');
const selectedId = ref('');
const history = ref<ManagementEvent[]>([]);
const readingHistory = ref(false);
const operation = ref<Operation>();
const reason = ref<SuspensionReason>('MODERATION');
const restriction = ref('');
const downloadsBlocked = ref(false);
const memberId = ref('');
const available = ref(0);
const confirmation = ref('');
let listRequest: AbortController | undefined;
let eventRequest: AbortController | undefined;
const lifetime = new AbortController();
const selected = computed(() => items.value.find(item => item.id === selectedId.value));
const actionLabel: Record<Operation, string> = {
  restrict: '限制使用', restore: '解除限制', handover: '交接群主', slots: '调整额度', suspend: '停用群组', resume: '恢复群组', dissolve: '解散群聊', ban: '封禁本服账号', unban: '解除本服封禁' };
const actionDescription: Record<Operation, string> = {
  restrict: '保留登录和历史阅读，结束语音，暂停发言、上传和管理，撤销该账号发出的群邀请。原因对本人可见。',
  restore: '恢复账号使用并清除申诉留言。已撤销的邀请不会恢复。',
  handover: '交给本群其他成员。建群额度随群交接，现有群邀请将失效。',
  slots: '仅调整空闲额度。转让时额度随群交接，解散后归当时的群主。',
  suspend: '成员仍可查看历史消息。停用期间无法发消息、加入群组或进入语音。',
  resume: '成员可以重新发消息、加入群组和进入语音。',
  dissolve: '解散会结束语音并删除群聊、消息和附件，无法恢复。',
  ban: '该账号会退出本服和语音。保留账号资料、历史消息和群内资格。',
  unban: '该账号可以重新登录本服。',
};
const backdrop = useBackdropDismiss(close);
const title = computed(() => managementTitles[props.mode]);

function close() { if (!busy.value) emit('close'); }
function escape() { if (!busy.value && operation.value) operation.value = undefined; else close(); }
function name(item: ManagedGroup | ManagedMember) { return 'name' in item ? item.name : item.nickname; }
function date(value: string) { return new Date(value).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' }); }
function errorMessage(cause: unknown, fallback: string) {
  const message = cause instanceof ApiRequestError && cause.status < 500 ? cause.message : fallback;
  if (cause instanceof ApiRequestError && (cause.status === 401 || cause.status === 403)) emit('denied', message);
  return message;
}

useListEnd(list, () => hasMore.value && !loading.value && !busy.value && !listError.value, () => load());

async function load(updatedId?: string) {
  listRequest?.abort();
  const request = listRequest = new AbortController();
  loading.value = true;
  listError.value = '';
  try {
    // 停用和封禁不改变排序，从操作行开始核对，无需重读前面各批。
    const start = updatedId ? items.value.findIndex(item => item.id === updatedId) : offset;
    const params = new URLSearchParams({ search: query.value, offset: String(start) });
    const response = await readWithRetry(
      () => managementRequest<ManagementPage<ManagedGroup | ManagedMember>>(`${props.mode}?${params}`, 'GET', undefined, request.signal),
      () => !request.signal.aborted);
    if (request.signal.aborted) return;
    if (updatedId) {
      const updated = response.items.find(item => item.id === updatedId);
      if (updated) items.value[start] = updated;
      else listError.value = '列表已变化，请关闭窗口后重新打开。';
    } else {
      const ids = new Set(items.value.map(item => item.id));
      const added = response.items.filter(item => !ids.has(item.id));
      items.value.push(...added);
      offset += response.items.length;
      hasMore.value = response.hasMore && added.length > 0;
    }
  } catch (cause) {
    if (!request.signal.aborted) listError.value = errorMessage(cause, updatedId ? '列表未能更新，请关闭窗口后重新打开。'
      : offset ? '无法加载更多，请关闭窗口后重新打开。' : '列表加载失败，请关闭窗口后重新打开。');
  } finally {
    if (!request.signal.aborted) {
      if (updatedId && listError.value) staleIds.value.add(updatedId);
      loading.value = false;
    }
  }
}

async function loadHistory(id: string) {
  eventRequest?.abort();
  const request = eventRequest = new AbortController();
  detailsError.value = '';
  readingHistory.value = true;
  try {
    const result = await readWithRetry(
      () => managementRequest<ManagementEvent[]>(`events/${id}`, 'GET', undefined, request.signal),
      () => !request.signal.aborted);
    if (!request.signal.aborted) history.value = result;
  } catch (cause) {
    if (!request.signal.aborted) detailsError.value = errorMessage(cause, '操作记录加载失败，请收起详情后重新展开。');
  } finally { if (!request.signal.aborted) readingHistory.value = false; }
}

function showDetails(id: string) {
  eventRequest?.abort();
  selectedId.value = selectedId.value === id ? '' : id;
  history.value = [];
  operation.value = undefined;
  actionError.value = '';
  if (selectedId.value) void loadHistory(selectedId.value);
}

function submitSearch() {
  query.value = search.value.trim();
  staleIds.value.clear();
  items.value = [];
  offset = 0;
  hasMore.value = false;
  notice.value = '';
  if (list.value) list.value.scrollTop = 0;
  showDetails('');
  void load();
}

async function start(next: Operation) {
  operation.value = next;
  if (selected.value && 'nickname' in selected.value) available.value = selected.value.freeGroupSlots;
  confirmation.value = restriction.value = memberId.value = '';
  downloadsBlocked.value = false;
  reason.value = 'MODERATION';
  actionError.value = '';
  notice.value = '';
  await nextTick();
  dialog.value?.querySelector<HTMLElement>('.management-confirm input, .management-confirm select, .management-confirm button')?.focus();
}

async function apply() {
  const item = selected.value;
  const action = operation.value;
  if (busy.value || !item || !action || ((action === 'dissolve' || action === 'handover') && confirmation.value !== name(item))) return;
  busy.value = true;
  actionError.value = '';
  try {
    const id = item.id;
    switch (action) {
      case 'suspend': await managementRequest(`groups/${id}/suspension`, 'PUT', { reason: reason.value }, lifetime.signal); break;
      case 'resume': await managementRequest(`groups/${id}/suspension`, 'DELETE', undefined, lifetime.signal); break;
      case 'dissolve': await managementRequest(`groups/${id}`, 'DELETE', { confirmation: confirmation.value }, lifetime.signal); break;
      case 'restrict':
        await managementRequest(`members/${id}/restriction`, 'PUT',
          { reason: restriction.value.trim(), downloadsBlocked: downloadsBlocked.value }, lifetime.signal);
        break;
      case 'restore': await managementRequest(`members/${id}/restriction`, 'DELETE', undefined, lifetime.signal); break;
      case 'handover':
        if (!('name' in item) || !item.restrictedOwnerId) return;
        await managementRequest(`groups/${id}/handover`, 'PUT', {
          ownerId: item.restrictedOwnerId, memberId: memberId.value.trim(), confirmation: confirmation.value,
        }, lifetime.signal);
        break;
      case 'slots':
        if ('name' in item) return;
        await managementRequest(`members/${id}/group-slots`, 'PUT', { expected: item.freeGroupSlots, available: available.value }, lifetime.signal);
        break;
      case 'ban': await managementRequest(`members/${id}/ban`, 'PUT', undefined, lifetime.signal); break;
      case 'unban': await managementRequest(`members/${id}/ban`, 'DELETE', undefined, lifetime.signal); break;
    }
    if (lifetime.signal.aborted) return;
    operation.value = undefined;
    notice.value = {
      restrict: '账号已限制使用。', restore: '限制已解除。', handover: '群主已交接。',
      slots: '建群额度已更新。', suspend: '群组已停用。', resume: '群组已恢复。', dissolve: '群聊已解散。', ban: '账号已封禁。', unban: '账号已解封。' }[action];
    if (action === 'dissolve') {
      listRequest?.abort();
      loading.value = false;
      items.value = items.value.filter(group => group.id !== id);
      offset--;
      showDetails('');
    } else {
      await load(id);
    }
    if (!lifetime.signal.aborted && selectedId.value === item.id) void loadHistory(item.id);
    await nextTick();
    dialog.value?.focus({ preventScroll: true });
  } catch (cause) {
    if (!lifetime.signal.aborted) actionError.value = errorMessage(cause, '无法确认操作结果，请重新打开窗口核对。');
  } finally { busy.value = false; }
}

onMounted(() => {
  dialog.value?.focus();
  if (props.mode === 'members' || props.mode === 'groups') void load();
});
onScopeDispose(() => { lifetime.abort(); listRequest?.abort(); eventRequest?.abort(); });
</script>

<template>
  <div class="dialog-backdrop" v-on="backdrop" @keydown.esc.stop="escape">
    <section ref="dialog" class="management-dialog" role="dialog" aria-modal="true" aria-labelledby="management-title" tabindex="-1" @keydown="keepDialogFocus">
      <header class="management-header">
        <h2 id="management-title">{{ title }}</h2>
        <button type="button" class="dialog-close" :disabled="busy" @click="close"><X :size="16" aria-hidden="true" />关闭</button>
      </header>
      <ServerActivityPanel v-if="mode === 'history' || mode === 'overview'" :mode="mode" @denied="emit('denied', $event)" />
      <form v-else class="management-search" @submit.prevent="submitSearch">
        <input v-model="search" type="search" :aria-label="mode === 'groups' ? '搜索群组' : '搜索成员'" :placeholder="mode === 'groups' ? '搜索群名或群主' : '搜索昵称或账号 ID'" maxlength="100" :disabled="busy" />
        <button type="submit" class="settings-button" :disabled="busy">搜索</button>
      </form>
      <InlineFeedback :status="notice" />
      <div v-if="mode === 'groups' || mode === 'members'" ref="list" class="management-list" :aria-busy="loading">
        <p v-if="!loading && !listError && !items.length" class="management-meta">{{ query ? '没有找到匹配的记录。' : '暂无记录。' }}</p>
        <article v-for="item in items" :key="item.id" class="management-row">
          <div class="management-heading">
            <span v-if="'name' in item" class="management-group-avatar">
              <img v-if="item.avatar" :src="item.avatar" alt="" />
              <UsersRound v-else :size="18" aria-hidden="true" />
            </span>
            <Avatar v-else class="management-avatar" :src="item.avatar" :icon-size="20" />
            <div class="management-identity">
              <strong :title="name(item)">{{ name(item) }}</strong>
              <small v-if="'ownerNickname' in item" class="management-meta">群主 {{ item.ownerNickname }} · {{ item.memberCount }} 人<template v-if="item.storedBytes != null"> · {{ formatAttachmentSize(item.storedBytes) }}</template></small>
              <small v-else-if="item.administrator" class="management-meta">服主</small>
            </div>
            <small v-if="'suspendedAt' in item && item.suspendedAt" class="management-status">已停用</small>
            <small v-else-if="'deletedAt' in item && item.deletedAt" class="management-meta">已注销</small>
            <small v-else-if="'nickname' in item && item.restrictionReason" class="management-status">{{ item.appeal ? '待看申诉' : '限制使用' }}</small>
            <small v-else-if="'bannedAt' in item && item.bannedAt" class="management-status">已封禁</small>
          </div>
          <ExpandSection :id="`managed-${item.id}`" :open="selectedId === item.id" unmount-on-close>
            <div class="management-details">
              <p class="management-meta">{{ date(item.createdAt) }} {{ 'name' in item ? '创建群组' : '加入服务器' }}</p>
              <p v-if="'suspendedAt' in item && item.suspendedAt" class="management-meta">{{ date(item.suspendedAt) }} 停用<span v-if="item.suspensionReason"> · {{ suspensionLabels[item.suspensionReason] }}</span></p>
              <p v-if="'bannedAt' in item && item.bannedAt" class="management-meta">{{ date(item.bannedAt) }} 封禁</p>
              <p v-if="'nickname' in item" class="management-meta management-id">账号 ID {{ item.id }}</p>
              <p v-if="'nickname' in item && !item.administrator && !item.deletedAt" class="management-meta">建群额度 · 可用 {{ item.freeGroupSlots }} · 已用 {{ item.usedGroupSlots }}</p>
              <template v-if="'nickname' in item && item.restrictionReason">
                <p class="management-meta">{{ item.downloadsBlocked ? '限制使用和下载' : '限制使用' }} · {{ item.restrictionReason }}</p>
                <p v-if="item.appeal">申诉 · {{ item.appeal }}</p>
              </template>
              <InlineFeedback :message="detailsError" :pending="readingHistory ? '正在读取操作记录…' : ''" />
              <ul v-if="history.length" class="management-history" aria-label="最近的管理操作">
                <li v-for="(event, index) in history" :key="index">{{ event.actorNickname }} {{ date(event.createdAt) }} {{ eventLabel[event.action] }}<template v-if="event.reason"> · {{ eventReason(event.reason) }}</template></li>
              </ul>
              <div v-if="!operation && !staleIds.has(item.id)" class="management-actions" :class="{ 'management-group-actions': 'name' in item }">
                <template v-if="'name' in item">
                  <button type="button" class="settings-button" @click="start(item.suspendedAt ? 'resume' : 'suspend')">{{ item.suspendedAt ? '恢复群组' : '停用群组' }}</button>
                  <button v-if="item.restrictedOwnerId" type="button" class="settings-button" @click="start('handover')">交接群主</button>
                  <button type="button" class="settings-button management-danger" @click="start('dissolve')"><Trash2 :size="15" aria-hidden="true" />解散群聊</button>
                </template>
                <template v-else-if="!item.administrator && !item.deletedAt">
                  <button type="button" class="settings-button" @click="start('slots')">建群额度</button>
                  <button v-if="!item.bannedAt" type="button" class="settings-button" @click="start(item.restrictionReason ? 'restore' : 'restrict')">{{ item.restrictionReason ? '解除限制' : '限制使用' }}</button>
                  <button type="button" class="settings-button" :class="{ 'management-danger': !item.bannedAt }" @click="start(item.bannedAt ? 'unban' : 'ban')">{{ item.bannedAt ? '解除本服封禁' : '封禁本服账号' }}</button>
                </template>
              </div>
              <form v-else-if="operation" class="management-confirm" @submit.prevent="apply">
                <strong>{{ actionLabel[operation] }} · {{ name(item) }}</strong>
                <p class="management-meta">{{ actionDescription[operation] }}</p>
                <label v-if="operation === 'slots'" class="settings-field">可用额度<input v-model.number="available" type="number" min="0" step="1" required :disabled="busy" /></label>
                <template v-if="operation === 'restrict'">
                  <label class="settings-field">限制原因<input v-model="restriction" maxlength="100" required :disabled="busy" /></label>
                  <div class="settings-toggle">
                    <span>同时暂停附件下载</span>
                    <input v-model="downloadsBlocked" type="checkbox" aria-label="同时暂停附件下载" :disabled="busy" />
                  </div>
                </template>
                <label v-if="operation === 'handover'" class="settings-field">接任成员账号 ID<input v-model="memberId" required maxlength="36" :disabled="busy" /></label>
                <label v-if="operation === 'dissolve' || operation === 'handover'" class="settings-field">输入完整群名确认<input v-model="confirmation" :disabled="busy" maxlength="100" /></label>
                <label v-if="operation === 'suspend'" class="settings-field">停用原因<select v-model="reason" :disabled="busy"><option value="SERVICE_ENDED">服务到期</option><option value="MODERATION">管理处理</option></select></label>
                <InlineFeedback :message="actionError" :pending="busy ? '正在处理…' : ''" />
                <div class="management-actions">
                  <button type="button" class="settings-button" :disabled="busy" @click="operation = undefined">取消</button>
                  <button type="submit" class="confirm-button" :class="{ 'management-danger': operation === 'dissolve' || operation === 'ban' }" :disabled="busy || ((operation === 'dissolve' || operation === 'handover') && confirmation !== name(item))">确认{{ actionLabel[operation] }}</button>
                </div>
              </form>
            </div>
          </ExpandSection>
          <button type="button" class="disclosure-trigger" :disabled="busy" :aria-label="`${selectedId === item.id ? '收起' : '展开'}详情，${name(item)}`" :aria-expanded="selectedId === item.id"
            :aria-controls="selectedId === item.id ? `managed-${item.id}` : undefined" @click="showDetails(item.id)">
            <ChevronRight :size="12" aria-hidden="true" class="disclosure-arrow" :class="{ 'is-open': selectedId === item.id }" />{{ selectedId === item.id ? '收起详情' : '展开详情' }}
          </button>
        </article>
        <InlineFeedback :pending="loading ? '正在读取…' : ''" />
      </div>
      <InlineFeedback :message="listError" />
    </section>
  </div>
</template>

<style scoped>
.management-dialog { display: flex; flex-direction: column; gap: 12px; width: min(560px, calc(100vw - 32px)); height: min(640px, calc(100dvh - 32px)); padding: 24px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); font-size: 14px; }
.management-header, .management-heading, .management-search, .management-actions { display: flex; align-items: center; gap: 8px; }
.management-header { justify-content: space-between; }
.management-header h2, .management-details p { margin: 0; overflow-wrap: anywhere; }
.management-search input, .management-confirm input, .management-confirm select { min-width: 0; min-height: 36px; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--background); color: var(--text); font: inherit; }
.management-search input { flex: 1; }
.management-list { flex: 1; min-height: 0; overflow-y: auto; }
.management-row { display: grid; gap: 6px; padding: 12px 0; border-bottom: 1px solid var(--border-soft); }
.management-identity { display: grid; flex: 1; min-width: 0; }
.management-identity strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.management-heading :deep(.management-avatar) { width: 32px; height: 32px; flex-shrink: 0; border-radius: 50%; object-fit: cover; }
.management-group-avatar { display: grid; place-items: center; width: 32px; height: 32px; flex-shrink: 0; overflow: hidden; border-radius: 6px; background: var(--panel-raised); color: var(--muted); }
.management-group-avatar img { width: 100%; height: 100%; object-fit: cover; }
.management-meta, .management-history { color: var(--muted); font-size: 12px; line-height: 1.5; }
.management-status, .management-danger { color: var(--danger); }
.management-details, .management-confirm { display: grid; gap: 8px; padding: 4px 0; }
.management-id { overflow-wrap: anywhere; }
.management-history { margin: 0; padding-inline-start: 18px; }
.management-actions { flex-wrap: wrap; justify-content: flex-end; }
.management-group-actions { column-gap: 16px; }
.management-actions button { display: inline-flex; align-items: center; gap: 5px; }
.management-confirm { border-top: 1px solid var(--border-soft); }
.management-row .disclosure-trigger { font-size: 12px; }
@media (max-width: 420px) { .management-dialog { padding: 18px; } }
</style>
