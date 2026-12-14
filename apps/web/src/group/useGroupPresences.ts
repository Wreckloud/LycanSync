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
  const presenceSnapshotLoading = ref(false);

  // 断连时按最后一次确认的时间失效，不能等下一次重试返回才撤下旧状态。
  watch(presenceConnectionLost, (lost, _previous, onCleanup) => {
    const groupId = selectedGroupId.value;
    if (!lost || !groupId) return;
    const snapshot = recent.get(groupId);
    if (!snapshot) return;
    const remaining = PRESENCE_CACHE_MAX_AGE_MS - (Date.now() - snapshot.checkedAt);
    const expire = () => {
      if (selectedGroupId.value === groupId && recent.get(groupId) === snapshot) groupPresences.value = {};
    };
    if (remaining <= 0) expire();
    else {
      const timer = setTimeout(expire, remaining);
      onCleanup(() => clearTimeout(timer));
    }
  }, { flush: 'sync' });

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
    presenceSnapshotLoading.value = false;
    groupPresences.value = {};
    presenceConnectionLost.value = false;
  }

  function refreshGroupPresence(force = true) {
    const groupId = selectedGroupId.value;
    currentSync?.abort();
    presenceSnapshotLoading.value = false;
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
            presenceSnapshotLoading.value = true;
            const members = await findGroupPresences(groupId, signal).finally(() => {
              if (isCurrent()) presenceSnapshotLoading.value = false;
            });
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
          // 离线前的长轮询可能迟到并报告“无变化”，恢复时仍须拿到完整快照。
          refreshSnapshot = presenceConnectionLost.value || changed || restarted
            || (cursor !== null && cursor.version !== nextCursor.version);
          cursor = nextCursor;
          // 收到变更后，只有新快照读取成功才能把新游标存入缓存。
          if (!refreshSnapshot) remember(groupId, cursor);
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
          await waitForPresenceRetry(retryDelayMs, signal);
          retryDelayMs = Math.min(retryDelayMs * 2, 15_000);
        }
      }
    })();
  }

  watch(selectedGroupId, () => refreshGroupPresence(false));
  onScopeDispose(() => currentSync?.abort());
  return { groupPresences, presenceConnectionLost, presenceSnapshotLoading, refreshGroupPresence, forgetGroupPresence };
}
