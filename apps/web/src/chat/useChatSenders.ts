import { onScopeDispose, shallowReactive, watch } from 'vue';
import { findChatSenders, isChatSystemNotice, type ChatMessage, type ChatSender } from './chatApi';

// 当前群的成员由群详情维护。只有名单尚未到达或已离群的发送者需要额外查询。
export function useChatSenders(groupId: string, userId: string, members: () => ReadonlyMap<string, { avatar: string }>,
  onClosed: () => void, onError: (error: unknown) => void) {
  const senders = new Set<string>();
  const profiles = shallowReactive(new Map<string, ChatSender>());
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let enabled = false;

  function close(id: string, deletedAt: string) {
    if (profiles.get(id)?.deletedAt) return;
    profiles.set(id, { userId: id, deletedAt, avatar: null, version: 'default' });
    onClosed();
  }

  function schedule(delay: number, recheck: boolean) {
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(recheck), delay);
  }

  async function refresh(recheck = true) {
    clearTimeout(timer);
    request?.abort();
    if (!enabled || document.visibilityState === 'hidden') return;
    const missing = [...senders].filter(id => !profiles.get(id)?.deletedAt && !members().has(id));
    if (!missing.length) return;
    const controller = request = new AbortController();
    const ids = missing.filter(id => recheck || !profiles.has(id));
    try {
      for (let start = 0; start < ids.length; start += 50) {
        const batch = ids.slice(start, start + 50);
        const rows = await findChatSenders(groupId, batch, batch.map(id => profiles.get(id)?.version ?? '-'), controller.signal);
        if (controller.signal.aborted) return;
        for (const row of rows) {
          const previous = profiles.get(row.userId);
          if (previous?.deletedAt) continue;
          if (row.deletedAt) close(row.userId, row.deletedAt);
          else if (previous?.version !== row.version) profiles.set(row.userId, row);
        }
      }
    } catch (reason) {
      if (!controller.signal.aborted) onError(reason);
    } finally {
      if (!controller.signal.aborted) {
        request = undefined;
        // 退群后的头像变化不会唤醒本群的成员通知。
        schedule(60_000, true);
      }
    }
  }

  function observe(messages: ChatMessage[]) {
    let added = false;
    for (const message of messages) {
      const id = message.senderUserId;
      if (message.senderDeletedAt) close(id, message.senderDeletedAt);
      if (!enabled || id === userId || isChatSystemNotice(message) || senders.has(id)) continue;
      senders.add(id);
      if (!members().has(id)) added = true;
    }
    if (enabled && added) schedule(80, false);
  }

  function enable(messages: ChatMessage[]) {
    if (enabled) return;
    enabled = true;
    observe(messages);
  }

  watch(members, () => {
    for (const id of profiles.keys()) if (members().has(id) && !profiles.get(id)?.deletedAt) profiles.delete(id);
    if (enabled) void refresh(false);
  });

  function reset() {
    enabled = false;
    clearTimeout(timer);
    request?.abort();
    profiles.clear();
    senders.clear();
  }
  onScopeDispose(reset);
  return { profiles, enable, observe, refresh, reset };
}
