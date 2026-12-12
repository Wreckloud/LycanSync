import { onScopeDispose, ref, shallowRef } from 'vue';
import { forgetRecordingThumbnail } from './recordingThumbnails';

export function useRecordingLibrary(initialKind: 'all' | NonNullable<RecordingLibraryEntry['kind']> = 'all') {
  const desktop = window.lycanDesktop;
  const entries = shallowRef<RecordingLibraryEntry[]>([]);
  const hasMore = ref(false);
  const loading = ref(false);
  const pendingId = ref('');
  const notice = ref('');
  const kind = ref(initialKind);
  let disposed = false;
  let revision = 0;
  let loadedKind = kind.value;

  async function load(append = false, minimumCount = 0) {
    if (!desktop || append && loading.value) return;
    const version = ++revision;
    const requestedKind = kind.value;
    const targetCount = requestedKind === loadedKind ? Math.max(entries.value.length, minimumCount) : 0;
    if (requestedKind !== loadedKind) {
      entries.value = [];
      hasMore.value = false;
    }
    loading.value = true;
    notice.value = '';
    try {
      const refreshed: RecordingLibraryEntry[] = [];
      let more = false;
      do {
        const offset = append ? entries.value.length : refreshed.length;
        const read = () => desktop.getRecordingLibrary(offset, requestedKind);
        const result = await read().catch(async cause => {
          // 桌面端把索引暂时占用和持续不可读都报告为同一错误，只补读本批一次。
          if (!(cause instanceof Error) || !cause.message.includes('recordingLibraryUnavailable')) throw cause;
          await new Promise(resolve => setTimeout(resolve, 500));
          if (disposed || version !== revision) throw cause;
          return read();
        });
        if (disposed || version !== revision) return;
        if (result.cleanupFailed) notice.value = '失效记录未能清理，请检查安装目录的写入权限。';
        refreshed.push(...result.items);
        more = result.hasMore && result.items.length > 0;
        if (!result.items.length) break;
      } while (!append && more && refreshed.length < targetCount);
      // 后台刷新完整读取已展开的范围，再一次替换，避免中间页闪空或回到第一页。
      for (const entry of refreshed) if (entry.availability !== 'available') forgetRecordingThumbnail(entry.id);
      const known = new Set(append ? entries.value.map(entry => entry.id) : []);
      const added = refreshed.filter(entry => !known.has(entry.id));
      entries.value = append ? [...entries.value, ...added] : added;
      loadedKind = requestedKind;
      hasMore.value = more && added.length > 0;
      return true;
    } catch {
      if (disposed || version !== revision) return;
      hasMore.value = false;
      notice.value = '录像列表加载失败，请检查安装目录的读写权限后重新打开录像管理器。';
      return false;
    } finally { if (!disposed && version === revision) loading.value = false; }
  }
  async function updateDuration(entry: RecordingLibraryEntry, durationMs: number) {
    const current = entries.value.find(item => item.id === entry.id);
    if (!desktop || disposed || !current || current.durationMs !== null || current.state === 'recording'
        || current.availability !== 'available' || !Number.isSafeInteger(durationMs) || durationMs <= 0) return;
    const version = revision;
    entries.value = entries.value.map(item => item.id === entry.id ? { ...item, durationMs } : item);
    try { await desktop.updateRecordingDuration(entry.id, durationMs); }
    catch { if (!disposed && version === revision) notice.value = '视频时长已读取，但未能保存到录像索引。'; }
  }
  async function file(entry: RecordingLibraryEntry, action: Parameters<NonNullable<typeof desktop>['recordingFile']>[1]) {
    if (!desktop || pendingId.value || entry.state === 'recording') return;
    pendingId.value = entry.id; notice.value = '';
    try {
      let indexFailed = false;
      const changed = await desktop.recordingFile(entry.id, action).catch(cause => {
        if (action !== 'delete' || !(cause instanceof Error) || !cause.message.includes('recordingDeletedIndexUnavailable')) throw cause;
        indexFailed = true;
        return true;
      });
      if (!disposed && ['delete', 'removeRecord', 'relink', 'clearUnavailable'].includes(action) && changed) {
        forgetRecordingThumbnail(entry.id);
        if (action === 'delete' || action === 'removeRecord') {
          entries.value = entries.value.filter(item => item.id !== entry.id);
        }
        const refreshed = await load();
        if (disposed || refreshed === undefined) return;
        if (indexFailed) notice.value = '原片已删除，但录像列表未能保存。请检查安装目录的写入权限。';
        else if (!refreshed && action === 'delete') notice.value = '原片已删除，但列表刷新失败。请重新打开录像管理器。';
      }
    } catch {
      if (!disposed) notice.value = action === 'play' ? '无法打开录像，请确认原片仍存在，并安装支持 MKV 的播放器。'
        : action === 'delete' ? '录像未能删除，请关闭正在使用该文件的程序后重试。'
          : action === 'relink' ? '无法重新关联，请确认原位置的录像文件仍然可用。'
            : action === 'clearUnavailable' || action === 'removeRecord' ? '记录未能移除，请稍后重试。' : '无法定位录像，请确认原片仍在原位置。';
    } finally { if (!disposed) pendingId.value = ''; }
  }
  onScopeDispose(() => { disposed = true; revision++; });
  return { kind, entries, hasMore, loading, pendingId, notice, load, file, updateDuration };
}
