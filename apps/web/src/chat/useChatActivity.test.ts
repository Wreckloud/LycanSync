import { effectScope, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../auth/authApi';
import { setMultiDeviceEnabled } from '../auth/multiDevice';
import { useChatActivity, type UnreadSnapshot } from './useChatActivity';

const hooks = vi.hoisted(() => ({ mount: () => {} }));
vi.mock('vue', async original => ({ ...await original<typeof import('vue')>(),
  onMounted: (callback: () => void) => { hooks.mount = callback; },
}));
vi.mock('../auth/authApi', () => ({ authenticatedFetch: vi.fn() }));
afterEach(() => { setMultiDeviceEnabled(false); vi.unstubAllGlobals(); vi.resetAllMocks(); });

it('首份未读快照返回前已撤群，迟到的响应不重新显示旧提醒', async () => {
  vi.stubGlobal('window', new EventTarget());
  setMultiDeviceEnabled(true);
  const scope = effectScope();
  const activity = scope.run(() => useChatActivity({ desktop: undefined, getReadingGroup: () => null,
    getGroupName: () => undefined, openGroup: vi.fn() }))!;
  let finish!: (response: Response) => void;
  vi.mocked(authenticatedFetch).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockReturnValue(new Promise(() => {}));
  try {
    hooks.mount();
    activity.forgetGroup('lost');
    activity.forgetGroup('another');
    finish(Response.json([{ groupId: 'lost', membershipId: 'gone', cursor: 1, unreadCount: 1, unreadMessageIds: ['old'] }]));
    await vi.waitFor(() => expect(authenticatedFetch).toHaveBeenCalledTimes(2));
    expect(activity.snapshots.has('lost')).toBe(false);
    expect(activity.unread.has('lost')).toBe(false);
  } finally { scope.stop(); }
});

it('按最新快照覆盖计数，另一端读过后清理提醒并忽略迟到响应', async () => {
  const windowEvents = new EventTarget();
  vi.stubGlobal('window', windowEvents);
  setMultiDeviceEnabled(true);
  const showChatNotice = vi.fn(), dismissChatNotice = vi.fn();
  const desktop = { showChatNotice, dismissChatNotice, onOpenChatNotice: () => () => {} } as unknown as Window['lycanDesktop'];
  const reading = ref<string | null>(null);
  const scope = effectScope();
  const { unread } = scope.run(() => useChatActivity({ desktop, getReadingGroup: () => reading.value,
    getGroupName: () => '群聊', openGroup: vi.fn() }))!;
  const responses: Array<(snapshot: Partial<UnreadSnapshot>) => void> = [];
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(resolve => {
    responses.push(snapshot => resolve(Response.json([{ groupId: 'group', membershipId: 'member', ...snapshot }])));
  }));
  try {
    hooks.mount();
    responses[0]({ cursor: 1, unreadCount: 1, lastUnreadSequence: 1, unreadMessageIds: ['old'] });
    await vi.waitFor(() => expect(unread.get('group')).toBe(1));
    expect(showChatNotice).not.toHaveBeenCalled();
    responses[1]({ cursor: 2, unreadCount: 2, lastUnreadSequence: 2, unreadMessageIds: ['old', 'new'] });
    await vi.waitFor(() => expect(showChatNotice).toHaveBeenCalledExactlyOnceWith('group', '群聊', 2));
    reading.value = 'group';
    expect(unread.get('group')).toBe(2);
    responses[2]({ cursor: 2 });
    await vi.waitFor(() => expect(responses).toHaveLength(4));
    expect(unread.get('group')).toBe(2);
    windowEvents.dispatchEvent(new Event('online'));
    responses[4]({ cursor: 4, unreadCount: 0, unreadMessageIds: [] });
    await vi.waitFor(() => expect(dismissChatNotice).toHaveBeenCalledWith('group'));
    responses[3]({ cursor: 3, unreadCount: 1, lastUnreadSequence: 2, unreadMessageIds: ['new'] });
    responses[5]({ cursor: 3, unreadCount: 1, lastUnreadSequence: 2, unreadMessageIds: ['new'] });
    await vi.waitFor(() => expect(responses).toHaveLength(7));
    expect(unread.has('group')).toBe(false);
    expect(showChatNotice).toHaveBeenCalledTimes(1);
  } finally { scope.stop(); }
});
