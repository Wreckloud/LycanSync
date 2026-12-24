import { onScopeDispose, ref, watch } from 'vue';
import { authenticatedFetch } from '../auth/authApi';
import type { UnreadSnapshot } from './useChatActivity';

export function useChatReadProgress(getSnapshot: () => UnreadSnapshot | undefined, canRead: () => boolean) {
  const error = ref('');
  const seen = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let submitted: string | undefined;
  let confirmedPriority: string | undefined;
  let retryWhen: 'online' | 'progress' | 'manual' = 'progress';
  let reconnected = false;

  function reset() {
    clearTimeout(timer);
    timer = undefined;
    request?.abort();
    request = undefined;
    seen.clear();
    submitted = undefined;
    confirmedPriority = undefined;
    retryWhen = 'progress';
    reconnected = false;
    error.value = '';
  }

  watch(getSnapshot, (next, previous) => {
    if (!next || next.membershipId !== previous?.membershipId || !next.unreadCount) { reset(); return; }
    const pending = new Set(next.unreadMessageIds);
    if (next.priorityMessageId) pending.add(next.priorityMessageId);
    if (confirmedPriority !== next.priorityMessageId) confirmedPriority = undefined;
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

  function nextReceipt(snapshot: UnreadSnapshot) {
    const priority = snapshot.priorityMessageId;
    const last = lastContinuous(snapshot);
    // 提醒可能在首 30 条之外，或它前面还有没看到的消息。此时只确认这一条。
    if (priority && priority !== confirmedPriority && seen.has(priority)
        && (!last || !snapshot.unreadMessageIds.slice(0, snapshot.unreadMessageIds.indexOf(last) + 1).includes(priority))) {
      return { id: priority, priority: true };
    }
    if (last) return { id: last, priority: false };
  }

  function observe(visible: (id: string) => boolean) {
    const snapshot = getSnapshot();
    if (!snapshot?.unreadCount || !canRead()) return;
    // 只检查当前一页未读，回到最新或另一端提前读过时不能跨过空缺。
    for (const id of snapshot.unreadMessageIds) {
      if (!seen.has(id) && visible(id)) seen.add(id);
    }
    if (snapshot.priorityMessageId && visible(snapshot.priorityMessageId)) seen.add(snapshot.priorityMessageId);
    const target = nextReceipt(snapshot);
    if (!target || timer || request || (error.value && retryWhen === 'manual')) return;
    if (target.id === submitted && !(retryWhen === 'online' && reconnected)) return;
    timer = setTimeout(() => { timer = undefined; void confirm(); }, 180);
  }

  function reconnect() {
    // 网络恢复可能早于旧请求报错，也可能发生在窗口没有焦点时。
    reconnected = true;
    observe(() => false);
  }

  async function confirm() {
    const snapshot = getSnapshot();
    if (!snapshot || !canRead() || request) return;
    const target = nextReceipt(snapshot);
    if (!target || (submitted === target.id && !error.value)) return;
    const messageId = target.id;
    clearTimeout(timer);
    timer = undefined;
    const { groupId, membershipId } = snapshot;
    const controller = request = new AbortController();
    // 服务端按成员关系单调推进，同一位置在断线后只自动补报一次。
    retryWhen = submitted === messageId ? 'progress' : 'online';
    reconnected = false;
    submitted = messageId;
    error.value = '';
    try {
      const response = await authenticatedFetch(target.priority ? '/api/chat/activity/priority-seen' : '/api/chat/activity/read', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ groupId, membershipId, messageId }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      });
      if (request !== controller || submitted !== messageId) return;
      if (!response.ok) {
        if (response.status < 500 && response.status !== 408) retryWhen = 'manual';
        error.value = '阅读进度未同步。';
      } else {
        retryWhen = 'progress';
        if (target.priority) {
          confirmedPriority = messageId;
          submitted = undefined;
        }
      }
    } catch {
      if (request !== controller || submitted !== messageId) return;
      error.value = '阅读进度未同步。';
    } finally {
      if (request === controller) {
        request = undefined;
        // 提交期间可能继续向下读，或本人另一端先推进了进度。
        observe(() => false);
      }
    }
  }

  return { observe, reconnect, error, retry: confirm };
}
