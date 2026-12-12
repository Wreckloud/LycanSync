<script setup lang="ts">
import { onMounted, onScopeDispose, ref } from 'vue';
import { accessLinkStatus } from '../auth/accountAccess';
import { createGroupAccountInvitation, getGroupAccountInvitationPolicy, listGroupAccountInvitations, readGroupAccountInvitation,
  revokeGroupAccountInvitation, type GroupAccountInvitation } from '../group/groupApi';
import { readWithRetry } from '../auth/readWithRetry';
import { useListEnd } from './useListEnd';
import InlineFeedback from './InlineFeedback.vue';

const props = defineProps<{ groupId: string }>();
const emit = defineEmits<{ notice: [message: string] }>();
const draft = ref<{ id: string; url: string } | null>(null);
const allowed = ref<boolean>();
type InvitationRow = GroupAccountInvitation & { revoked?: boolean };
const links = ref<InvitationRow[]>([]);
const busy = ref(false);
const error = ref('');
const history = ref<HTMLElement>();
const hasMore = ref(false);
const readError = ref('');
const selectedForRevocation = ref('');
const lifetime = new AbortController();
const pageSize = 20;
const today = ref(Date.now());
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' });

async function run(task: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try { await task(); }
  catch (cause) { if (!lifetime.signal.aborted) error.value = cause instanceof Error ? cause.message : '邀请操作失败。'; }
  finally { if (!lifetime.signal.aborted) busy.value = false; }
}
function active() { return !lifetime.signal.aborted; }
async function loadMore() {
  const start = links.value.length;
  try {
    if (allowed.value === undefined) {
      const policy = await readWithRetry(() => getGroupAccountInvitationPolicy(props.groupId, lifetime.signal), active);
      if (!active()) return;
      allowed.value = policy.canInviteNewAccounts;
    }
    const page = await readWithRetry(() => listGroupAccountInvitations(props.groupId, start, lifetime.signal), active);
    if (!active()) return;
    const known = new Set(links.value.map(entry => entry.record.id));
    const added = page.filter(entry => !known.has(entry.record.id));
    links.value.push(...added);
    hasMore.value = page.length === pageSize && added.length > 0;
    today.value = Date.now();
  } catch {
    if (active()) readError.value = allowed.value === undefined
      ? '邀请设置加载失败，请关闭窗口后重新打开。' : '邀请记录加载失败，请关闭窗口后重新打开。';
  }
}
useListEnd(history, () => hasMore.value && !busy.value && !readError.value, () => run(loadMore));
function generate() {
  void run(async () => {
    const result = await createGroupAccountInvitation(props.groupId, lifetime.signal);
    if (lifetime.signal.aborted) return;
    draft.value = { id: result.record.id, url: result.url };
    links.value.unshift({ record: result.record, usedByNickname: null });
    today.value = Date.now();
    history.value?.scrollTo(0, 0);
  });
}
function copy(id: string) {
  void run(async () => {
    const result = await readGroupAccountInvitation(props.groupId, id, lifetime.signal);
    if (lifetime.signal.aborted) return;
    if (window.lycanDesktop) await window.lycanDesktop.copyText(result.url);
    else await navigator.clipboard.writeText(result.url);
    if (!lifetime.signal.aborted) emit('notice', '新人邀请链接已复制。');
  });
}
function status(entry: InvitationRow) {
  return entry.revoked ? '已撤销' : accessLinkStatus(entry.record, today.value);
}
function revoke(entry: InvitationRow) {
  const id = entry.record.id;
  void run(async () => {
    await revokeGroupAccountInvitation(props.groupId, id, lifetime.signal);
    if (lifetime.signal.aborted) return;
    selectedForRevocation.value = '';
    if (draft.value?.id === id) draft.value = null;
    emit('notice', '邀请已撤销。');
    entry.revoked = true;
  });
}

onMounted(() => run(loadMore));
onScopeDispose(() => lifetime.abort());
</script>

<template>
  <section class="group-account-invitations" aria-label="邀请新账号">
    <strong>邀请还没有本服账号的朋友</strong>
    <div class="invitation-policy">
      <small v-if="allowed">链接只能用一次，注册后会直接加入这个群。</small>
      <small v-else-if="allowed === false">本群目前不能邀请新账号。如需开通，请联系服主。</small>
      <button v-if="allowed" type="button" class="settings-button" :disabled="busy" @click="generate">生成新人邀请链接</button>
    </div>
    <div v-if="draft && allowed" class="new-invitation-url">
      <input :value="draft.url" aria-label="新人邀请链接" readonly />
      <button type="button" class="settings-button" :disabled="busy" @click="copy(draft.id)">复制链接</button>
    </div>
    <strong>新人邀请记录</strong>
    <div ref="history" class="group-invitation-history">
      <p v-if="!links.length && !busy && !error && !readError" class="group-invitation-empty">暂无新人邀请记录。</p>
      <div v-for="entry in links" :key="entry.record.id" class="group-invitation-record">
        <small>{{ entry.usedByNickname ? `${entry.usedByNickname} 已使用` : status(entry) }} · {{ time.format(new Date(entry.record.createdAt)) }}</small>
        <div v-if="status(entry) === '待使用'" class="group-invitation-actions">
          <template v-if="selectedForRevocation === entry.record.id">
            <button type="button" :disabled="busy" @click="selectedForRevocation = ''">取消</button>
            <button type="button" :disabled="busy" @click="revoke(entry)">确认撤销</button>
          </template>
          <template v-else>
            <button v-if="allowed && draft?.id !== entry.record.id" type="button" :disabled="busy" @click="copy(entry.record.id)">复制链接</button>
            <button type="button" :disabled="busy" @click="selectedForRevocation = entry.record.id">撤销</button>
          </template>
        </div>
      </div>
      <InlineFeedback class="list-feedback" :message="error || readError" :pending="busy && !links.length ? '正在读取邀请设置…' : ''" />
    </div>
  </section>
</template>

<style scoped>
.group-account-invitations { display: grid; gap: 7px; justify-items: start; border-top: 1px solid var(--border-soft); padding-top: 12px; }
.invitation-policy { display: grid; gap: 7px; align-content: start; justify-items: start; min-height: 62px; }
.group-invitation-history { width: 100%; height: min(240px, 32dvh); overflow-y: auto; overscroll-behavior: contain; border-top: 1px solid var(--border-soft); }
.group-account-invitations small, .group-invitation-empty { color: var(--muted); font-size: 12px; }
.new-invitation-url, .group-invitation-record, .group-invitation-actions { display: flex; align-items: center; gap: 6px; }
.new-invitation-url, .group-invitation-record { width: 100%; min-width: 0; }
.group-invitation-empty { margin: 0; }
.new-invitation-url input { flex: 1; min-width: 0; padding: 6px 8px; color: var(--text); background: var(--background); border: 1px solid var(--border); border-radius: 5px; }
.group-invitation-record { flex-wrap: wrap; justify-content: space-between; padding: 6px 0; border-bottom: 1px solid var(--border-soft); }
.group-invitation-actions { flex-wrap: wrap; justify-content: flex-end; }
</style>
