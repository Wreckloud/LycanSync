<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue';
import { ArrowRight, ChevronRight, Copy, Pencil, RefreshCw, Trash2, X } from '@lucide/vue';
import Avatar from './Avatar.vue';
import ExpandSection from './ExpandSection.vue';
import { useListEnd } from './useListEnd';
import InlineFeedback from './InlineFeedback.vue';
import { motionDurationMs } from '../styles/motion';
import MemberPicker, { type MemberOption } from './MemberPicker.vue';
import MemberIdentity from './MemberIdentity.vue';
import SegmentedControl from './SegmentedControl.vue';
import { loadRecoveryMembers } from '../settings/loadServerMembers';
import { accessLinkStatus, type AccessLinkRecord, type AccessLinkRevocationReason } from '../auth/accountAccess';
import { useMemberAccess, type MemberAccessMode, type AccessLinkFilter } from '../settings/useMemberAccess';
import { useBackdropDismiss } from './useBackdropDismiss';
import { keepDialogFocus } from './dialogFocus';

const props = defineProps<{ mode: MemberAccessMode; active: boolean }>();
const emit = defineEmits<{ close: []; manage: []; notice: [message: string] }>();
const memberScroll = ref(0);
const memberSearch = ref('');
const dialog = ref<HTMLElement | null>(null);
const stage = ref<HTMLElement | null>(null);
let animation: Animation | undefined;
let motion = 0;
const linkInput = ref<HTMLInputElement | null>(null);
const selectedMember = ref<MemberOption | null>(null);
const operation = ref<'recovery' | 'revoke' | 'renew' | null>(null);
const selectedLink = ref<AccessLinkRecord | null>(null);
const editingNote = ref('');
const editingNoteId = ref('');
let noteButton: HTMLElement | null = null;
const generatedForConfirmation = ref(false);
const { links, hasMore, endedInvitation, recoveryChanged, filter, note, target, generatedUrl, generatedRecord, error, recordsError,
  recordsLoaded, busy, refreshing, locked, currentTime, refresh, prepareInvitation,
  generate, revoke, copyLink, saveNote, viewRecords, expandedId, details, detailsError, loadingDetails,
  loadDetails, collapseDetails } = useMemberAccess(computed(() => props.active), props.mode, message => emit('notice', message));
const records = ref<HTMLElement>();
useListEnd(records, () => props.active && hasMore.value && !refreshing.value && !recordsError.value
  && !locked.value && !operation.value, () => refresh(true));
function checkVisibleRecords() {
  const list = records.value;
  if (!list) return;
  const middle = list.getBoundingClientRect().top + list.clientHeight / 2;
  let start = 0;
  while (start + 100 < links.value.length && list.children[start + 100]!.getBoundingClientRect().top <= middle) start += 100;
  viewRecords(start);
}
watch(filter, () => records.value?.scrollTo(0, 0));
const title = computed(() => ({ invite: '邀请新朋友', recovery: '恢复成员登录', links: '链接管理' })[props.mode]);
const pending = (link: AccessLinkRecord) => accessLinkStatus(link, currentTime.value) === '待使用';
const linkKind = (link: AccessLinkRecord) => link.kind === 'RECOVERY' ? '恢复链接' : '邀请链接';
const linkName = (link: AccessLinkRecord) => link.note || linkKind(link);
const revocationText: Record<Exclude<AccessLinkRevocationReason, 'MANUAL'>, string> = {
  REPLACED: '生成了新链接，旧链接随即被停用',
  ACCOUNT_CLOSED: '关联账号注销，链接也随之被停用',
  OWNER_TRANSFERRED: '完成服主交接，链接随之被停用',
  INVITE_SCOPE_CHANGED: '邀请权限发生变化，链接随之被停用',
};
const linkDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' });
const detailClockOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } satisfies Intl.DateTimeFormatOptions;
const detailClock = new Intl.DateTimeFormat('zh-CN', detailClockOptions);
const detailDate = new Intl.DateTimeFormat('zh-CN', { ...detailClockOptions, month: 'long', day: 'numeric' });
const detailDateWithYear = new Intl.DateTimeFormat('zh-CN', { ...detailClockOptions, year: 'numeric', month: 'long', day: 'numeric' });
const formatLinkTime = (value: string) => linkDate.format(new Date(value));
const formatDetailTime = (value: string, previous?: string) => {
  const date = new Date(value);
  const reference = new Date(previous ?? currentTime.value);
  if (previous && date.toDateString() === reference.toDateString()) return detailClock.format(date);
  return (date.getFullYear() === reference.getFullYear() ? detailDate : detailDateWithYear).format(date);
};
const expiredBeforeRevocation = (link: AccessLinkRecord) => !!details.value?.revocationReason && !!link.revokedAt
  && Date.parse(link.expiresAt) < Date.parse(link.revokedAt);
const existingRecovery = computed(() => !!selectedMember.value?.pendingRecoveryId);
const confirmationTitle = computed(() => {
  if (generatedForConfirmation.value) return operation.value === 'recovery' ? '恢复链接已生成' : '链接已重新生成';
  if (operation.value === 'recovery') return existingRecovery.value ? '重新生成恢复链接' : '确认恢复成员登录';
  return operation.value === 'revoke' ? '撤销链接' : '重新生成链接';
});
const confirmationAction = computed(() => {
  if (generatedForConfirmation.value) return '复制链接';
  if (operation.value === 'revoke') return '撤销链接';
  if (operation.value === 'renew') return '重新生成';
  return existingRecovery.value ? '重新生成恢复链接' : '生成恢复链接';
});
const filters: { id: AccessLinkFilter; label: string }[] = [
  { id: 'PENDING', label: '待使用' }, { id: 'USED', label: '已使用' }, { id: 'REVOKED', label: '已撤销' }, { id: 'ALL', label: '全部' },
];
const backdropEvents = useBackdropDismiss(close);

function close() { if (!locked.value) { if (operation.value) cancelOperation(); else emit('close'); } }
async function focusConfirmation() {
  await nextTick();
  const back = dialog.value?.querySelector<HTMLButtonElement>('.access-confirm .card-actions button');
  (back ?? dialog.value)?.focus({ preventScroll: true });
}
function selectMember(member: MemberOption) {
  if (selectedMember.value?.userId !== member.userId) note.value = `${member.nickname} 的恢复链接`;
  selectedMember.value = member; target.value = member.userId;
  error.value = ''; generatedForConfirmation.value = false; operation.value = 'recovery';
  void focusConfirmation();
}
function cancelOperation() {
  if (locked.value) return;
  recoveryChanged.value = false;
  operation.value = null;
  error.value = '';
}
async function confirmOperation() {
  if (locked.value || recoveryChanged.value) return;
  let done = false;
  if (operation.value === 'revoke' && selectedLink.value) done = await revoke(selectedLink.value.id);
  else {
    // 生成与复制分开操作，复制失败后保留结果，不重复生成或使刚发出的链接失效。
    if (generatedForConfirmation.value) done = await copyLink();
    else {
      const created = operation.value === 'recovery' ? await generate('RECOVERY', undefined, selectedMember.value?.pendingRecoveryId)
        : selectedLink.value && await generate(selectedLink.value.kind === 'RECOVERY' ? 'RECOVERY' : 'INVITE', selectedLink.value.id);
      generatedForConfirmation.value = !!created;
    }
  }
  if (done) operation.value = null;
  else if (generatedForConfirmation.value) await focusConfirmation();
}
async function copy(id?: string) {
  const trigger = document.activeElement;
  const copied = await copyLink(id);
  await nextTick();
  if (!copied && generatedUrl.value) { linkInput.value?.focus(); linkInput.value?.select(); }
  else if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
}
function edit(link: AccessLinkRecord, action: 'revoke' | 'renew') {
  selectedLink.value = link; generatedForConfirmation.value = false;
  error.value = ''; operation.value = action; void focusConfirmation();
}
async function editNote(link: AccessLinkRecord, event: MouseEvent) {
  noteButton = event.currentTarget as HTMLElement;
  editingNote.value = link.note; editingNoteId.value = link.id; error.value = '';
  await nextTick();
  const input = dialog.value?.querySelector<HTMLInputElement>('.access-note-input');
  input?.focus(); input?.select();
}
async function endNoteEdit(restoreFocus: boolean) {
  const opener = noteButton;
  editingNoteId.value = ''; noteButton = null;
  if (restoreFocus) {
    await nextTick(); opener?.focus({ preventScroll: true });
  }
}
async function submitNote(link: AccessLinkRecord, restoreFocus = false) {
  if (editingNoteId.value !== link.id || locked.value) return;
  if (editingNote.value.trim() === link.note || await saveNote(link.id, editingNote.value)) await endNoteEdit(restoreFocus);
}
function cancelNote() { if (!locked.value) { error.value = ''; void endNoteEdit(true); } }
function toggleDetails(id: string) {
  if (expandedId.value === id) collapseDetails(); else void loadDetails(id);
}
watch(links, (records) => {
  if (editingNoteId.value && !records.some(link => link.id === editingNoteId.value && pending(link))) void endNoteEdit(false);
});
async function saveInvitationNote() {
  if (generatedRecord.value && await saveNote(generatedRecord.value.id, note.value)) emit('notice', '备注已保存。');
}
function changeFilter(value: AccessLinkFilter) { error.value = ''; filter.value = value; }
watch(generatedRecord, (record, previous) => {
  if (props.mode !== 'invite' || !record) return;
  if (record.id !== previous?.id || note.value === previous?.note) note.value = record.note;
});
watch(operation, async () => {
  const element = stage.value;
  if (!element) return;
  const from = parseFloat(getComputedStyle(element).height);
  animation?.cancel(); element.style.height = `${from}px`;
  const revision = ++motion;
  await nextTick();
  if (revision !== motion || !stage.value) return;
  const content = element.querySelector<HTMLElement>(operation.value ? '.access-confirm' : '.access-main');
  if (!content) { element.style.removeProperty('height'); return; }
  const to = content.offsetHeight;
  element.style.height = `${to}px`;
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const style = getComputedStyle(element);
    const running = element.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: motionDurationMs(style.getPropertyValue('--motion-layout-duration')), easing: style.getPropertyValue('--motion-ease').trim(),
    });
    animation = running;
    running.finished.then(() => { if (animation === running) element.style.removeProperty('height'); }, () => {});
  } else element.style.removeProperty('height');
  void focusConfirmation();
});
onScopeDispose(() => { motion++; animation?.cancel(); });
onMounted(() => dialog.value?.focus());
</script>

<template>
  <div class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="close">
    <section ref="dialog" class="member-access-dialog dialog-panel"
      :class="{ 'dialog-complex': operation === 'recovery', 'dialog-confirm': operation === 'renew' || operation === 'revoke' }"
      role="dialog" aria-modal="true" :aria-label="operation ? confirmationTitle : title" tabindex="-1" @keydown="keepDialogFocus">
      <div ref="stage" class="access-stage">
      <div v-show="!operation" class="access-main">
      <header>
        <div class="access-heading"><h2>{{ title }}</h2><button type="button" class="dialog-close" :disabled="locked" @click="close"><X :size="16" aria-hidden="true" /><span>关闭</span></button></div>
        <p v-if="mode === 'invite'">{{ endedInvitation ? '每条链接只能邀请一人。' : '复制链接发给朋友，每条链接可邀请一人。' }}</p>
        <p v-else-if="mode === 'recovery'">找到需要恢复登录的成员，核对后生成链接。</p>
        <p v-else>查看邀请与恢复链接，修改备注或撤销不再需要的链接。</p>
      </header>
      <div v-if="mode === 'recovery'" class="access-body">
        <MemberPicker v-model:search="memberSearch" v-model:scroll-position="memberScroll" :load="loadRecoveryMembers" :disabled="locked || !!operation" recovery label="搜索可恢复成员" @select="selectMember">
          <template #action-label="{ member }">{{ member.pendingRecoveryId ? '已生成' : '选择' }}</template>
        </MemberPicker>
      </div>
      <div v-else-if="mode === 'invite'" class="access-body invite-body" :class="{ 'invite-ended': endedInvitation }">
        <p v-if="endedInvitation" role="status">邀请链接{{ endedInvitation }}，请点击「生成新链接」。</p>
        <template v-else-if="generatedRecord">
          <label class="settings-field">邀请链接<input ref="linkInput" :value="generatedUrl" readonly aria-label="生成的链接" /></label>
          <div class="invitation-status"><small>{{ accessLinkStatus(generatedRecord, currentTime) }} · 到期：{{ new Date(generatedRecord.expiresAt).toLocaleString() }}</small><button type="button" class="access-manage" :disabled="locked" @click="emit('manage')">链接管理<ArrowRight :size="14" aria-hidden="true" /></button></div>
          <form class="invitation-note" @submit.prevent="saveInvitationNote">
            <label class="settings-field" for="invitation-note"><span>备注 <small>选填，仅服主可见</small></span><input id="invitation-note" v-model="note" maxlength="100" :disabled="locked" placeholder="朋友的名字或用途" /></label>
            <button :disabled="locked || note.trim() === generatedRecord.note">保存备注</button>
          </form>
        </template>
        <InlineFeedback :message="error || recordsError" :pending="busy ? '正在生成链接…' : refreshing && !recordsLoaded ? '正在读取链接…' : ''" />
        <button v-if="error && !generatedRecord && !endedInvitation" type="button" :disabled="locked || refreshing" @click="prepareInvitation">重试</button>
      </div>
      <div v-else class="access-body">
        <SegmentedControl :model-value="filter" :options="filters" :disabled="locked" tabs label="链接分类" id-prefix="access-filter" controls="access-records" @update:model-value="changeFilter" />
        <div id="access-records" ref="records" @scrollend="checkVisibleRecords" class="access-records" role="tabpanel" :aria-labelledby="`access-filter-${filter}`" :aria-busy="!recordsLoaded && refreshing">
          <p v-if="recordsLoaded && !links.length && !recordsError">暂无{{ filter === 'PENDING' ? '待使用的链接' : '记录' }}</p>
          <article v-for="link in links" :key="link.id" class="access-record" :data-link-id="link.id">
            <div class="access-record-heading">
              <input v-if="editingNoteId === link.id" v-model="editingNote" class="access-note-input" aria-label="备注" maxlength="100"
                :readonly="locked" placeholder="朋友的名字或用途" @blur="submitNote(link)" @keydown.enter.prevent="submitNote(link, true)" @keydown.esc.stop.prevent="cancelNote" />
              <strong v-else :title="linkName(link)">{{ linkName(link) }}</strong>
              <button v-if="pending(link)" v-show="editingNoteId !== link.id" type="button" class="access-icon" aria-label="修改备注" title="修改备注"
                :disabled="locked" @click="editNote(link, $event)"><Pencil :size="15" aria-hidden="true" /></button>
              <small>{{ link.consumedAt ? '已使用' : accessLinkStatus(link, currentTime) }}</small>
            </div>
            <InlineFeedback v-if="editingNoteId === link.id" :message="error" :pending="busy ? '正在保存备注…' : ''" />
            <small v-if="pending(link)">到期：{{ formatLinkTime(link.expiresAt) }}</small>
            <div v-if="!link.consumedAt" class="button-actions">
              <button v-if="pending(link)" type="button" :disabled="locked" @click="copy(link.id)"><Copy :size="15" aria-hidden="true" />复制链接</button>
              <button type="button" :disabled="locked" @click="edit(link, 'renew')"><RefreshCw :size="15" aria-hidden="true" />重新生成</button>
              <button v-if="!link.revokedAt" type="button" class="settings-button access-revoke" aria-label="撤销链接" title="撤销链接"
                :disabled="locked" @click="edit(link, 'revoke')"><Trash2 :size="15" aria-hidden="true" /></button>
            </div>
            <ExpandSection :open="expandedId === link.id" :id="`access-details-${link.id}`" unmount-on-close>
              <div class="access-details" :aria-busy="loadingDetails">
                <InlineFeedback :message="detailsError" :pending="loadingDetails ? '正在读取详情…' : ''" />
                <p v-if="details">
                  <span class="access-event">
                    <span v-if="details.creatorNickname" class="access-account" :title="details.creatorNickname"><Avatar v-if="details.creatorAvatar" :src="details.creatorAvatar" :icon-size="16" /><strong>{{ details.creatorNickname }}</strong></span>
                    <template v-else>{{ linkKind(link) }}创建于 </template>
                    <time :datetime="link.createdAt" :title="formatLinkTime(link.createdAt)">{{ formatDetailTime(link.createdAt) }}</time>
                  </span>
                  <template v-if="details.creatorNickname"> 创建了{{ linkKind(link) }}</template>，<template v-if="link.consumedAt">
                    <span class="access-event">
                      <span v-if="details.usedBy" class="access-account" :title="details.usedBy.nickname"><Avatar v-if="details.usedBy.avatar" :src="details.usedBy.avatar"
                        :icon-size="16" /><strong>{{ details.usedBy.nickname }}</strong></span>
                      <template v-else>链接在 </template>
                      <time :datetime="link.consumedAt" :title="formatLinkTime(link.consumedAt)">{{ formatDetailTime(link.consumedAt, link.createdAt) }}</time>
                    </span>
                    {{ !details.usedBy ? '被使用' : link.kind === 'RECOVERY' ? '用这条链接恢复了登录' : '接受了邀请' }}。
                  </template>
                  <template v-else-if="link.revokedAt">
                    <template v-if="expiredBeforeRevocation(link)">链接在 <time :datetime="link.expiresAt" :title="formatLinkTime(link.expiresAt)">{{ formatDetailTime(link.expiresAt, link.createdAt) }}</time> 到期，</template>
                    <span class="access-event">
                      <span v-if="details.revokedBy" class="access-account" :title="details.revokedBy.nickname"><Avatar v-if="details.revokedBy.avatar" :src="details.revokedBy.avatar"
                        :icon-size="16" /><strong>{{ details.revokedBy.nickname }}</strong></span>
                      <template v-else-if="!details.revocationReason || details.revocationReason === 'MANUAL'">链接在 </template>
                      <time :datetime="link.revokedAt" :title="formatLinkTime(link.revokedAt)">{{ formatDetailTime(link.revokedAt, expiredBeforeRevocation(link) ? link.expiresAt : link.createdAt) }}</time>
                    </span>
                    {{ details.revokedBy ? '撤销了链接' : !details.revocationReason || details.revocationReason === 'MANUAL' ? '被撤销' : revocationText[details.revocationReason] }}。
                  </template>
                  <template v-else-if="pending(link)">还没人用，<time :datetime="link.expiresAt" :title="formatLinkTime(link.expiresAt)">{{ formatDetailTime(link.expiresAt, link.createdAt) }}</time> 到期。</template>
                  <template v-else>到 <time :datetime="link.expiresAt" :title="formatLinkTime(link.expiresAt)">{{ formatDetailTime(link.expiresAt, link.createdAt) }}</time> 过期时，还是没人用。
                  </template>
                </p>
                <small v-if="link.lastFailure" class="error">{{ link.lastFailure }}</small>
              </div>
            </ExpandSection>
            <button type="button" class="disclosure-trigger" :aria-label="`${expandedId === link.id ? '收起' : '展开'}详情，${linkName(link)}`"
              :aria-expanded="expandedId === link.id" :aria-controls="expandedId === link.id ? `access-details-${link.id}` : undefined" @click="toggleDetails(link.id)">
              <ChevronRight :size="12" aria-hidden="true" class="disclosure-arrow" :class="{ 'is-open': expandedId === link.id }" />
              {{ expandedId === link.id ? '收起详情' : '展开详情' }}
            </button>
          </article>
          <InlineFeedback class="list-feedback" :message="recordsError" :pending="!recordsLoaded && refreshing ? '正在读取链接…' : ''" />
        </div>
        <InlineFeedback :message="operation || editingNoteId ? '' : error" />
        <label v-if="!operation && error && generatedUrl" class="settings-field">链接<input ref="linkInput" :value="generatedUrl" readonly aria-label="手动复制链接" /></label>
      </div>
      <footer v-if="mode === 'invite' && (generatedRecord || endedInvitation)" class="card-actions">
        <button type="button" :disabled="locked" @click="generate('INVITE')">生成新链接</button>
        <button v-if="generatedUrl" type="button" class="confirm-button card-actions-end" :disabled="locked" @click="copy()">复制链接</button>
      </footer>
      </div>
        <form v-if="operation" class="access-confirm" @submit.prevent="confirmOperation">
          <header><h2>{{ confirmationTitle }}</h2><p v-if="operation === 'recovery'">{{ generatedForConfirmation ? '请手动复制链接，仅将恢复链接发给本人。' : '请核对成员信息。' }}</p></header>
          <div class="access-body">
            <template v-if="generatedForConfirmation">
              <label class="settings-field">链接<input ref="linkInput" :value="generatedUrl" readonly aria-label="生成的链接" /></label>
              <small v-if="generatedRecord">{{ accessLinkStatus(generatedRecord, currentTime) }} · 到期：{{ new Date(generatedRecord.expiresAt).toLocaleString() }}</small>
            </template>
            <template v-else-if="operation === 'recovery'">
              <MemberIdentity v-if="selectedMember" :member="selectedMember" :description="recoveryChanged ? '已有新的恢复链接' : existingRecovery ? '已有待使用的恢复链接' : '尚未生成恢复链接'" />
              <p>{{ existingRecovery ? '之前的恢复链接将失效，请只将新链接发给本人。' : '恢复链接 12 小时有效，请仅发给这位成员。' }}对方使用后，旧设备将退出登录。</p>
              <label class="settings-field" for="recovery-note"><span>备注 <small>选填，仅服主可见</small></span><input id="recovery-note" v-model="note" maxlength="100" :disabled="locked || recoveryChanged" /></label>
            </template>
            <template v-else>
              <strong v-if="selectedLink?.note">{{ selectedLink.note }}</strong>
              <p>{{ operation === 'revoke' ? '撤销后，这条链接将立即失效。' : '重新生成后，旧链接将立即失效，请手动复制新链接。' }}</p>
            </template>
            <InlineFeedback :message="error" :pending="busy ? '正在处理…' : ''" />
          </div>
          <div class="card-actions"><button type="button" :disabled="locked" @click="cancelOperation">返回</button><button class="confirm-button card-actions-end" :class="{ 'is-danger': operation === 'revoke' }" :disabled="locked || recoveryChanged">{{ confirmationAction }}</button></div>
        </form>
      </div>
    </section>
  </div>
</template>

<style scoped>
.member-access-dialog:not(.dialog-confirm, .dialog-complex) { --dialog-width: 540px; line-height: 20px; }
.access-stage { overflow: hidden; }
.access-main, .access-confirm { display: flow-root; }
.access-confirm { animation: access-step-in var(--motion-layout-duration) var(--motion-ease); }
@keyframes access-step-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }
@media (prefers-reduced-motion: reduce) { .access-confirm { animation: none; } }
h2 { margin: 0; font-size: 22px; line-height: 32px; }
header p { margin: 4px 0 0; }
p, small { color: var(--muted); }
small { font-size: 12px; }
.access-heading, .access-record-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.invitation-status { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 12px; }
.access-manage { display: inline-flex; flex-shrink: 0; align-items: center; gap: 4px; padding: 4px 0; border: 0; background: transparent; color: var(--link); font-size: 12px; line-height: 20px; cursor: pointer; }
.access-manage:is(:hover, :focus-visible):not(:disabled) { color: var(--link-hover); text-decoration: underline; text-underline-offset: 3px; }
.access-body { display: grid; gap: 12px; margin: 20px 0; }
.access-confirm .access-body { margin: 12px 0 0; }
.access-confirm p { margin: 8px 0 0; color: inherit; }
.access-confirm .access-body p { font-size: inherit; }
.access-body p { margin: 0; font-size: 13px; overflow-wrap: anywhere; }
.access-body input { width: 100%; min-width: 0; height: 40px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--background); color: var(--text); font: inherit; }
.access-body input:focus { border-color: var(--subtle); }
.invite-body { min-height: 172px; align-content: start; }
.invite-body.invite-ended { align-content: center; text-align: center; }
.invitation-note { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: 8px; }
.invitation-note button { min-height: 40px; }
.access-records { height: min(360px, 45dvh); overflow-y: auto; }
.access-record { display: grid; gap: 8px; padding: 16px 0; border-bottom: 1px solid var(--border-soft); }
.access-record:first-child { padding-top: 0; }
.access-record-heading { gap: 8px; }
.access-record-heading strong, .access-note-input { flex: 1; min-width: 0; }
.access-record-heading strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.access-record-heading small { flex-shrink: 0; }
.access-icon { display: inline-flex; flex-shrink: 0; align-items: center; min-height: 32px; padding: 4px; border: 0; border-radius: 4px; background: transparent; color: var(--muted); cursor: pointer; }
.access-icon:hover:not(:disabled) { color: var(--text); background: var(--panel-raised); }
.access-record .disclosure-trigger { font-size: 12px; }
.access-details { overflow-wrap: anywhere; }
.access-details time { white-space: nowrap; }
.access-event { display: inline-flex; max-width: 100%; align-items: baseline; gap: 4px; }
.access-account { display: inline-flex; min-width: 0; align-items: center; gap: 4px; color: var(--text); }
.access-account strong { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.access-account img, .access-account svg { width: 16px; height: 16px; flex-shrink: 0; border-radius: 50%; object-fit: cover; }
.access-record .button-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.access-record .button-actions button { display: inline-flex; align-items: center; gap: 5px; }
.access-revoke { color: var(--danger); }
@media (max-width: 420px) { .access-confirm h2 { font-size: 20px; line-height: 28px; } .invitation-note { grid-template-columns: minmax(0, 1fr); } }
</style>
