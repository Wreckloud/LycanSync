import { computed, ref, shallowRef, type Ref } from 'vue';
import { ApiRequestError } from '../auth/authApi';
import { requestPresence, type OwnPresence, type PresencePrivacy, type UserPresenceStatus } from './presenceApi';
import type { usePresencePreference } from './usePresencePreference';

// 运行标识只在启动时读取一次。发生冲突后不能追着新窗口的标识继续写。
export function useDevicePresence(preference: ReturnType<typeof usePresencePreference>,
  visibility: { showActivity: Ref<boolean>; showLastOnline: Ref<boolean> }, sendHeartbeat: () => Promise<void>) {
  const runId = crypto.randomUUID();
  let previousRunId: string | null = null;
  let sequence = 0;
  let migrationAttempted = false;
  const lifetime = new AbortController();
  const snapshot = shallowRef<OwnPresence | null>(null);
  const saving = ref(false);
  const error = ref('');
  const ready = computed(() => snapshot.value !== null && !saving.value);
  const status = computed(() => snapshot.value?.status ?? 'OFFLINE');
  const sharedActivity = computed(() => {
    const state = snapshot.value;
    if (!state?.activityName || !state.activityType || !state.activityStartedAt || state.invisible || !state.showActivity) return null;
    return { type: state.activityType, name: state.activityName, startedAt: state.activityStartedAt };
  });

  function apply(state: OwnPresence) {
    if (lifetime.signal.aborted || snapshot.value && state.privacyVersion < snapshot.value.privacyVersion) return;
    snapshot.value = state;
    preference.mode.value = state.invisible ? 'invisible' : 'online';
    visibility.showActivity.value = state.showActivity;
    visibility.showLastOnline.value = state.showLastOnline;
  }

  async function initialize(signal: AbortSignal) {
    const state = await requestPresence('state', signal);
    if (signal.aborted) return;
    previousRunId = state.runId;
    if (state.canMigrate && !migrationAttempted) {
      migrationAttempted = true;
      // 没有可信的旧偏好时保持隐身，设备本地默认值不能扩大原有展示范围。
      const migrated = await requestPresence('privacy', signal, {
        privacyVersion: state.privacyVersion, migrate: true,
        invisible: !preference.hasSavedMode || preference.mode.value === 'invisible',
        showActivity: state.showActivity && visibility.showActivity.value,
        showLastOnline: state.showLastOnline && visibility.showLastOnline.value,
      });
      apply(migrated);
    } else apply(state);
  }

  function stamp() {
    return snapshot.value ? { runId, previousRunId, sequence: ++sequence, privacyVersion: snapshot.value.privacyVersion } : null;
  }

  async function heartbeat(localStatus: UserPresenceStatus, localActivity: Ref<DetectedActivity | null>, signal: AbortSignal) {
    if (!snapshot.value) await initialize(signal);
    if (signal.aborted || !snapshot.value) return;
    const state = snapshot.value;
    const activity = state.showActivity && !state.invisible ? localActivity.value : null;
    const next = await requestPresence('device', signal, { ...stamp()!, status: localStatus,
      activity: activity ? { type: activity.type, name: activity.name } : null });
    if (signal.aborted) return;
    apply(next);
    if (next.privacyVersion > state.privacyVersion && !next.invisible && next.showActivity && localActivity.value) {
      void sendHeartbeat();
    }
  }

  async function change(update: Partial<Omit<PresencePrivacy, 'privacyVersion'>>) {
    const state = snapshot.value;
    if (!state || saving.value || lifetime.signal.aborted) return;
    saving.value = true;
    error.value = '';
    const { privacyVersion, invisible, showActivity, showLastOnline } = state;
    try {
      const next = await requestPresence('privacy', lifetime.signal,
        { privacyVersion, invisible, showActivity, showLastOnline, ...update });
      if (lifetime.signal.aborted) return;
      apply(next);
      void sendHeartbeat();
    } catch (failure) {
      if (lifetime.signal.aborted) return;
      error.value = failure instanceof ApiRequestError ? failure.message : '未能确认展示设置，请核对后再试。';
      // 写入结果未知时只核对服务端，不自动重放用户选择。
      try { apply(await requestPresence('state', lifetime.signal)); }
      catch {
        if (!lifetime.signal.aborted) error.value = '无法核对账号展示设置，请在网络恢复后重试。';
      }
    } finally {
      saving.value = false;
    }
  }

  function stop() {
    lifetime.abort();
    return { device: stamp() };
  }

  return { ready, status, sharedActivity, error, heartbeat, change, stop,
    setShowActivity: (showActivity: boolean) => change({ showActivity }),
    setShowLastOnline: (showLastOnline: boolean) => change({ showLastOnline }) };
}
