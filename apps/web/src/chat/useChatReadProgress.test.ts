import { effectScope, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../auth/authApi';
import { useChatReadProgress } from './useChatReadProgress';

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
  const snapshot = ref({ groupId: 'group', membershipId: 'membership', cursor: 7, unreadCount: 3,
    unreadMessageIds: ['first', 'next', 'last'] });
  const eligible = ref(false);
  const scope = effectScope();
  scopes.push(scope);
  const progress = scope.run(() => useChatReadProgress(() => snapshot.value, () => eligible.value))!;
  return { eligible, scope, progress, snapshot };
}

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
