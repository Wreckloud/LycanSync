<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref } from 'vue';
import { ChevronRight, Trash2, UsersRound, X } from '@lucide/vue';
import { ApiRequestError } from '../../auth/authApi';
import { managementRequest, suspensionLabels, type ManagedGroup, type ManagedMember, type ManagementEvent, type ManagementPage, type SuspensionReason } from '../../settings/serverManagement';
import Avatar from '../Avatar.vue';
import ExpandSection from '../ExpandSection.vue';
import InlineFeedback from '../InlineFeedback.vue';
import { keepDialogFocus } from '../dialogFocus';
import { useBackdropDismiss } from '../useBackdropDismiss';

type Operation = 'suspend' | 'resume' | 'dissolve' | 'ban' | 'unban';
const props = defineProps<{ mode: 'groups' | 'members' }>();
const emit = defineEmits<{ close: []; denied: [message: string] }>();
const dialog = ref<HTMLElement>();
const search = ref('');
const query = ref('');
const offset = ref(0);
const pageSize = 30;
const page = ref<ManagementPage<ManagedGroup | ManagedMember>>();
const loading = ref(false);
const busy = ref(false);
const listError = ref('');
const detailsError = ref('');
const actionError = ref('');
const notice = ref('');
const selectedId = ref('');
const history = ref<ManagementEvent[]>([]);
const readingHistory = ref(false);
const operation = ref<Operation>();
const reason = ref<SuspensionReason>('MODERATION');
const confirmation = ref('');
let listRequest: AbortController | undefined;
let eventRequest: AbortController | undefined;
const lifetime = new AbortController();
const selected = computed(() => page.value?.items.find(item => item.id === selectedId.value));
const actionLabel: Record<Operation, string> = { suspend: '停用群组', resume: '恢复群组', dissolve: '解散群聊', ban: '封禁本服账号', unban: '解除本服封禁' };
const actionDescription: Record<Operation, string> = {
  suspend: '成员仍可查看历史消息。停用期间无法发消息、加入群组或进入语音。',
  resume: '成员可以重新发消息、加入群组和进入语音。',
  dissolve: '解散会结束语音并删除群聊、消息和附件，无法恢复。',
  ban: '该账号会退出本服和语音。保留账号资料、历史消息和群内资格。',
  unban: '该账号可以重新登录本服。',
};
const eventLabel: Record<string, string> = { SUSPEND_GROUP: '停用群组', RESUME_GROUP: '恢复群组', BAN_MEMBER: '封禁账号', UNBAN_MEMBER: '解除封禁' };
const backdrop = useBackdropDismiss(close);
const title = computed(() => props.mode === 'groups' ? '群组管理' : '成员管理');

function close() { if (!busy.value) emit('close'); }
function escape() { if (!busy.value && operation.value) operation.value = undefined; else close(); }
function name(item: ManagedGroup | ManagedMember) { return 'name' in item ? item.name : item.nickname; }
function date(value: string) { return new Date(value).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' }); }
function errorMessage(cause: unknown, fallback: string) {
  const message = cause instanceof Error ? cause.message : fallback;
  if (cause instanceof ApiRequestError && (cause.status === 401 || cause.status === 403)) emit('denied', message);
  return message;
}

async function load() {
  listRequest?.abort();
  const request = listRequest = new AbortController();
  loading.value = true;
  listError.value = '';
  try {
    const params = new URLSearchParams({ search: query.value, offset: String(offset.value) });
    const response = await managementRequest<ManagementPage<ManagedGroup | ManagedMember>>(`${props.mode}?${params}`, 'GET', undefined, request.signal);
    if (request.signal.aborted) return;
    if (!response.items.length && offset.value) { offset.value -= pageSize; await load(); return; }
    page.value = response;
    if (selectedId.value && !selected.value) showDetails('');
  } catch (cause) {
    if (!request.signal.aborted) listError.value = errorMessage(cause, '无法读取列表，请重试。');
  } finally { if (!request.signal.aborted) loading.value = false; }
}

async function loadHistory(id: string) {
  eventRequest?.abort();
  const request = eventRequest = new AbortController();
  detailsError.value = '';
  readingHistory.value = true;
  try {
    const result = await managementRequest<ManagementEvent[]>(`events/${id}`, 'GET', undefined, request.signal);
    if (!request.signal.aborted) history.value = result;
  } catch (cause) {
    if (!request.signal.aborted) detailsError.value = errorMessage(cause, '无法读取操作记录。');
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
  showPage(0);
}

function showPage(next: number) {
  offset.value = next;
  page.value = undefined;
  showDetails('');
  void load();
}

async function start(next: Operation) {
  operation.value = next;
  confirmation.value = '';
  reason.value = 'MODERATION';
  actionError.value = '';
  notice.value = '';
  await nextTick();
  dialog.value?.querySelector<HTMLElement>('.management-confirm input, .management-confirm select, .management-confirm button')?.focus();
}

async function apply() {
  const item = selected.value;
  const action = operation.value;
  if (busy.value || !item || !action || (action === 'dissolve' && confirmation.value !== name(item))) return;
  busy.value = true;
  actionError.value = '';
  try {
    const id = item.id;
    switch (action) {
      case 'suspend': await managementRequest(`groups/${id}/suspension`, 'PUT', { reason: reason.value }, lifetime.signal); break;
      case 'resume': await managementRequest(`groups/${id}/suspension`, 'DELETE', undefined, lifetime.signal); break;
      case 'dissolve': await managementRequest(`groups/${id}`, 'DELETE', { confirmation: confirmation.value }, lifetime.signal); break;
      case 'ban': await managementRequest(`members/${id}/ban`, 'PUT', undefined, lifetime.signal); break;
      case 'unban': await managementRequest(`members/${id}/ban`, 'DELETE', undefined, lifetime.signal); break;
    }
    if (lifetime.signal.aborted) return;
    operation.value = undefined;
    notice.value = { suspend: '群组已停用。', resume: '群组已恢复。', dissolve: '群聊已解散。', ban: '账号已封禁。', unban: '账号已解封。' }[action];
    await load();
    if (selectedId.value === item.id) void loadHistory(item.id);
    await nextTick();
    dialog.value?.focus({ preventScroll: true });
  } catch (cause) {
    if (!lifetime.signal.aborted) actionError.value = errorMessage(cause, '操作未完成，请重试。');
  } finally { busy.value = false; }
}

onMounted(() => { dialog.value?.focus(); void load(); });
onScopeDispose(() => { lifetime.abort(); listRequest?.abort(); eventRequest?.abort(); });
</script>

<template>
  <div class="dialog-backdrop" v-on="backdrop" @keydown.esc.stop="escape">
    <section ref="dialog" class="management-dialog" role="dialog" aria-modal="true" aria-labelledby="management-title" tabindex="-1" @keydown="keepDialogFocus">
      <header class="management-header">
        <h2 id="management-title">{{ title }}</h2>
        <button type="button" class="dialog-close" :disabled="busy" @click="close"><X :size="16" aria-hidden="true" />关闭</button>
      </header>
      <form class="management-search" @submit.prevent="submitSearch">
        <input v-model="search" type="search" :aria-label="mode === 'groups' ? '搜索群组' : '搜索成员'" :placeholder="mode === 'groups' ? '搜索群名或群主' : '搜索昵称或账号 ID'" maxlength="100" :disabled="busy" />
        <button type="submit" class="settings-button" :disabled="busy">搜索</button>
      </form>
      <InlineFeedback :message="listError" :status="notice" :pending="loading ? '正在读取…' : ''" />
      <button v-if="listError" type="button" class="settings-button" :disabled="busy || loading" @click="load">重试</button>
      <div class="management-list" :aria-busy="loading">
        <p v-if="page && !page.items.length" class="management-meta">{{ query ? '没有找到匹配的记录。' : '暂无记录。' }}</p>
        <article v-for="item in page?.items" :key="item.id" class="management-row">
          <div class="management-heading">
            <span v-if="'name' in item" class="management-group-avatar">
              <img v-if="item.avatar" :src="item.avatar" alt="" />
              <UsersRound v-else :size="18" aria-hidden="true" />
            </span>
            <Avatar v-else class="management-avatar" :src="item.avatar" :icon-size="20" />
            <div class="management-identity">
              <strong :title="name(item)">{{ name(item) }}</strong>
              <small v-if="'ownerNickname' in item" class="management-meta">群主 {{ item.ownerNickname }} · {{ item.memberCount }} 人</small>
              <small v-else-if="item.administrator" class="management-meta">服主</small>
            </div>
            <small v-if="'suspendedAt' in item && item.suspendedAt" class="management-status">已停用</small>
            <small v-else-if="'deletedAt' in item && item.deletedAt" class="management-meta">已注销</small>
            <small v-else-if="'bannedAt' in item && item.bannedAt" class="management-status">已封禁</small>
          </div>
          <ExpandSection :id="`managed-${item.id}`" :open="selectedId === item.id" unmount-on-close>
            <div class="management-details">
              <p class="management-meta">{{ date(item.createdAt) }} {{ 'name' in item ? '创建群组' : '加入服务器' }}</p>
              <p v-if="'suspendedAt' in item && item.suspendedAt" class="management-meta">{{ date(item.suspendedAt) }} 停用<span v-if="item.suspensionReason"> · {{ suspensionLabels[item.suspensionReason] }}</span></p>
              <p v-if="'bannedAt' in item && item.bannedAt" class="management-meta">{{ date(item.bannedAt) }} 封禁</p>
              <p v-if="'nickname' in item" class="management-meta management-id">账号 ID {{ item.id }}</p>
              <InlineFeedback :message="detailsError" :pending="readingHistory ? '正在读取操作记录…' : ''" />
              <button v-if="detailsError" type="button" class="settings-button" @click="loadHistory(item.id)">重试</button>
              <ul v-if="history.length" class="management-history" aria-label="最近的管理操作">
                <li v-for="(event, index) in history" :key="index">{{ event.actorNickname }} {{ date(event.createdAt) }} {{ eventLabel[event.action] }}<template v-if="event.reason"> · {{ suspensionLabels[event.reason] }}</template></li>
              </ul>
              <div v-if="!operation" class="management-actions" :class="{ 'management-group-actions': 'name' in item }">
                <template v-if="'name' in item">
                  <button type="button" class="settings-button" @click="start(item.suspendedAt ? 'resume' : 'suspend')">{{ item.suspendedAt ? '恢复群组' : '停用群组' }}</button>
                  <button type="button" class="settings-button management-danger" @click="start('dissolve')"><Trash2 :size="15" aria-hidden="true" />解散群聊</button>
                </template>
                <button v-else-if="!item.administrator && !item.deletedAt" type="button" class="settings-button" :class="{ 'management-danger': !item.bannedAt }" @click="start(item.bannedAt ? 'unban' : 'ban')">{{ item.bannedAt ? '解除本服封禁' : '封禁本服账号' }}</button>
              </div>
              <form v-else class="management-confirm" @submit.prevent="apply">
                <strong>{{ actionLabel[operation] }} · {{ name(item) }}</strong>
                <p class="management-meta">{{ actionDescription[operation] }}</p>
                <label v-if="operation === 'dissolve'" class="settings-field">输入完整群名确认<input v-model="confirmation" :disabled="busy" maxlength="100" /></label>
                <label v-if="operation === 'suspend'" class="settings-field">停用原因<select v-model="reason" :disabled="busy"><option value="SERVICE_ENDED">服务到期</option><option value="MODERATION">管理处理</option></select></label>
                <InlineFeedback :message="actionError" :pending="busy ? '正在处理…' : ''" />
                <div class="management-actions">
                  <button type="button" class="settings-button" :disabled="busy" @click="operation = undefined">取消</button>
                  <button type="submit" class="confirm-button" :class="{ 'management-danger': operation === 'dissolve' || operation === 'ban' }" :disabled="busy || (operation === 'dissolve' && confirmation !== name(item))">确认{{ actionLabel[operation] }}</button>
                </div>
              </form>
            </div>
          </ExpandSection>
          <button type="button" class="disclosure-trigger" :disabled="busy" :aria-label="`${selectedId === item.id ? '收起' : '展开'}详情，${name(item)}`" :aria-expanded="selectedId === item.id"
            :aria-controls="selectedId === item.id ? `managed-${item.id}` : undefined" @click="showDetails(item.id)">
            <ChevronRight :size="12" aria-hidden="true" class="disclosure-arrow" :class="{ 'is-open': selectedId === item.id }" />{{ selectedId === item.id ? '收起详情' : '展开详情' }}
          </button>
        </article>
      </div>
      <footer v-if="offset || page?.hasMore" class="management-actions">
        <button type="button" class="settings-button" :disabled="busy || loading || offset === 0" @click="showPage(offset - pageSize)">上一页</button>
        <button type="button" class="settings-button" :disabled="busy || loading || !page?.hasMore" @click="showPage(offset + pageSize)">下一页</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.management-dialog { display: flex; flex-direction: column; gap: 12px; width: min(560px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); padding: 24px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); font-size: 14px; }
.management-header, .management-heading, .management-search, .management-actions { display: flex; align-items: center; gap: 8px; }
.management-header { justify-content: space-between; }
.management-header h2, .management-details p { margin: 0; }
.management-search input, .management-confirm input, .management-confirm select { min-width: 0; min-height: 36px; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--background); color: var(--text); font: inherit; }
.management-search input { flex: 1; }
.management-list { min-height: 0; overflow-y: auto; scrollbar-gutter: stable; }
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
