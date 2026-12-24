<script setup lang="ts">
import { onMounted, onScopeDispose, ref } from 'vue';
import { ChevronDown } from '@lucide/vue';
import { accessLinkStatus } from '../auth/accountAccess';
import { createGroupAccountInvitation, listGroupAccountInvitations, readGroupAccountInvitation,
  revokeGroupAccountInvitation, type GroupAccountInvitation, type GroupAccountInvitationLink,
  type GroupAccountInvitationRecord } from '../group/groupApi';
import { readWithRetry } from '../auth/readWithRetry';
import { useListEnd } from './useListEnd';
import InlineFeedback from './InlineFeedback.vue';

const props = defineProps<{ groupId: string; isOwner: boolean; userId: string }>();
const emit = defineEmits<{ notice: [message: string] }>();
type InvitationRow = GroupAccountInvitation & { revoked?: boolean };
const draft = ref<GroupAccountInvitationLink | null>(null);
const links = ref<InvitationRow[]>([]);
const showHistory = ref(false);
const historyLoaded = ref(false);
const busy = ref(false);
const error = ref('');
const history = ref<HTMLElement>();
const offset = ref(0);
const hasMore = ref(false);
const readError = ref('');
const selectedForRevocation = ref('');
const lifetime = new AbortController();
const pageSize = 20;
const today = ref(Date.now());
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' });

function active() { return !lifetime.signal.aborted; }
async function run(task: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try { await task(); }
  catch (cause) { if (active()) error.value = cause instanceof Error ? cause.message : '邀请操作失败。'; }
  finally { if (active()) busy.value = false; }
}
function markRevoked(id: string) {
  const found = links.value.find(entry => entry.record.id === id);
  if (found) found.revoked = true;
}
async function loadMore() {
  try {
    const page = await readWithRetry(() => listGroupAccountInvitations(props.groupId, offset.value, lifetime.signal), active);
    if (!active()) return;
    const known = new Set(links.value.map(entry => entry.record.id));
    const added = page.filter(entry => !known.has(entry.record.id));
    links.value.push(...added);
    offset.value += page.length;
    historyLoaded.value = true;
    hasMore.value = page.length === pageSize && added.length > 0;
    today.value = Date.now();
  } catch {
    if (active()) readError.value = '邀请记录加载失败，请关闭窗口后重新打开。';
  }
}
useListEnd(history, () => showHistory.value && hasMore.value && !busy.value && !readError.value, () => run(loadMore));

function toggleHistory() {
  showHistory.value = !showHistory.value;
  if (showHistory.value && !historyLoaded.value && !readError.value) void run(loadMore);
}
function ensureInvitation(replaceId?: string) {
  void run(async () => {
    const result = await createGroupAccountInvitation(props.groupId, lifetime.signal, replaceId);
    if (!active()) return;
    draft.value = result;
    if (showHistory.value || historyLoaded.value) {
      offset.value = 0;
      links.value = [];
      await loadMore();
    }
    today.value = Date.now();
    history.value?.scrollTo(0, 0);
  });
}
function generate() { ensureInvitation(); }
function replace() { if (draft.value) ensureInvitation(draft.value.record.id); }
function copy(id: string) {
  void run(async () => {
    const { url } = await readGroupAccountInvitation(props.groupId, id, lifetime.signal);
    if (!active()) return;
    if (window.lycanDesktop) await window.lycanDesktop.copyText(url);
    else await navigator.clipboard.writeText(url);
    if (active()) emit('notice', '邀请链接已复制。');
  });
}
function status(record: GroupAccountInvitationRecord) {
  if (record.revokedAt) return '已撤销';
  if (record.useCount >= record.useLimit) return '已用完';
  return accessLinkStatus(record, today.value);
}
function rowStatus(entry: InvitationRow) { return entry.revoked ? '已撤销' : status(entry.record); }
function revoke(id: string) {
  void run(async () => {
    await revokeGroupAccountInvitation(props.groupId, id, lifetime.signal);
    if (!active()) return;
    selectedForRevocation.value = '';
    if (draft.value?.record.id === id) draft.value = null;
    if (historyLoaded.value) markRevoked(id);
    emit('notice', '邀请已撤销。');
  });
}

onMounted(() => ensureInvitation());
onScopeDispose(() => lifetime.abort());
</script>

<template>
  <section class="group-account-invitations" aria-label="群组邀请">
    <div class="invitation-policy">
      <small v-if="draft?.record.registrationAllowed">已有账号可直接加入，新朋友可注册并加入本群。</small>
      <small v-else-if="draft">此链接仅限已有本服账号的朋友使用。</small>
      <small v-else-if="!busy && !error">当前没有可分享的链接。</small>
      <small v-if="draft">7 天有效 · 已使用 {{ draft.record.useCount }}/{{ draft.record.useLimit }} 次 · {{ time.format(new Date(draft.record.expiresAt)) }} 过期</small>
      <button v-if="!draft" type="button" class="settings-button" :disabled="busy" @click="generate">生成邀请链接</button>
    </div>
    <div v-if="draft" class="new-invitation-url">
      <input :value="draft.url" aria-label="通用邀请链接" readonly />
      <button type="button" class="confirm-button" :disabled="busy" @click="copy(draft.record.id)">复制链接</button>
    </div>
    <div v-if="draft" class="invitation-actions">
      <template v-if="selectedForRevocation === draft.record.id">
        <button type="button" class="settings-button" :disabled="busy" @click="selectedForRevocation = ''">取消</button>
        <button type="button" class="settings-button" :disabled="busy" @click="revoke(draft.record.id)">确认撤销</button>
      </template>
      <template v-else>
        <button type="button" class="settings-button" :disabled="busy" @click="replace">更换链接</button>
        <button type="button" class="settings-button" :disabled="busy" @click="selectedForRevocation = draft.record.id">撤销</button>
      </template>
    </div>
    <InlineFeedback :message="error" :pending="busy ? (draft ? '正在处理…' : '正在读取邀请链接…') : ''" />
    <div class="management-section">
      <button type="button" class="menu-action" :disabled="busy" :aria-expanded="showHistory" @click="toggleHistory">邀请记录<ChevronDown :size="15" /></button>
    </div>
    <div v-show="showHistory" class="invitation-history-section">
      <div ref="history" class="group-invitation-history">
        <p v-if="!links.length && !busy && !error && !readError" class="group-invitation-empty">暂无邀请记录。</p>
        <div v-for="entry in links" :key="entry.record.id" class="group-invitation-record">
          <small>{{ rowStatus(entry) }} · {{ entry.record.useCount }}/{{ entry.record.useLimit }} 次 · {{ time.format(new Date(entry.record.createdAt)) }}<template v-if="isOwner"> · {{ entry.creatorNickname }}</template><template v-if="entry.usedByNicknames.length"> · {{ entry.usedByNicknames.join('、') }} 已使用</template></small>
          <div v-if="rowStatus(entry) === '待使用'" class="group-invitation-actions">
            <template v-if="selectedForRevocation === entry.record.id">
              <button type="button" class="settings-button" :disabled="busy" @click="selectedForRevocation = ''">取消</button>
              <button type="button" class="settings-button" :disabled="busy" @click="revoke(entry.record.id)">确认撤销</button>
            </template>
            <template v-else>
              <button v-if="entry.record.creatorId === userId" type="button" class="settings-button" :disabled="busy" @click="copy(entry.record.id)">复制链接</button>
              <button type="button" class="settings-button" :disabled="busy" @click="selectedForRevocation = entry.record.id">撤销</button>
            </template>
          </div>
        </div>
        <InlineFeedback class="list-feedback" :message="readError" :pending="busy && !links.length ? '正在加载邀请记录…' : ''" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.group-account-invitations { display: grid; gap: 7px; justify-items: start; }
.invitation-policy { display: grid; gap: 7px; align-content: start; justify-items: start; }
.management-section { width: 100%; border-top: 1px solid var(--border); padding-top: 10px; }
.management-section .menu-action { padding-inline: 0; font-size: 14px; }
.management-section .menu-action svg:last-child { margin-left: auto; }
.management-section button[aria-expanded="true"] svg { transform: rotate(180deg); }
.invitation-history-section { display: grid; gap: 7px; justify-items: start; width: 100%; }
.group-invitation-history { width: 100%; height: min(240px, 32dvh); overflow-y: auto; overscroll-behavior: contain; border-top: 1px solid var(--border-soft); }
.group-account-invitations small, .group-invitation-empty { color: var(--muted); font-size: 12px; }
.new-invitation-url, .group-invitation-record, .group-invitation-actions { display: flex; align-items: center; gap: 6px; }
.new-invitation-url, .group-invitation-record { width: 100%; min-width: 0; }
.group-invitation-empty { margin: 0; }
.new-invitation-url input { flex: 1; min-width: 0; padding: 6px 8px; color: var(--text); background: var(--background); border: 1px solid var(--border); border-radius: 5px; }
.group-invitation-record { flex-wrap: wrap; justify-content: space-between; padding: 6px 0; border-bottom: 1px solid var(--border-soft); }
.group-invitation-actions { justify-content: flex-end; }
.invitation-actions { display: flex; flex-wrap: wrap; gap: 6px; justify-content: flex-end; width: 100%; }
</style>
