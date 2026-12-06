import { onMounted, onScopeDispose, reactive, watch } from 'vue';
import { authenticatedFetch } from '../auth/authApi';
import { desktopChatNotificationsEnabled } from '../settings/chatNotificationPreference';

interface GroupActivity {
  groupId: string;
  cursor: number;
  newMessages: number;
}

export function useChatActivity({ desktop, getReadingGroup, getGroupName, openGroup }: {
  desktop: Window['lycanDesktop'];
  getReadingGroup: () => string | null;
  getGroupName: (groupId: string) => string | undefined;
  openGroup: (groupId: string) => void;
}) {
  const unread = reactive(new Map<string, number>());
  const lifetime = new AbortController();
  const clientId = crypto.randomUUID();
  let cursors: Record<string, number> | undefined;
  let requestId = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function markRead(groupId: string | null) {
    if (groupId && unread.delete(groupId)) desktop?.dismissChatNotice?.(groupId);
  }

  watch(getReadingGroup, markRead, { flush: 'sync' });
  watch(desktopChatNotificationsEnabled, enabled => {
    if (!enabled) desktop?.dismissChatNotice?.(null);
  }, { flush: 'sync' });

  async function listen() {
    while (!lifetime.signal.aborted) {
      try {
        const response = await authenticatedFetch('/api/chat/activity', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId, requestId: ++requestId, cursors }),
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(55_000)]),
        });
        if (response.status === 404 || response.status === 405) return;
        if (!response.ok) throw new Error('无法读取群聊活动');
        const activity: GroupActivity[] = await response.json();
        if (lifetime.signal.aborted) return;
        const nextCursors = Object.fromEntries(activity.map(group => [group.groupId, group.cursor]));
        for (const groupId of unread.keys()) {
          if (!Object.hasOwn(nextCursors, groupId)) markRead(groupId);
        }
        for (const group of activity) {
          const { groupId, newMessages } = group;
          if (!newMessages || groupId === getReadingGroup()) continue;
          const count = (unread.get(groupId) ?? 0) + newMessages;
          unread.set(groupId, count);
          if (desktopChatNotificationsEnabled.value) {
            desktop?.showChatNotice?.(groupId, getGroupName(groupId) ?? '', count);
          }
        }
        cursors = nextCursors;
      } catch {
        if (!lifetime.signal.aborted) retry = setTimeout(() => { void listen(); }, 5_000);
        return;
      }
    }
  }

  const removeOpenListener = desktop?.onOpenChatNotice?.(openGroup);
  onMounted(() => { void listen(); });
  onScopeDispose(() => {
    lifetime.abort();
    clearTimeout(retry);
    removeOpenListener?.();
    desktop?.dismissChatNotice?.(null);
  });

  return { unread };
}
