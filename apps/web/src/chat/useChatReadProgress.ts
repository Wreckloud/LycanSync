import { onScopeDispose, ref, watch } from 'vue';
import { authenticatedFetch } from '../auth/authApi';
import type { UnreadSnapshot } from './useChatActivity';

export function useChatReadProgress(getSnapshot: () => UnreadSnapshot | undefined, canRead: () => boolean) {
  const error = ref('');
  const seen = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let submitted: string | undefined;

  function reset() {
    clearTimeout(timer);
    timer = undefined;
    request?.abort();
    request = undefined;
    seen.clear();
    submitted = undefined;
    error.value = '';
  }

  watch(getSnapshot, (next, previous) => {
    if (!next || next.membershipId !== previous?.membershipId || !next.unreadCount) { reset(); return; }
    const pending = new Set(next.unreadMessageIds);
    for (const id of seen) if (!pending.has(id)) seen.delete(id);
    if (submitted && !pending.has(submitted)) {
      submitted = undefined;
      error.value = '';
    }
  }, { flush: 'sync' });
  onScopeDispose(reset);

  function lastContinuous(snapshot: UnreadSnapshot) {
    let last: string | undefined;
    for (const id of snapshot.unreadMessageIds) {
      if (!seen.has(id)) break;
      last = id;
    }
    return last;
  }

  function observe(visible: (id: string) => boolean) {
    const snapshot = getSnapshot();
    if (!snapshot?.unreadCount || !canRead()) return;
    // 只检查当前一页未读，回到最新或另一端提前读过时不能跨过空缺。
    for (const id of snapshot.unreadMessageIds) {
      if (!seen.has(id) && visible(id)) seen.add(id);
    }
    const target = lastContinuous(snapshot);
    if (!target || target === submitted || timer || request || error.value) return;
    timer = setTimeout(() => { timer = undefined; void confirm(); }, 180);
  }

  async function confirm() {
    const snapshot = getSnapshot();
    if (!snapshot || !canRead() || request) return;
    const messageId = lastContinuous(snapshot);
    if (!messageId || (submitted === messageId && !error.value)) return;
    const { groupId, membershipId } = snapshot;
    const controller = request = new AbortController();
    submitted = messageId;
    error.value = '';
    try {
      const response = await authenticatedFetch('/api/chat/activity/read', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ groupId, membershipId, messageId }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      });
      if (!response.ok) throw new Error('未能确认阅读进度');
    } catch {
      if (request !== controller || submitted !== messageId) return;
      error.value = '阅读进度未同步。';
    } finally {
      if (request === controller) {
        request = undefined;
        // 提交期间可能继续向下读，或本人另一端先推进了进度。
        if (!error.value) observe(() => false);
      }
    }
  }

  return { observe, error, retry: confirm };
}
