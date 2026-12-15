import { effectScope, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { setMultiDeviceEnabled } from '../auth/multiDevice';
import { useOwnPresence } from './useOwnPresence';
import type { OwnPresence } from './presenceApi';

const account: OwnPresence = {
  runId: 'previous', canMigrate: false, privacyVersion: 4, invisible: false, showActivity: true, showLastOnline: false,
  status: 'ONLINE', activityType: 'GAME', activityName: '另一台的游戏', activityStartedAt: '2026-12-15T01:00:00Z',
};

afterEach(() => {
  setMultiDeviceEnabled(false);
  vi.unstubAllGlobals();
});

function setup(replies: Array<OwnPresence | Response>, savedMode: string | null = null) {
  setMultiDeviceEnabled(true);
  const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
  vi.stubGlobal('window', { location: { origin: 'https://friends.test' } });
  vi.stubGlobal('document', { removeEventListener: vi.fn() });
  vi.stubGlobal('localStorage', { getItem: () => savedMode, setItem: vi.fn() });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    requests.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const result = replies.shift();
    if (!result) throw new Error('未安排的请求');
    return result instanceof Response ? result : Response.json(result);
  }));
  const scope = effectScope();
  const visibility = { showActivity: ref(true), showLastOnline: ref(true) };
  const own = scope.run(() => useOwnPresence('self', visibility))!;
  return { scope, requests, own, visibility };
}

it('闲置端看到其他设备的游戏，心跳与退出只报告本机事实和递增序号', async () => {
  const { scope, requests, own, visibility } = setup([account, account, account]);
  try {
    own.currentPresenceStatus.value = 'AWAY';
    await own.sendHeartbeat();
    expect(own.currentPresenceStatus.value).toBe('AWAY');
    expect(own.publicPresenceStatus.value).toBe('ONLINE');
    expect(own.personalPresenceLabel.value).toBe('在线');
    expect(own.currentActivity.value).toBeNull();
    expect(own.sharedActivity.value?.name).toBe('另一台的游戏');
    expect(visibility.showLastOnline.value).toBe(false);
    await own.reportOfflineBeforeClose();
    expect(requests.map(item => item.url)).toEqual(['/api/presence/state', '/api/presence/device', '/api/presence/device']);
    expect(requests[1].body).toEqual({ runId: expect.any(String), previousRunId: 'previous', sequence: 1,
      status: 'AWAY', activity: null, privacyVersion: 4 });
    expect(requests[2].body).toEqual({ ...requests[1].body, sequence: 2, status: 'OFFLINE' });
  } finally { scope.stop(); }
});

it('另一端已隐身，过期设置发生冲突时只核对一次，后续心跳不再发送活动', async () => {
  const hidden: OwnPresence = { ...account, privacyVersion: 5, invisible: true, status: 'OFFLINE',
    activityType: null, activityName: null, activityStartedAt: null };
  const { scope, requests, own } = setup([account, account, Response.json({ detail: '展示设置已在其他设备修改。' },
    { status: 409 }), hidden, hidden]);
  try {
    own.currentActivity.value = { type: 'GAME', name: '本机游戏', startedAt: '2026-12-15T01:00:00Z', windowIds: ['private'] };
    await own.sendHeartbeat();
    await own.device!.setShowLastOnline(true);
    expect(own.presencePreferenceError.value).toContain('其他设备');
    expect(own.presenceMode.value).toBe('invisible');
    expect(own.publicPresenceStatus.value).toBe('OFFLINE');
    expect(own.sharedActivity.value).toBeNull();
    await own.sendHeartbeat();
    expect(requests.filter(item => item.url.endsWith('/privacy'))).toHaveLength(1);
    expect(requests[1].body?.activity).toEqual({ type: 'GAME', name: '本机游戏' });
    expect(requests.at(-1)?.body).toMatchObject({ activity: null, status: 'ONLINE', privacyVersion: 5 });
  } finally { scope.stop(); }
});

it.each([null, 'invisible', 'online'])('仅已有会话迁移一次隐私，原偏好为 %s', async saved => {
  const source = { ...account, privacyVersion: 0, canMigrate: true, invisible: true, showActivity: false };
  const migrated = { ...source, privacyVersion: 1, canMigrate: false, invisible: saved !== 'online' };
  const { scope, requests, own } = setup([source, migrated, migrated, migrated], saved);
  try {
    await own.sendHeartbeat();
    await own.sendHeartbeat();
    expect(requests[1]).toEqual({ url: '/api/presence/privacy', body: { migrate: true, privacyVersion: 0,
      showActivity: false, showLastOnline: false, invisible: saved !== 'online' } });
    expect(requests.filter(item => item.url.endsWith('/privacy'))).toHaveLength(1);
    expect(requests[2].body?.privacyVersion).toBe(1);
    expect(localStorage.setItem).not.toHaveBeenCalled();
  } finally { scope.stop(); }
});
