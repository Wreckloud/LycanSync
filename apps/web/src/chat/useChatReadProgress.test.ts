import { effectScope, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../auth/authApi';
import { useChatReadProgress } from './useChatReadProgress';
import type { UnreadSnapshot } from './useChatActivity';

vi.mock('../auth/authApi', () => ({ authenticatedFetch: vi.fn() }));
const scopes: ReturnType<typeof effectScope>[] = [];
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.stop());
  vi.useRealTimers();
  vi.resetAllMocks();
});

function setup() {
  vi.useFakeTimers();
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(null, { status: 204 }));
  const snapshot = ref<UnreadSnapshot>({ groupId: 'group', membershipId: 'membership', cursor: 7, unreadCount: 3,
    unreadMessageIds: ['first', 'next', 'last'] });
  const eligible = ref(false);
  const scope = effectScope();
  scopes.push(scope);
  const progress = scope.run(() => useChatReadProgress(() => snapshot.value, () => eligible.value))!;
  return { eligible, scope, progress, snapshot };
}

it('提及在首批未读之外时只确认该条，重连不重复确认，随后才按连续位置提交', async () => {
  const { progress, eligible, snapshot } = setup();
  snapshot.value = { ...snapshot.value, priorityMessageId: 'later', unreadCount: 50 };
  progress.observe(() => true);
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).not.toHaveBeenCalled();
  eligible.value = true;
  progress.observe(id => id === 'later');
  await vi.advanceTimersByTimeAsync(500);
  progress.reconnect();
  progress.observe(id => id === 'later');
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).toHaveBeenCalledExactlyOnceWith('/api/chat/activity/priority-seen', expect.objectContaining({
    body: JSON.stringify({ groupId: 'group', membershipId: 'membership', messageId: 'later' }),
  }));
  snapshot.value = { ...snapshot.value, priorityMessageId: undefined };
  progress.observe(id => id === 'first');
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).toHaveBeenLastCalledWith('/api/chat/activity/read', expect.objectContaining({
    body: JSON.stringify({ groupId: 'group', membershipId: 'membership', messageId: 'first' }),
  }));
});

it('不把后台、未加载和跨过缺口算成已读，只合并前台读到的连续消息', async () => {
  const { progress, eligible } = setup();
  progress.observe(() => true);
  eligible.value = true;
  progress.observe(id => id === 'last');
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).not.toHaveBeenCalled();
  progress.observe(id => id === 'first');
  progress.observe(id => id === 'next');
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).toHaveBeenCalledExactlyOnceWith('/api/chat/activity/read', expect.objectContaining({
    body: JSON.stringify({ groupId: 'group', membershipId: 'membership', messageId: 'last' }),
  }));
});

it('失焦取消尚未发送的确认，重新入群不会沿用旧位置', async () => {
  const { progress, snapshot, eligible } = setup();
  eligible.value = true;
  progress.observe(() => true);
  eligible.value = false;
  await vi.advanceTimersByTimeAsync(500);
  eligible.value = true;
  snapshot.value = { ...snapshot.value, membershipId: 'new' };
  progress.observe(id => id !== 'first');
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).not.toHaveBeenCalled();
});

it('本人另一端先确认后，迟到的失败不覆盖新位置', async () => {
  const { progress, snapshot, eligible } = setup();
  let fail!: () => void;
  vi.mocked(authenticatedFetch).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  eligible.value = true;
  progress.observe(id => id === 'first');
  await vi.advanceTimersByTimeAsync(200);
  snapshot.value = { ...snapshot.value, cursor: 8, unreadCount: 2, unreadMessageIds: ['next', 'last'] };
  progress.observe(id => id === 'next');
  fail();
  await vi.advanceTimersByTimeAsync(500);
  expect(progress.error.value).toBe('');
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  expect(vi.mocked(authenticatedFetch).mock.calls.at(-1)?.[1]?.body).toContain('"messageId":"next"');
});

it('断网失败后只补报新的连续阅读位置，重复观察或跨过缺口不重发', async () => {
  const { progress, snapshot, eligible } = setup();
  eligible.value = true;
  vi.mocked(authenticatedFetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
  progress.observe(id => id === 'first');
  await vi.advanceTimersByTimeAsync(500);
  expect(progress.error.value).toBeTruthy();
  snapshot.value = { ...snapshot.value, cursor: 8, unreadCount: 4, unreadMessageIds: ['first', 'next', 'last', 'new'] };
  progress.observe(id => id === 'new');
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  progress.observe(id => id === 'next');
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  expect(vi.mocked(authenticatedFetch).mock.calls.at(-1)?.[1]?.body).toContain('"messageId":"next"');
  expect(progress.error.value).toBe('');
});

it('失焦期间恢复网络，同一位置回到前台只自动补报一次，仍可手动重试', async () => {
  const { progress, eligible } = setup();
  eligible.value = true;
  vi.mocked(authenticatedFetch).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  progress.observe(() => true);
  await vi.advanceTimersByTimeAsync(500);
  eligible.value = false;
  progress.reconnect();
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  eligible.value = true;
  progress.observe(() => false);
  await vi.advanceTimersByTimeAsync(500);
  progress.reconnect();
  progress.observe(() => true);
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  expect(progress.error.value).toBeTruthy();
  await progress.retry();
  progress.reconnect();
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).toHaveBeenCalledTimes(3);
  expect(progress.error.value).toBe('');
});

it('网络先恢复、旧请求后失败时按最新可见进度补报', async () => {
  const { progress, eligible } = setup();
  eligible.value = true;
  let fail!: () => void;
  vi.mocked(authenticatedFetch).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  progress.observe(id => id === 'first');
  await vi.advanceTimersByTimeAsync(500);
  progress.reconnect();
  fail();
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  expect(progress.error.value).toBe('');
});

it.each(['membership', 'dispose', 'acknowledged', 'denied'])('恢复后不重复写入失效进度（%s）', async scenario => {
  const { progress, eligible, snapshot, scope } = setup();
  eligible.value = true;
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(new Response(null, { status: scenario === 'denied' ? 403 : 502 }));
  progress.observe(() => true);
  await vi.advanceTimersByTimeAsync(500);
  progress.reconnect();
  if (scenario === 'membership') snapshot.value = { ...snapshot.value, membershipId: 'new' };
  if (scenario === 'dispose') scope.stop();
  if (scenario === 'acknowledged') snapshot.value = { ...snapshot.value, cursor: 8, unreadCount: 0, unreadMessageIds: [] };
  await vi.advanceTimersByTimeAsync(500);
  expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  expect(Boolean(progress.error.value)).toBe(scenario === 'denied');
});
