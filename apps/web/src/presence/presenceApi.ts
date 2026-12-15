import { authenticatedFetch, readApiError } from '../auth/authApi';

export type UserPresenceStatus = 'ONLINE' | 'AWAY' | 'OFFLINE';
export const PRESENCE_STATUS_LABELS: Record<UserPresenceStatus, string> = {
  ONLINE: '在线', AWAY: '离开', OFFLINE: '离线',
};
export type UserActivityType = 'GAME' | 'MUSIC';

export interface UserActivity {
  type: UserActivityType;
  name: string;
}

export interface PresenceHeartbeatRequest {
  status: UserPresenceStatus;
  activity: UserActivity | null;
  showActivity?: boolean;
  showLastOnline?: boolean;
}

export interface PresencePrivacy {
  privacyVersion: number;
  invisible: boolean;
  showActivity: boolean;
  showLastOnline: boolean;
}

export interface OwnPresence extends PresencePrivacy {
  runId: string | null;
  canMigrate: boolean;
  status: UserPresenceStatus;
  activityType: UserActivityType | null;
  activityName: string | null;
  activityStartedAt: string | null;
}

interface DeviceHeartbeat {
  runId: string;
  previousRunId: string | null;
  sequence: number;
  privacyVersion: number;
}

export async function requestPresence(path: 'state' | 'device' | 'privacy', signal: AbortSignal,
  body?: (PresencePrivacy & { migrate?: boolean }) | (DeviceHeartbeat & PresenceHeartbeatRequest)): Promise<OwnPresence> {
  const response = await authenticatedFetch('/api/presence/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) throw await readApiError(response);
  return response.json();
}

export async function sendPresenceHeartbeat(
  status: UserPresenceStatus, activity: UserActivity | null, signal?: AbortSignal,
  visibility?: Pick<PresenceHeartbeatRequest, 'showActivity' | 'showLastOnline'> | { device: DeviceHeartbeat | null },
) {
  if (visibility && 'device' in visibility) {
    if (visibility.device) await requestPresence('device', signal ?? AbortSignal.timeout(15_000),
      { status, activity, ...visibility.device });
    return;
  }
  const response = await authenticatedFetch('/api/presence/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ status, activity, ...visibility } satisfies PresenceHeartbeatRequest),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error('在线状态更新失败。');
  }
}
