<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue';
import { useRecordingLibrary } from '../../recording/useRecordingLibrary';
import type { useRecordingClipExport } from '../../recording/useRecordingClipExport';
import { RECORDING_SHARE } from '../../recording/useRecordingShare';
import ExpandSection from '../ExpandSection.vue';
import { ChevronUp, ChevronDown, FolderOpen, Forward, Trash2, X } from '@lucide/vue';
import SegmentedControl from '../SegmentedControl.vue';
import DialogTransition from '../DialogTransition.vue';
import RecordingPreview from './RecordingPreview.vue';
import RecordingThumbnail from './RecordingThumbnail.vue';
import { useListEnd } from '../useListEnd';
import InlineFeedback from '../InlineFeedback.vue';
import { useBackdropDismiss } from '../useBackdropDismiss';
import { keepDialogFocus } from '../dialogFocus';

const props = defineProps<{ status: DesktopRecordingStatus; clipExport: ReturnType<typeof useRecordingClipExport> }>();
const emit = defineEmits<{ close: [] }>();
const share = inject(RECORDING_SHARE);
const expandedUnavailable = ref(false);
const filters = [{ id: 'all', label: '全部' }, { id: 'recording', label: '录制' }, { id: 'replay', label: '回放' }, { id: 'clip', label: '剪辑' }] as const;
const kindLabel = (entry: RecordingLibraryEntry) => ({ recording: '录制', replay: '回放', clip: '剪辑' }[entry.kind ?? 'recording']);
const title = (entry: RecordingLibraryEntry) => `${entry.applicationName || '未命名'} · ${kindLabel(entry)}`;
const preview = ref<{ entry: RecordingLibraryEntry; autoplay: boolean } | null>(null);
const recordingSource = (id: string) => `lycan://app/recordings/${encodeURIComponent(id)}`;
const canPreview = (entry: RecordingLibraryEntry) => entry.state !== 'recording' && entry.availability === 'available' && (entry.bytes ?? 0) > 0;
const dialog = ref<HTMLElement | null>(null);
const content = ref<HTMLElement | null>(null);
const backdropEvents = useBackdropDismiss(() => emit('close'));
const deletion = ref<{ entry: RecordingLibraryEntry; opener: HTMLElement; action: 'delete' | 'removeRecord' } | null>(null);
const cancelDelete = ref<HTMLButtonElement | null>(null);
const deleteBackdropEvents = useBackdropDismiss(() => void dismissDeletion());
const { task: exporting, lastSavedId } = props.clipExport;
const exportStatus = computed(() => {
  const current = exporting.value;
  if (!current) return '';
  return current.registering ? '正在登记成品…' : `导出中 ${current.percent}%`;
});
const resumePosition = exporting.value?.position;
const library = useRecordingLibrary(resumePosition?.kind);
const { entries, hasMore, loading, pendingId, notice } = library;
useListEnd(content, () => hasMore.value && !loading.value && !pendingId.value && !preview.value && !deletion.value,
  () => library.load(true));
// 目录暂不可读时保留原始条数作为下一次查询偏移，界面只展示可处理的记录。
const unavailable = computed(() => entries.value.filter(entry => entry.state !== 'recording'
  && (entry.availability === 'changed' || entry.availability === 'unavailable')));
const groups = computed(() => {
  const result: { date: string; items: RecordingLibraryEntry[] }[] = [];
  for (const entry of entries.value.filter(item => item.state === 'recording' || item.availability === 'available')) {
    const date = new Date(entry.createdAt).toLocaleDateString();
    const group = result.find(item => item.date === date);
    if (group) group.items.push(entry); else result.push({ date, items: [entry] });
  }
  return result;
});
let displayedKind = library.kind.value;
watch(entries, async () => {
  const viewport = content.value;
  if (!viewport) return;
  const switched = displayedKind !== library.kind.value;
  displayedKind = library.kind.value;
  const top = viewport.getBoundingClientRect().top;
  const rows = [...viewport.querySelectorAll<HTMLElement>('[data-recording-id]')];
  const anchor = rows.find(row => row.getBoundingClientRect().bottom > top);
  const id = anchor?.dataset.recordingId;
  const offset = anchor ? anchor.getBoundingClientRect().top - top : 0;
  const previousTop = viewport.scrollTop;
  await nextTick();
  if (content.value !== viewport) return;
  if (switched) { viewport.scrollTop = 0; return; }
  const current = [...viewport.querySelectorAll<HTMLElement>('[data-recording-id]')].find(row => row.dataset.recordingId === id);
  if (current) viewport.scrollTop += current.getBoundingClientRect().top - viewport.getBoundingClientRect().top - offset;
  else viewport.scrollTop = previousTop;
});
watch(library.kind, () => { void library.load(); });
watch(lastSavedId, () => { void library.load(); });
function exportSelection(startMs: number, endMs: number) {
  if (!preview.value || !content.value) return;
  const position = { kind: library.kind.value, loadedCount: entries.value.length, scrollTop: content.value.scrollTop };
  if (props.clipExport.start(preview.value.entry.id, startMs, endMs, position)) void returnToList();
}
async function returnToList() {
  const id = preview.value?.entry.id;
  preview.value = null;
  await nextTick();
  const opener = id && dialog.value?.querySelector<HTMLButtonElement>(`[data-recording-id="${CSS.escape(id)}"] .library-preview:enabled`);
  (opener || dialog.value)?.focus({ preventScroll: true });
}
function openExternalPreview() {
  const entry = preview.value?.entry;
  if (!entry) return;
  preview.value = null;
  void library.file(entry, 'play');
}
async function requestDeletion(entry: RecordingLibraryEntry, event: MouseEvent, action: 'delete' | 'removeRecord' = 'delete') {
  const opener = event.currentTarget as HTMLElement;
  deletion.value = { entry, opener, action };
  await nextTick();
  if (deletion.value?.opener === opener) cancelDelete.value?.focus();
}
async function dismissDeletion() {
  const target = deletion.value;
  if (!target) return;
  deletion.value = null;
  await nextTick();
  if (deletion.value) return;
  if (target.opener.isConnected && !target.opener.matches(':disabled')) target.opener.focus({ preventScroll: true });
  else dialog.value?.focus({ preventScroll: true });
}
function confirmDeletion() {
  const target = deletion.value;
  if (!target || pendingId.value || exporting.value?.sourceId === target.entry.id) return;
  void library.file(target.entry, target.action);
  void dismissDeletion();
}
function duration(milliseconds: number | null) {
  if (milliseconds === null) return '时长未知';
  const seconds = Math.floor(milliseconds / 1000);
  return (seconds >= 3600 ? `${Math.floor(seconds / 3600)}:` : '')
    + `${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}
function state(entry: RecordingLibraryEntry) {
  if (entry.state === 'recording') return '录制处理中';
  if (entry.availability === 'changed') return '原片已被替换';
  if (entry.availability === 'unavailable') return '暂时无法读取';
  return entry.state === 'saved' ? '已保存' : '保存未确认，请检查原片';
}
function fileSize(entry: RecordingLibraryEntry) {
  const bytes = entry.state === 'recording' && props.status.recordingId === entry.id
    ? Math.max(props.status.bytes, entry.bytes ?? 0) : entry.bytes;
  return bytes === null ? '' : ` · ${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}
watch([() => props.status.recordingId, () => props.status.phase], () => { void library.load(); });
watch(entries, () => {
  // 已删除的录像退场后，将丢失的键盘焦点留在管理器内。
  if (document.activeElement === document.body && !dialog.value?.inert) dialog.value?.focus();
}, { flush: 'post' });
function refreshOnReturn() {
  if (!loading.value && !pendingId.value) void library.load();
}
onMounted(async () => {
  dialog.value?.focus();
  window.addEventListener('focus', refreshOnReturn);
  await library.load(false, resumePosition?.loadedCount);
  await nextTick();
  if (resumePosition && content.value && library.kind.value === resumePosition.kind) content.value.scrollTop = resumePosition.scrollTop;
});
onScopeDispose(() => window.removeEventListener('focus', refreshOnReturn));
</script>

<template>
  <div class="dialog-backdrop" v-on="backdropEvents" @keydown.esc.stop="emit('close')">
    <section ref="dialog" class="recording-library-dialog" role="dialog" aria-modal="true" aria-labelledby="recording-library-title" :inert="!!deletion" tabindex="-1" @keydown="keepDialogFocus">
      <header class="library-heading">
        <h2 id="recording-library-title">本地录像管理器</h2>
        <button type="button" class="dialog-close" @click="emit('close')"><X :size="16" aria-hidden="true" /><span>关闭</span></button>
      </header>
      <p class="library-intro">查看录制和回放，截取精彩片段，分享给群里的朋友。</p>
      <SegmentedControl v-model="library.kind.value" :options="filters" label="录像类型" />
      <InlineFeedback :message="notice" :pending="loading && !entries.length ? '正在读取录像列表…' : ''" />
      <div ref="content" class="recording-library-content">
        <p v-if="!groups.length && !unavailable.length && !loading && !notice" class="library-empty">暂无录像</p>
        <section v-for="group in groups" :key="group.date" class="library-day">
          <h3>{{ group.date }}</h3>
          <article v-for="entry in group.items" :key="entry.id" :data-recording-id="entry.id" class="library-row">
            <button type="button" class="library-preview" :aria-label="`播放 ${title(entry)}${exporting?.sourceId === entry.id ? '，' + exportStatus : ''}`" :disabled="!canPreview(entry)" @click="preview = { entry, autoplay: true }">
              <RecordingThumbnail :play-badge="exporting?.sourceId !== entry.id" :source="recordingSource(entry.id)" :disabled="!canPreview(entry)" @duration="library.updateDuration(entry, $event)">
                <template #overlay>
                  <span v-if="exporting?.sourceId === entry.id" class="export-progress">
                    {{ exportStatus }}
                    <span class="export-fill" :style="{ width: exporting.percent + '%' }"></span>
                  </span>
                </template>
              </RecordingThumbnail>
              <span class="library-description">
                <strong>{{ title(entry) }}</strong>
                <small>{{ duration(entry.durationMs) }}{{ fileSize(entry) }}</small>
                <small v-if="entry.state !== 'saved'">{{ state(entry) }}</small>
              </span>
            </button>
            <div class="library-actions">
              <button v-if="exporting?.sourceId === entry.id && !exporting.registering" :disabled="exporting.cancelling" @click="clipExport.cancel()">取消导出</button>
              <button type="button" aria-label="分享" title="分享" :disabled="!canPreview(entry)" @click="share?.select(entry)"><Forward :size="16" /><span>分享</span></button>
              <button type="button" class="settings-button library-icon" aria-label="在文件夹中显示" title="在文件夹中显示" :disabled="!!pendingId || !canPreview(entry)" @click="library.file(entry, 'reveal')"><FolderOpen :size="16" /></button>
              <button type="button" class="settings-button library-icon library-delete" aria-label="删除录像" title="删除录像" :disabled="!!pendingId || entry.state === 'recording' || exporting?.sourceId === entry.id" @click="requestDeletion(entry, $event)"><Trash2 :size="16" /></button>
            </div>
          </article>
        </section>
        <section v-if="unavailable.length" class="library-unavailable">
          <ExpandSection :open="expandedUnavailable">
            <article v-for="entry in unavailable" :key="entry.id" :data-recording-id="entry.id" class="library-row">
              <div class="library-description"><strong>{{ title(entry) }}</strong><small>{{ new Date(entry.createdAt).toLocaleDateString() }} · {{ state(entry) }}</small></div>
              <button v-if="entry.availability === 'changed'" :disabled="!!pendingId" @click="library.file(entry, 'relink')">重新关联</button>
              <template v-if="exporting?.sourceId === entry.id">
                <small v-if="exporting.registering">{{ exportStatus }}</small>
                <button v-else :disabled="exporting.cancelling" @click="clipExport.cancel()">取消导出</button>
              </template>
              <button :disabled="!!pendingId || exporting?.sourceId === entry.id" @click="requestDeletion(entry, $event, 'removeRecord')">移除记录</button>
            </article>
            <button v-if="unavailable.some(entry => entry.availability === 'changed')" :disabled="!!pendingId || unavailable.some(entry => entry.id === exporting?.sourceId)" @click="library.file(unavailable[0]!, 'clearUnavailable')">清理失效记录</button>
          </ExpandSection>
          <button class="library-disclosure" :aria-expanded="expandedUnavailable" @click="expandedUnavailable = !expandedUnavailable"><component :is="expandedUnavailable ? ChevronUp : ChevronDown" :size="12" />{{ expandedUnavailable ? '收起' : '查看' }}无法读取的记录（{{ unavailable.length }}）</button>
        </section>

      </div>
    </section>
    <DialogTransition>
      <div v-if="deletion" class="dialog-backdrop" v-on="deleteBackdropEvents" @keydown.esc.stop="dismissDeletion">
        <section class="dialog-panel dialog-confirm" role="dialog" aria-modal="true" aria-labelledby="recording-delete-title"
          aria-describedby="recording-delete-description" tabindex="-1" @keydown="keepDialogFocus">
          <header><h2 id="recording-delete-title">{{ deletion.action === 'delete' ? '删除这段录像？' : '移除这条记录？' }}</h2></header>
          <p id="recording-delete-description">「{{ title(deletion.entry) }}」{{ deletion.action === 'delete'
            ? '将从本机永久删除。群聊中已发送的录像仍可查看。' : '将从录像列表移除，电脑上现有的文件会保留。' }}</p>
          <footer class="card-actions">
            <button ref="cancelDelete" type="button" @click="dismissDeletion">取消</button>
            <button type="button" class="confirm-button is-danger card-actions-end" :disabled="!!pendingId || exporting?.sourceId === deletion.entry.id" @click="confirmDeletion">{{ deletion.action === 'delete' ? '删除录像' : '移除记录' }}</button>
          </footer>
        </section>
      </div>
    </DialogTransition>
    <DialogTransition>
      <div v-if="preview" class="dialog-backdrop">
        <RecordingPreview :key="preview.entry.id" :entry="preview.entry" :source="recordingSource(preview.entry.id)" :autoplay="preview.autoplay" :export-busy="!!exporting" @back="returnToList" @external="openExternalPreview" @export-clip="exportSelection" />
      </div>
    </DialogTransition>
  </div>
</template>

<style scoped>
.recording-library-dialog { display: flex; flex-direction: column; gap: 16px; width: min(760px, calc(100vw - 32px)); height: min(700px, calc(100vh - 48px)); box-sizing: border-box; padding: 24px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); }
h2 { margin: 0; font-size: 22px; line-height: 32px; }
.library-intro { margin: 0; color: var(--muted); font-size: 13px; }
.recording-library-content { flex: 1; min-height: 0; overflow-y: auto; padding-right: 8px; }
.library-empty { margin: 0; color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
.library-heading { display: flex; flex-shrink: 0; align-items: center; justify-content: space-between; gap: 12px; }
.library-day h3 { margin: 16px 0 4px; color: var(--muted); font-size: 12px; font-weight: 400; }
.library-row { display: flex; align-items: center; gap: 12px; padding: 10px 0; }
.library-preview { display: flex; align-items: center; gap: 12px; flex: 1; min-width: 0; padding: 0; border: 0; border-radius: 6px; text-align: left; background: transparent; cursor: pointer; }
.library-preview:is(:hover, :focus-visible):enabled strong { text-decoration: underline; }
.library-preview:disabled { cursor: default; }
.export-progress { position: absolute; inset: 0; display: grid; place-items: center; background: #101318bb; color: white; font-size: 12px; font-variant-numeric: tabular-nums; }
.export-fill { position: absolute; bottom: 0; left: 0; height: 4px; background: var(--accent); }
.library-description { flex: 1; min-width: 0; display: grid; gap: 6px; }
.library-description strong { font-size: 14px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.library-description small { color: var(--muted); font-size: 12px; }
.library-actions { display: flex; flex-shrink: 0; gap: 6px; }
.library-actions button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-width: 32px; height: 32px; }
.library-actions .library-icon { width: 32px; padding: 0; }
.library-actions .library-delete { color: var(--danger); }
@media (max-width: 640px) {
  .library-actions span { display: none; }
  .library-actions button { padding: 0; }
  .library-preview { gap: 8px; }
  .library-preview .recording-thumbnail { width: 72px; height: 42px; flex-basis: 72px; }
}
.library-unavailable { border-top: 1px solid var(--border); margin-top: 16px; padding-top: 8px; }
.library-disclosure { display: flex; align-items: center; gap: 4px; border: 0; padding-left: 0; color: var(--muted); background: transparent; }
</style>
