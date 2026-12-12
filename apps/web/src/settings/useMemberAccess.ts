import { computed, onScopeDispose, ref, watch, type Ref } from 'vue';
import { readWithRetry } from '../auth/readWithRetry';
import { ApiRequestError, authRequest } from '../auth/authApi';
import { accessLinkStatus, type AccessLinkDetails, type AccessLinkRecord } from '../auth/accountAccess';

export type MemberAccessMode = 'invite' | 'recovery' | 'links';
export type AccessLinkFilter = 'PENDING' | 'USED' | 'REVOKED' | 'ALL';
const invitationEnd = { COMPLETED: '已使用', REVOKED: '已撤销', EXPIRED: '已过期' };
type InvitationStatus = 'PENDING' | keyof typeof invitationEnd;
interface GeneratedLink { record: AccessLinkRecord; url: string | null }

export function useMemberAccess(active: Readonly<Ref<boolean>>, mode: MemberAccessMode, notice: (message: string) => void) {
  const links = ref<AccessLinkRecord[]>([]);
  const hasMore = ref(false);
  let visibleStart = 0;
  let lastReadStart = 0;
  const filter = ref<AccessLinkFilter>('PENDING');
  const note = ref('');
  const target = ref('');
  const endedInvitation = ref('');
  const generatedUrl = ref('');
  const generatedRecord = ref<AccessLinkRecord | null>(null);
  const error = ref('');
  const recoveryChanged = ref(false);
  const recordsError = ref('');
  const recordsLoaded = ref(false);
  const busy = ref(false);
  const refreshing = ref(false);
  const copying = ref(false);
  const currentTime = ref(Date.now());
  const expandedId = ref('');
  const details = ref<AccessLinkDetails | null>(null);
  const detailsError = ref('');
  const loadingDetails = ref(false);
  const locked = computed(() => busy.value || copying.value);
  let controller = new AbortController();
  let listRequest: AbortController | undefined;
  let detailsRequest: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function current(request: AbortController) { return request === controller && !request.signal.aborted && active.value; }
  function visible() { return current(controller) && document.visibilityState === 'visible'; }
  function requestSignal(request: AbortController) { return AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]); }
  function message(exception: unknown) { return exception instanceof Error ? exception.message : '操作失败，请重试。'; }
  function collapseDetails() {
    detailsRequest?.abort(); detailsRequest = undefined;
    expandedId.value = ''; details.value = null; detailsError.value = ''; loadingDetails.value = false;
  }
  async function loadDetails(id: string) {
    if (!current(controller) || !links.value.some(link => link.id === id)) return;
    collapseDetails(); expandedId.value = id; loadingDetails.value = true;
    const request = new AbortController(); detailsRequest = request;
    try {
      const result = await readWithRetry(
        () => authRequest<AccessLinkDetails>(`access/links/${id}/details`, 'GET', undefined, requestSignal(request)),
        () => detailsRequest === request && current(controller));
      if (detailsRequest === request) details.value = result;
    } catch (exception) {
      if (detailsRequest === request) detailsError.value = message(exception) + ' 请收起详情后重新展开。';
    } finally {
      if (detailsRequest === request) loadingDetails.value = false;
    }
  }
  function scheduleRefresh() {
    clearTimeout(timer);
    if (mode === 'recovery' || !visible() || (mode === 'invite' && !generatedRecord.value)) return;
    const pending = mode === 'invite' || links.value.some(link => accessLinkStatus(link, Date.now()) === '待使用');
    timer = setTimeout(() => { void refresh(); }, pending && !recordsError.value ? 5_000 : 30_000);
  }
  function viewRecords(start: number) {
    if (start === visibleStart) return;
    visibleStart = start;
    if (!locked.value && start !== lastReadStart) void refresh();
  }
  async function refresh(append = false) {
    if (mode === 'recovery' || !visible() || mode === 'invite' && (!generatedRecord.value || busy.value)) return;
    clearTimeout(timer); listRequest?.abort();
    const request = new AbortController(); listRequest = request;
    refreshing.value = true; currentTime.value = Date.now();
    try {
      const activeRead = () => !request.signal.aborted && current(controller);
      if (mode === 'invite') {
        const id = generatedRecord.value!.id;
        const { status } = await readWithRetry(() => authRequest<{ status: InvitationStatus }>(
          `access/links/invite/${id}/status`, 'GET', undefined, requestSignal(request)), activeRead);
        if (!activeRead() || generatedRecord.value?.id !== id) return false;
        if (status !== 'PENDING') {
          endedInvitation.value = invitationEnd[status];
          generatedRecord.value = null;
          generatedUrl.value = error.value = '';
        }
      } else {
        const start = append ? links.value.length : visibleStart;
        const query = new URLSearchParams({ offset: String(start), status: filter.value });
        const records = await readWithRetry(
          () => authRequest<AccessLinkRecord[]>(`access/links?${query}`, 'GET', undefined, requestSignal(request)), activeRead);
        if (!activeRead()) return false;
        const previous = links.value;
        const ids = new Set(records.map(record => record.id));
        // 其他区段保留原位。待使用链接被消费后，相邻批次可能移入同一条记录。
        const before = previous.slice(0, start).filter(link => !ids.has(link.id));
        const after = records.length === 100 ? previous.slice(start + 100).filter(link => !ids.has(link.id)) : [];
        links.value = [...before, ...records, ...after];
        // 已探明整批恰好到底时，原样核对不能重新开启空批探测。
        if (!after.length) {
          const changedEnd = previous.at(-1)?.id !== records.at(-1)?.id;
          hasMore.value = records.length === 100 && (append ? links.value.length > previous.length : hasMore.value || changedEnd);
        }
        lastReadStart = start;
      }
      recordsError.value = ''; recordsLoaded.value = true; currentTime.value = Date.now();
      return true;
    } catch (exception) {
      if (request.signal.aborted || !current(controller)) return;
      if (mode === 'invite' && exception instanceof ApiRequestError && [403, 404].includes(exception.status)) {
        generatedRecord.value = null;
        generatedUrl.value = '';
        recordsError.value = exception.message + ' 请关闭窗口后重新打开。';
      } else recordsError.value = mode === 'invite' ? '暂时无法确认邀请状态，请检查网络。' : message(exception) + ' 请关闭窗口后重新打开。';
    } finally {
      if (!request.signal.aborted && current(controller)) { refreshing.value = false; scheduleRefresh(); }
    }
  }
  async function copyLink(id = generatedRecord.value?.id) {
    if (!id || !current(controller) || locked.value) return false;
    const request = controller;
    if (mode === 'invite') { clearTimeout(timer); listRequest?.abort(); refreshing.value = false; }
    copying.value = true;
    try { return await readAndCopyLink(id, request); }
    finally {
      if (current(request)) {
        copying.value = false;
        if (mode === 'invite') scheduleRefresh();
      }
    }
  }
  async function readLink(id: string, request: AbortController) {
    if (mode !== 'invite') generatedUrl.value = '';
    const result = await authRequest<GeneratedLink>(`access/links/${id}/url`, 'GET', undefined, requestSignal(request));
    if (!current(request)) return null;
    generatedRecord.value = result.record; generatedUrl.value = result.url ?? '';
    recordsError.value = '';
    if (!result.url) throw new Error('这个旧链接无法再次复制，请在链接管理中重新生成。');
    return result;
  }
  async function readAndCopyLink(id: string, request: AbortController) {
    error.value = '';
    let received = false;
    try {
      // 每次读取都核对当前使用状态，不能把缓存中已撤销的链接重新发给朋友。
      const result = await readLink(id, request);
      if (!result?.url) return false;
      received = true;
      if (window.lycanDesktop) await window.lycanDesktop.copyText(result.url);
      else await navigator.clipboard.writeText(result.url);
      if (!current(request)) return false;
      notice(result.record.kind === 'RECOVERY' ? '恢复链接已复制。' : '邀请链接已复制。');
      return true;
    } catch (exception) {
      if (current(request)) error.value = received
        ? '复制失败，请选择链接手动复制。' : message(exception);
      if (current(request) && mode === 'invite' && !received && exception instanceof ApiRequestError
          && [403, 404, 409].includes(exception.status)) {
        generatedUrl.value = '';
        await refresh();
      }
      return false;
    }
  }
  async function generate(kind: 'INVITE' | 'RECOVERY', id?: string, replacesRecoveryId?: string | null) {
    if (!current(controller) || locked.value || kind === 'RECOVERY' && !id && !target.value) return false;
    clearTimeout(timer); listRequest?.abort(); refreshing.value = false;
    const request = controller; busy.value = true; error.value = '';
    recoveryChanged.value = false;
    let created = false;
    try {
      const result = id
        ? await authRequest<GeneratedLink>(`access/links/${id}/renew`, 'POST', undefined, requestSignal(request))
        : await authRequest<GeneratedLink>('access/links', 'POST', kind === 'RECOVERY'
          ? { kind, targetId: target.value, note: note.value, replacesRecoveryId }
          : { kind, targetId: null, note: '' }, requestSignal(request));
      if (!current(request)) return false;
      created = true; generatedRecord.value = result.record; generatedUrl.value = result.url ?? '';
      if (mode === 'links') {
        visibleStart = 0;
        filter.value = 'PENDING';
      }
      if (!result.url) error.value = '这个旧链接无法再次复制，请在链接管理中重新生成。';
      if (mode === 'links') await refresh();
      if (mode === 'invite') { endedInvitation.value = recordsError.value = ''; currentTime.value = Date.now(); }
    } catch (exception) {
      if (!current(request)) return false;
      recoveryChanged.value = exception instanceof ApiRequestError && exception.code === 'RECOVERY_LINK_CHANGED';
      error.value = message(exception);
      if (recoveryChanged.value && mode === 'links') await refresh();
    } finally { if (current(request)) { busy.value = false; scheduleRefresh(); } }
    return current(request) && created;
  }
  async function revoke(id: string) {
    if (!current(controller) || locked.value) return false;
    clearTimeout(timer); listRequest?.abort(); refreshing.value = false;
    const request = controller; busy.value = true; error.value = '';
    let done = false;
    try {
      await authRequest(`access/links/${id}`, 'DELETE', undefined, requestSignal(request));
      if (!current(request)) return false;
      if (generatedRecord.value?.id === id) { generatedRecord.value = null; generatedUrl.value = ''; }
      done = true;
      await refresh();
    } catch (exception) { if (current(request)) error.value = message(exception); }
    finally { if (current(request)) { busy.value = false; scheduleRefresh(); } }
    return done;
  }
  async function saveNote(id: string, value: string) {
    if (!current(controller) || locked.value) return false;
    clearTimeout(timer); listRequest?.abort(); refreshing.value = false;
    const request = controller; busy.value = true; error.value = '';
    try {
      await authRequest(`access/links/${id}/note`, 'PUT', { note: value }, requestSignal(request));
      if (!current(request)) return false;
      links.value = links.value.map(link => link.id === id ? { ...link, note: value.trim() } : link);
      if (generatedRecord.value?.id === id) generatedRecord.value = { ...generatedRecord.value, note: value.trim() };
      return true;
    } catch (exception) { if (current(request)) error.value = message(exception); return false; }
    finally { if (current(request)) { busy.value = false; scheduleRefresh(); } }
  }
  async function prepareInvitation() {
    if (locked.value || refreshing.value) return;
    error.value = '';
    const request = controller;
    busy.value = true;
    try {
      // 服务端在同一事务中复用或创建全服邀请，避免并发开窗重复生成。
      const result = await authRequest<GeneratedLink>('access/links/invite', 'POST', undefined, requestSignal(request));
      if (!current(request)) return;
      generatedRecord.value = result.record;
      generatedUrl.value = result.url ?? '';
      currentTime.value = Date.now();
      if (!result.url) error.value = '这个旧链接无法再次复制，请点击「生成新链接」。';
    } catch (exception) { if (current(request)) error.value = message(exception); }
    finally { if (current(request)) { busy.value = false; scheduleRefresh(); } }
  }
  watch(filter, () => {
    visibleStart = lastReadStart = 0;
    hasMore.value = recordsLoaded.value = false; recordsError.value = ''; links.value = [];
    // 生成流程会统一刷新，避免切回待使用分类时重复读取列表。
    if (!busy.value) void refresh();
  }, { flush: 'sync' });
  watch([filter, active], collapseDetails, { flush: 'sync' });
  watch(links, (records, previous) => {
    if (!expandedId.value) return;
    const link = records.find(item => item.id === expandedId.value);
    if (!link) { collapseDetails(); return; }
    if (link.consumedAt !== previous.find(item => item.id === link.id)?.consumedAt) void loadDetails(link.id);
  });
  function visibilityChanged() {
    if (!visible()) clearTimeout(timer);
    else if (mode === 'links' || generatedRecord.value) void refresh();
  }
  watch(active, enabled => {
    controller.abort(); listRequest?.abort(); clearTimeout(timer);
    busy.value = refreshing.value = copying.value = false;
    if (enabled) {
      controller = new AbortController();
      recordsLoaded.value = false;
      if (mode === 'invite') void prepareInvitation();
      else if (mode === 'links') void refresh();
    }
  }, { immediate: true, flush: 'sync' });
  if (mode !== 'recovery') document.addEventListener('visibilitychange', visibilityChanged);
  onScopeDispose(() => {
    controller.abort(); listRequest?.abort(); collapseDetails(); clearTimeout(timer);
    document.removeEventListener('visibilitychange', visibilityChanged);
  });
  return { links, hasMore, endedInvitation, recoveryChanged, filter, note, target, generatedUrl, generatedRecord, error, recordsError, recordsLoaded,
    busy, refreshing, copying, locked, currentTime, refresh, prepareInvitation, generate, revoke, copyLink, saveNote, viewRecords,
    expandedId, details, detailsError, loadingDetails, loadDetails, collapseDetails };
}
