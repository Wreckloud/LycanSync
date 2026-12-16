import { onMounted, onScopeDispose, reactive, watch } from 'vue';
import { authenticatedFetch } from '../auth/authApi';
import { multiDeviceEnabled } from '../auth/multiDevice';
import { desktopChatNotificationsEnabled, desktopChatPreviewEnabled, hideChatPreviewOnMonitor } from '../settings/chatNotificationPreference';
import { chatNotificationText, type ChatMessagePreview } from './chatNotification';

interface GroupActivity {
  groupId: string;
  cursor: number;
  newMessages: number;
}

export interface UnreadSnapshot {
  groupId: string;
  cursor: number;
  membershipId: string;
  unreadCount: number;
  unreadMessageIds: string[];
  lastUnreadSequence?: number;
}

type ActivityResponse = (GroupActivity | UnreadSnapshot) & { preview?: ChatMessagePreview };

export function useChatActivity({ desktop, playMessageSound, monitorSharePending, getReadingGroup, getGroupName, openGroup }: {
  desktop: Window['lycanDesktop'];
  playMessageSound: () => void;
  monitorSharePending: () => boolean;
  getReadingGroup: () => string | null;
  getGroupName: (groupId: string) => string | undefined;
  openGroup: (groupId: string) => void;
}) {
  const unread = reactive(new Map<string, number>());
  const snapshots = reactive(new Map<string, UnreadSnapshot>());
  let request: AbortController | undefined;
  const clientId = crypto.randomUUID();
  let cursors: Record<string, number> | undefined;
  let requestId = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function markRead(groupId: string | null) {
    if (groupId && unread.delete(groupId)) desktop?.dismissChatNotice(groupId);
  }

  watch(getReadingGroup, groupId => {
    if (!multiDeviceEnabled()) markRead(groupId);
  }, { flush: 'sync' });
  const includePreview = () => Boolean(desktop && desktopChatNotificationsEnabled.value && desktopChatPreviewEnabled.value);
  watch([monitorSharePending, hideChatPreviewOnMonitor], ([pending, hide], [, wasHidden]) => {
    if (hide && (pending || !wasHidden)) desktop?.dismissChatNotice(null);
  }, { flush: 'sync' });
  watch([desktopChatNotificationsEnabled, desktopChatPreviewEnabled], () => {
    if (!includePreview()) desktop?.dismissChatNotice(null);
    if (request) void listen();
  }, { flush: 'sync' });

  function notify(groupId: string, count: number, preview?: ChatMessagePreview) {
    if (!desktop || !desktopChatNotificationsEnabled.value) return;
    playMessageSound();
    const hide = hideChatPreviewOnMonitor.value;
    desktop.showChatNotice(groupId, getGroupName(groupId) ?? '', count,
      includePreview() && !(hide && monitorSharePending()) ? chatNotificationText(preview) : undefined, hide);
  }

  function applySnapshot(group: UnreadSnapshot, preview?: ChatMessagePreview) {
    const { groupId, cursor, membershipId, unreadCount, lastUnreadSequence } = group;
    const previous = snapshots.get(groupId);
    if (previous && previous.membershipId === membershipId && previous.cursor >= cursor) return;
    // 无变动时服务端只回游标，不重算积压的未读。
    if (unreadCount === undefined) return;
    snapshots.set(groupId, group);
    if (!unreadCount) { markRead(groupId); return; }
    unread.set(groupId, unreadCount);
    if (!previous || previous.membershipId !== membershipId) {
      if (previous) desktop?.dismissChatNotice(groupId);
      return;
    }
    if ((lastUnreadSequence ?? 0) > (previous.lastUnreadSequence ?? 0)
        && groupId !== getReadingGroup()) {
      notify(groupId, unreadCount, preview);
    } else if (previous.unreadCount) {
      // 编辑、删除或其他设备已读都可能使之前展示的正文失效。
      desktop?.dismissChatNotice(groupId);
    }
  }

  async function listen() {
    clearTimeout(retry);
    request?.abort();
    const controller = request = new AbortController();
    const snapshot = multiDeviceEnabled();
    while (!controller.signal.aborted) {
      try {
        const response = await authenticatedFetch('/api/chat/activity', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clientId, requestId: ++requestId, cursors, snapshot: snapshot || undefined,
            includePreview: includePreview() || undefined }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(55_000)]),
        });
        if (response.status === 404 || response.status === 405) return;
        if (!response.ok) throw new Error('无法读取群聊活动');
        const activity: ActivityResponse[] = await response.json();
        if (controller.signal.aborted) return;
        const nextCursors = Object.fromEntries(activity.map(group => [group.groupId, group.cursor]));
        for (const groupId of unread.keys()) {
          if (!Object.hasOwn(nextCursors, groupId)) markRead(groupId);
        }
        for (const groupId of snapshots.keys()) {
          if (!Object.hasOwn(nextCursors, groupId)) snapshots.delete(groupId);
        }
        // 摘要只用于本次通知，不写入阅读快照或聊天缓存。
        for (const { preview, ...group } of activity) {
          if ('membershipId' in group) {
            if (snapshot) {
              applySnapshot(group, preview);
              nextCursors[group.groupId] = snapshots.get(group.groupId)?.cursor ?? group.cursor;
            }
            continue;
          }
          if (snapshot) throw new Error('服务器未返回阅读进度');
          const { groupId, newMessages } = group;
          if (!newMessages) {
            if (unread.has(groupId) && cursors?.[groupId] !== group.cursor) desktop?.dismissChatNotice(groupId);
            continue;
          }
          if (groupId === getReadingGroup()) continue;
          const count = (unread.get(groupId) ?? 0) + newMessages;
          unread.set(groupId, count);
          notify(groupId, count, preview);
        }
        cursors = nextCursors;
      } catch {
        if (!controller.signal.aborted) retry = setTimeout(() => { void listen(); }, 5_000);
        return;
      }
    }
  }

  const removeOpenListener = desktop?.onOpenChatNotice(openGroup);
  watch(multiDeviceEnabled, () => {
    cursors = undefined;
    snapshots.clear();
    unread.clear();
    desktop?.dismissChatNotice(null);
    void listen();
  });
  onMounted(() => {
    void listen();
    window.addEventListener('online', listen);
  });
  onScopeDispose(() => {
    request?.abort();
    request = undefined;
    window.removeEventListener('online', listen);
    clearTimeout(retry);
    removeOpenListener?.();
    desktop?.dismissChatNotice(null);
  });

  function forgetGroup(groupId: string) {
    markRead(groupId);
    snapshots.delete(groupId);
    // 首份快照返回前还没有游标，它仍可能包含刚退出的群。
    if (cursors) delete cursors[groupId];
    const previous = request;
    if (!previous || previous.signal.aborted) return;
    previous.abort();
    // 群列表可能同时移除多项，只用剩余游标发起一次新请求。
    queueMicrotask(() => { if (request === previous) void listen(); });
  }

  return { unread, snapshots, forgetGroup };
}
