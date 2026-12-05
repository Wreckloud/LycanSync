<script setup lang="ts">
import { onMounted, onScopeDispose, ref, useId } from 'vue';
import { ChevronRight } from '@lucide/vue';
import { accessLinkStatus } from '../auth/accountAccess';
import { createGroupAccountInvitation, getGroupAccountInvitationPolicy, listGroupAccountInvitations, readGroupAccountInvitation,
  revokeGroupAccountInvitation, type GroupAccountInvitation } from '../group/groupApi';
import ExpandSection from './ExpandSection.vue';
import InlineFeedback from './InlineFeedback.vue';

const props = defineProps<{ groupId: string }>();
const emit = defineEmits<{ notice: [message: string] }>();
const allowed = ref<boolean>();
const links = ref<GroupAccountInvitation[]>([]);
const busy = ref(false);
const error = ref('');
const open = ref(false);
const offset = ref(0);
const selectedForRevocation = ref('');
const linkUrl = ref('');
const createdLinkId = ref('');
const listId = useId();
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
async function readPolicy() {
  const result = await getGroupAccountInvitationPolicy(props.groupId, lifetime.signal);
  if (!lifetime.signal.aborted) allowed.value = result.canInviteNewAccounts;
}
async function readPage(next: number) {
  const result = await listGroupAccountInvitations(props.groupId, next, lifetime.signal);
  if (lifetime.signal.aborted) return;
  if (next && !result.length) { await readPage(next - pageSize); return; }
  links.value = result;
  offset.value = next;
  today.value = Date.now();
}
function toggleHistory() {
  selectedForRevocation.value = '';
  open.value = !open.value;
  if (open.value) void run(() => readPage(0));
}
function generate() {
  void run(async () => {
    const result = await createGroupAccountInvitation(props.groupId, lifetime.signal);
    if (lifetime.signal.aborted) return;
    linkUrl.value = result.url;
    createdLinkId.value = result.record.id;
    if (open.value) await readPage(0);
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
function revoke(id: string) {
  void run(async () => {
    await revokeGroupAccountInvitation(props.groupId, id, lifetime.signal);
    if (lifetime.signal.aborted) return;
    selectedForRevocation.value = '';
    if (createdLinkId.value === id) { createdLinkId.value = ''; linkUrl.value = ''; }
    emit('notice', '邀请已撤销。');
    await readPage(offset.value);
  });
}

onMounted(() => void run(readPolicy));
onScopeDispose(() => lifetime.abort());
</script>

<template>
  <section class="group-account-invitations" aria-label="邀请新账号">
    <strong>邀请还没有本服账号的朋友</strong>
    <small v-if="allowed">链接只能用一次，注册后会直接加入这个群。</small>
    <small v-else-if="allowed === false">本群目前不能邀请新账号。如需开通，请联系服主。</small>
    <button v-if="allowed" type="button" class="settings-button" :disabled="busy" @click="generate">生成新人邀请链接</button>
    <div v-if="linkUrl" class="new-invitation-url">
      <input :value="linkUrl" aria-label="新人邀请链接" readonly />
      <button type="button" class="settings-button" :disabled="busy || !allowed" @click="copy(createdLinkId)">复制链接</button>
    </div>
    <ExpandSection :id="listId" :open="open">
      <p v-if="!links.length && !busy" class="group-invitation-empty">暂无新人邀请记录。</p>
      <div v-for="entry in links" :key="entry.record.id" class="group-invitation-record">
        <small>{{ entry.usedByNickname ? `${entry.usedByNickname} 已使用` : accessLinkStatus(entry.record, today) }} · {{ time.format(new Date(entry.record.createdAt)) }}</small>
        <div v-if="accessLinkStatus(entry.record, today) === '待使用'" class="group-invitation-actions">
          <template v-if="selectedForRevocation === entry.record.id">
            <button type="button" :disabled="busy" @click="selectedForRevocation = ''">取消</button>
            <button type="button" :disabled="busy" @click="revoke(entry.record.id)">确认撤销</button>
          </template>
          <template v-else>
            <button v-if="allowed" type="button" :disabled="busy" @click="copy(entry.record.id)">复制链接</button>
            <button type="button" :disabled="busy" @click="selectedForRevocation = entry.record.id">撤销</button>
          </template>
        </div>
      </div>
      <div v-if="offset || links.length === pageSize" class="group-invitation-actions">
        <button type="button" :disabled="busy || !offset" @click="run(() => readPage(offset - pageSize))">上一页</button>
        <button type="button" :disabled="busy || links.length < pageSize" @click="run(() => readPage(offset + pageSize))">下一页</button>
      </div>
    </ExpandSection>
    <button type="button" class="disclosure-trigger" :aria-expanded="open" :aria-controls="listId" :disabled="busy" @click="toggleHistory">
      <ChevronRight :size="12" class="disclosure-arrow" :class="{ 'is-open': open }" aria-hidden="true" />{{ open ? '收起邀请记录' : '展开邀请记录' }}
    </button>
    <InlineFeedback :message="error" :pending="busy ? '正在处理邀请…' : ''" />
    <button v-if="allowed === undefined && error" type="button" :disabled="busy" @click="run(readPolicy)">重新读取邀请权限</button>
  </section>
</template>

<style scoped>
.group-account-invitations { display: grid; gap: 7px; justify-items: start; border-top: 1px solid var(--border-soft); padding-top: 12px; }
.group-account-invitations small, .group-invitation-empty { color: var(--muted); font-size: 12px; }
.new-invitation-url, .group-invitation-record, .group-invitation-actions { display: flex; align-items: center; gap: 6px; }
.new-invitation-url, .group-account-invitations :deep(.expand-section) { width: 100%; min-width: 0; }
.new-invitation-url input { flex: 1; min-width: 0; padding: 6px 8px; color: var(--text); background: var(--background); border: 1px solid var(--border); border-radius: 5px; }
.group-invitation-record { flex-wrap: wrap; justify-content: space-between; padding: 6px 0; border-bottom: 1px solid var(--border-soft); }
.group-invitation-actions { flex-wrap: wrap; justify-content: flex-end; }
</style>
