import { onScopeDispose, ref, watch, type Ref } from 'vue';
import { ApiRequestError } from '../auth/authApi';
import { findGroupPresences, nextPresenceWaitRequest, waitForGroupPresenceChanges,
  type GroupDetail, type GroupPresence, type GroupPresenceChangeCursor } from './groupApi';

const RECENT_PRESENCE_GROUPS = 2;
const PRESENCE_CACHE_MAX_AGE_MS = 20_000;
type PresenceCursor = Pick<GroupPresenceChangeCursor, 'serverInstanceId' | 'version' | 'detailVersion'>;
type PresenceSnapshot = { members: Record<string, GroupPresence>; cursor: PresenceCursor | null; checkedAt: number };

// 当前预览群组的状态订阅；资料与成员资格仍交给原有群组加载流程核对。
export function useGroupPresences(selectedGroupId: Ref<string | null>,
  currentDetail: () => Pick<GroupDetail, 'id' | 'members'> | null,
  refreshDetail: (groupId: string, invalidatePending: boolean) => Promise<void>,
  onAccessLost?: (groupId: string) => void) {
  const groupPresences = ref<Record<string, GroupPresence>>({});
  let currentSync: AbortController | null = null;
  const recent = new Map<string, PresenceSnapshot>();
  const presenceConnectionLost = ref(false);

  function remember(groupId: string, cursor: PresenceCursor | null) {
    recent.delete(groupId);
    recent.set(groupId, { members: groupPresences.value, cursor, checkedAt: Date.now() });
    if (recent.size > RECENT_PRESENCE_GROUPS) recent.delete(recent.keys().next().value!);
  }

  function waitForPresenceRetry(delayMs: number, signal: AbortSignal) {
    if (signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  function forgetGroupPresence(groupId: string) {
    recent.delete(groupId);
    if (selectedGroupId.value !== groupId) return;
    currentSync?.abort();
    groupPresences.value = {};
    presenceConnectionLost.value = false;
  }

  function refreshGroupPresence(force = true) {
    const groupId = selectedGroupId.value;
    currentSync?.abort();
    const cached = groupId ? recent.get(groupId) : undefined;
    const fresh = cached && Date.now() - cached.checkedAt < PRESENCE_CACHE_MAX_AGE_MS;
    if (!force || !groupId) {
      groupPresences.value = fresh ? cached.members : {};
      presenceConnectionLost.value = false;
    }
    if (!groupId) return;

    const controller = new AbortController();
    currentSync = controller;
    const { signal } = controller;
    const isCurrent = () => !signal.aborted && selectedGroupId.value === groupId;
    void (async () => {
      let retryDelayMs = 1_000;
      let cursor = cached?.cursor ?? null;
      let refreshSnapshot = force || !fresh;
      while (isCurrent()) {
        try {
          if (refreshSnapshot) {
            const members = await findGroupPresences(groupId, signal);
            if (!isCurrent()) return;
            groupPresences.value = Object.fromEntries(members.map(presence => [presence.userId, presence]));
            remember(groupId, cursor);
            refreshSnapshot = false;
            presenceConnectionLost.value = false;
            const detail = currentDetail();
            if (detail?.id === groupId && (detail.members.length !== members.length
                || detail.members.some(member => !groupPresences.value[member.userId]))) {
              void refreshDetail(groupId, false);
            }
          }

          const waiter = nextPresenceWaitRequest();
          const { changed, ...nextCursor } = await waitForGroupPresenceChanges(groupId, waiter.clientId, waiter.requestId, cursor, signal);
          if (!isCurrent()) return;
          const restarted = cursor !== null && cursor.serverInstanceId !== nextCursor.serverInstanceId;
          if (!cursor || restarted || cursor.detailVersion !== nextCursor.detailVersion) {
            void refreshDetail(groupId, true);
          }
          refreshSnapshot = changed || restarted || (cursor !== null && cursor.version !== nextCursor.version);
          cursor = nextCursor;
          // 收到变更后，只有新快照读取成功才能把新游标存入缓存。
          if (!refreshSnapshot) remember(groupId, cursor);
          presenceConnectionLost.value = false;
          retryDelayMs = 1_000;
        } catch (error) {
          if (!isCurrent()) return;
          if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) {
            forgetGroupPresence(groupId);
            if (error.status !== 401) onAccessLost?.(groupId);
            return;
          }
          presenceConnectionLost.value = true;
          refreshSnapshot = true;
          const snapshot = recent.get(groupId);
          if (snapshot && Date.now() - snapshot.checkedAt >= PRESENCE_CACHE_MAX_AGE_MS) groupPresences.value = {};
          await waitForPresenceRetry(retryDelayMs, signal);
          retryDelayMs = Math.min(retryDelayMs * 2, 15_000);
        }
      }
    })();
  }

  watch(selectedGroupId, () => refreshGroupPresence(false));
  onScopeDispose(() => currentSync?.abort());
  return { groupPresences, presenceConnectionLost, refreshGroupPresence, forgetGroupPresence };
}
