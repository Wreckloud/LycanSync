import { onMounted, onScopeDispose, reactive, watch } from 'vue';
import { authenticatedFetch } from '../auth/authApi';
import { multiDeviceEnabled } from '../auth/multiDevice';
import { desktopChatNotificationsEnabled, desktopChatPreviewEnabled, hideChatPreviewOnMonitor } from '../settings/chatNotificationPreference';
import { chatNotificationText, type ChatMessagePreview } from './chatNotification';

interface GroupActivity {
  groupId: string;
  cursor: number;
  newMessages: number;
  priorityMessageId?: string;
}

export type NotificationMode = 'ALL' | 'PRIORITY' | 'MUTED';
interface Notifications { membershipId: string; mode: NotificationMode }

export interface UnreadSnapshot {
  groupId: string;
  cursor: number;
  membershipId: string;
  unreadCount: number;
  unreadMessageIds: string[];
  lastUnreadSequence?: number;
  priorityMessageId?: string;
  prioritySequence?: number;
}

type ActivityResponse = (GroupActivity | UnreadSnapshot) & { preview?: ChatMessagePreview; notifications?: Notifications };

export function useChatActivity({ desktop, playMessageSound, monitorSharePending, getReadingGroup, getGroupName, openGroup }: {
  desktop: Window['lycanDesktop'];
  playMessageSound: () => void;
  monitorSharePending: () => boolean;
  getReadingGroup: () => string | null;
  getGroupName: (groupId: string) => string | undefined;
  openGroup: (groupId: string, messageId?: string) => void;
}) {
  const unread = reactive(new Map<string, number>());
  const snapshots = reactive(new Map<string, UnreadSnapshot>());
  const notifications = reactive(new Map<string, Notifications>());
  const priorities = reactive(new Map<string, string>());
  let request: AbortController | undefined;
  const clientId = crypto.randomUUID();
  let cursors: Record<string, number> | undefined;
  let requestId = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function markRead(groupId: string | null) {
    if (groupId) priorities.delete(groupId);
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

  async function setNotificationMode(groupId: string, mode: NotificationMode) {
    const preference = notifications.get(groupId);
    if (!preference || preference.mode === mode) return;
    const { membershipId } = preference;
    const response = await authenticatedFetch('/api/chat/activity/notifications', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ groupId, membershipId, mode }), signal: AbortSignal.timeout(15_000),
    }).catch(() => { throw new Error('未能确认通知设置，请检查网络后重试。'); });
    if (!response.ok) throw new Error(response.status === 409
      ? '群组或成员资格已变化，无法修改消息通知。' : '消息通知未保存，请稍后重试。');
    // 同账号的活动响应可能早于保存回执。已刷新过的设置以服务端为准。
    if (!request || notifications.get(groupId)?.membershipId !== membershipId) return;
    if (notifications.get(groupId) === preference) {
      notifications.set(groupId, { membershipId, mode });
      desktop?.dismissChatNotice(groupId);
    }
    void listen();
  }

  function notify(groupId: string, count: number, priority: boolean, preview?: ChatMessagePreview) {
    if (!desktop || !desktopChatNotificationsEnabled.value) return;
    const mode = notifications.get(groupId)?.mode;
    if (mode === 'MUTED' || (mode === 'PRIORITY' && !priority)) return;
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
    if (group.priorityMessageId) priorities.set(groupId, group.priorityMessageId);
    else priorities.delete(groupId);
    if (!previous || previous.membershipId !== membershipId) {
      if (previous) desktop?.dismissChatNotice(groupId);
      return;
    }
    if ((lastUnreadSequence ?? 0) > (previous.lastUnreadSequence ?? 0)
        && groupId !== getReadingGroup()) {
      // 同一批次里后来的普通消息不应盖掉回复，也不能把积压回复反复弹出。
      if (!group.priorityMessageId || (group.prioritySequence ?? 0) > (previous.lastUnreadSequence ?? 0)) {
        notify(groupId, unreadCount, !!group.priorityMessageId, preview);
      }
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
        for (const groupId of notifications.keys()) {
          if (!Object.hasOwn(nextCursors, groupId)) notifications.delete(groupId);
        }
        // 摘要只用于本次通知，不写入阅读快照或聊天缓存。
        for (const { preview, notifications: preference, ...group } of activity) {
          const prior = notifications.get(group.groupId);
          if (prior?.mode !== preference?.mode || prior?.membershipId !== preference?.membershipId) {
            if (prior) desktop?.dismissChatNotice(group.groupId);
            if (preference) notifications.set(group.groupId, preference);
            else notifications.delete(group.groupId);
          }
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
          if (group.priorityMessageId) priorities.set(groupId, group.priorityMessageId);
          else if (priorities.has(groupId)) continue;
          notify(groupId, count, !!group.priorityMessageId, preview);
        }
        cursors = nextCursors;
      } catch {
        if (!controller.signal.aborted) retry = setTimeout(() => { void listen(); }, 5_000);
        return;
      }
    }
  }

  const removeOpenListener = desktop?.onOpenChatNotice(id => openGroup(id, priorities.get(id)));
  watch(multiDeviceEnabled, () => {
    cursors = undefined;
    snapshots.clear();
    notifications.clear();
    priorities.clear();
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
    notifications.delete(groupId);
    // 首份快照返回前还没有游标，它仍可能包含刚退出的群。
    if (cursors) delete cursors[groupId];
    const previous = request;
    if (!previous || previous.signal.aborted) return;
    previous.abort();
    // 群列表可能同时移除多项，只用剩余游标发起一次新请求。
    queueMicrotask(() => { if (request === previous) void listen(); });
  }

  return { unread, snapshots, priorities, notifications, setNotificationMode, forgetGroup };
}
