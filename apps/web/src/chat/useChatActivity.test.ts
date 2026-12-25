import { effectScope, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../auth/authApi';
import { setMultiDeviceEnabled } from '../auth/multiDevice';
import { setDesktopChatNotificationsEnabled, setDesktopChatPreviewEnabled, setHideChatPreviewOnMonitor } from '../settings/chatNotificationPreference';
import { chatNotificationText, type ChatMessagePreview } from './chatNotification';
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
  const activity = scope.run(() => useChatActivity({ desktop: undefined, playMessageSound: vi.fn(), monitorSharePending: () => false, getReadingGroup: () => null,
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
  vi.stubGlobal('localStorage', { setItem: vi.fn() });
  setDesktopChatPreviewEnabled(true);
  const playMessageSound = vi.fn();
  const { unread, snapshots } = scope.run(() => useChatActivity({ desktop, playMessageSound, monitorSharePending: () => false, getReadingGroup: () => reading.value,
    getGroupName: () => '群聊', openGroup: vi.fn() }))!;
  const responses: Array<(snapshot: Partial<UnreadSnapshot> & { preview?: ChatMessagePreview }) => void> = [];
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(resolve => {
    responses.push(snapshot => resolve(Response.json([{ groupId: 'group', membershipId: 'member', ...snapshot }])));
  }));
  try {
    hooks.mount();
    responses[0]({ cursor: 1, unreadCount: 1, lastUnreadSequence: 1, unreadMessageIds: ['old'] });
    await vi.waitFor(() => expect(unread.get('group')).toBe(1));
    expect(showChatNotice).not.toHaveBeenCalled();
    expect(playMessageSound).not.toHaveBeenCalled();
    responses[1]({ cursor: 2, unreadCount: 2, lastUnreadSequence: 2, unreadMessageIds: ['old', 'new'],
      preview: { messageId: 'new', type: 'TEXT', senderNickname: '小狼', content: '晚上开黑吗？' } });
    await vi.waitFor(() => expect(showChatNotice).toHaveBeenCalledExactlyOnceWith('group', '群聊', 2, '小狼：晚上开黑吗？', false, undefined));
    expect(snapshots.get('group')).not.toHaveProperty('preview');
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
    expect(playMessageSound).toHaveBeenCalledTimes(1);
  } finally { scope.stop(); }
});

it('不同群独立控制提醒，积压不弹窗，普通新消息不会重播旧回复', async () => {
  vi.stubGlobal('window', new EventTarget());
  setMultiDeviceEnabled(true);
  const playMessageSound = vi.fn(), showChatNotice = vi.fn(), dismissChatNotice = vi.fn();
  const desktop = { showChatNotice, dismissChatNotice, onOpenChatNotice: () => () => {} } as unknown as Window['lycanDesktop'];
  const scope = effectScope();
  const { unread, notifications } = scope.run(() => useChatActivity({ desktop, playMessageSound, monitorSharePending: () => false,
    getReadingGroup: () => null, getGroupName: id => id, openGroup: vi.fn() }))!;
  const send: Array<(result: Response) => void> = [];
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(resolve => send.push(resolve)));
  async function deliver(cursor: number, priority?: number) {
    send[cursor - 1](Response.json(['ALL', 'PRIORITY', 'MUTED'].map(mode => ({
      groupId: mode, membershipId: mode, notifications: { mode, membershipId: mode }, cursor,
      unreadCount: cursor, lastUnreadSequence: cursor, unreadMessageIds: ['first'],
      priorityMessageId: priority ? 'reply' : undefined, prioritySequence: priority,
    }))));
    await vi.waitFor(() => expect(send).toHaveLength(cursor + 1));
  }
  try {
    hooks.mount();
    await deliver(1);
    expect(showChatNotice).not.toHaveBeenCalled();
    await deliver(2);
    await deliver(3, 3);
    await deliver(4, 3);
    expect(showChatNotice.mock.calls.map(call => [call[0], call[5]])).toEqual([
      ['ALL', undefined], ['ALL', 'reply'], ['PRIORITY', 'reply'], ['ALL', undefined],
    ]);
    expect(playMessageSound).toHaveBeenCalledTimes(4);
    expect([...unread.values()]).toEqual([4, 4, 4]);
    send[4](Response.json([{ groupId: 'PRIORITY', membershipId: 'PRIORITY', cursor: 4,
      notifications: { membershipId: 'PRIORITY', mode: 'MUTED' } }]));
    await vi.waitFor(() => expect(notifications.get('PRIORITY')?.mode).toBe('MUTED'));
    expect(dismissChatNotice).toHaveBeenCalledWith('PRIORITY');
    expect(unread.get('PRIORITY')).toBe(4);
    expect(notifications.has('ALL')).toBe(false);
  } finally { scope.stop(); }
});

it('只提醒没在读的群，关闭桌面通知后未读数继续累加且不响', async () => {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', { setItem: vi.fn() });
  const playMessageSound = vi.fn(), showChatNotice = vi.fn();
  const desktop = { showChatNotice, dismissChatNotice: vi.fn(), onOpenChatNotice: () => () => {} } as unknown as Window['lycanDesktop'];
  const scope = effectScope();
  const { unread } = scope.run(() => useChatActivity({ desktop, playMessageSound, monitorSharePending: () => false,
    getReadingGroup: () => 'a', getGroupName: id => id, openGroup: vi.fn() }))!;
  const response = (cursor: number) => Response.json(['a', 'b'].map(groupId => ({ groupId, cursor, newMessages: 1 })));
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(1)).mockReturnValue(new Promise(() => {}));
  try {
    hooks.mount();
    await vi.waitFor(() => expect(unread.get('b')).toBe(1));
    expect(unread.has('a')).toBe(false);
    expect(playMessageSound).toHaveBeenCalledOnce();
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(response(2));
    setDesktopChatNotificationsEnabled(false);
    await vi.waitFor(() => expect(unread.get('b')).toBe(2));
    expect(playMessageSound).toHaveBeenCalledOnce();
    expect(showChatNotice).toHaveBeenCalledOnce();
  } finally { scope.stop(); setDesktopChatNotificationsEnabled(true); }
});

it('确认整屏立即收起旧提醒，换源间隙收到的在途正文不传入桌面，结束后恢复', async () => {
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('localStorage', { setItem: vi.fn() });
  setDesktopChatPreviewEnabled(true);
  const pending = ref(false);
  const showChatNotice = vi.fn(), dismissChatNotice = vi.fn();
  const desktop = { showChatNotice, dismissChatNotice, onOpenChatNotice: () => () => {} } as unknown as Window['lycanDesktop'];
  const scope = effectScope();
  const playMessageSound = vi.fn();
  scope.run(() => useChatActivity({ desktop, playMessageSound, monitorSharePending: () => pending.value,
    getReadingGroup: () => null, getGroupName: () => '群聊', openGroup: vi.fn() }));
  const messages: Array<() => void> = [];
  vi.mocked(authenticatedFetch).mockImplementation(() => new Promise(resolve => {
    messages.push(() => resolve(Response.json([{ groupId: 'group', cursor: messages.length, newMessages: 1,
      preview: { messageId: 'new', type: 'TEXT', senderNickname: '小狼', content: '消息' } }])));
  }));
  try {
    hooks.mount();
    setHideChatPreviewOnMonitor(true);
    dismissChatNotice.mockClear();
    pending.value = true;
    expect(dismissChatNotice).toHaveBeenCalledWith(null);
    messages[0]();
    await vi.waitFor(() => expect(showChatNotice).toHaveBeenCalledWith('group', '群聊', 1, undefined, true, undefined));
    expect(playMessageSound).toHaveBeenCalledOnce();
    pending.value = false;
    messages[1]();
    await vi.waitFor(() => expect(showChatNotice).toHaveBeenLastCalledWith('group', '群聊', 2, '小狼：消息', true, undefined));
  } finally { scope.stop(); setHideChatPreviewOnMonitor(false); }
});

it('通知摘要只展示一行，按字符截短，旧服务和不完整附件仅显示数量', () => {
  const base = { messageId: 'new', senderNickname: '小狼' };
  expect(chatNotificationText()).toBeUndefined();
  expect(chatNotificationText({ ...base, type: 'STICKER', content: 'laugh' })).toBe('小狼：[大笑]');
  expect(chatNotificationText({ ...base, type: 'STICKER', content: 'ok' })).toBe('小狼：[收到]');
  expect(chatNotificationText({ ...base, type: 'STICKER', content: 'tears' })).toBe('小狼：[流泪]');
  expect(chatNotificationText({ ...base, type: 'STICKER', content: 'sad' })).toBe('小狼：[委屈]');
  expect(chatNotificationText({ ...base, type: 'STICKER', content: 'cheer' })).toBe('小狼：[庆祝]');
  expect(chatNotificationText({ ...base, type: 'STICKER', content: 'missing' })).toBe('小狼：[未知贴纸]');
  expect(chatNotificationText({ ...base, type: 'FILE' })).toBeUndefined();
  expect(chatNotificationText({ ...base, type: 'IMAGE', content: '看\n这里' })).toBe('小狼：[图片] 看 这里');
  expect(chatNotificationText({ ...base, type: 'IMAGE' })).toBe('小狼：[图片]');
  expect(chatNotificationText({ ...base, type: 'FILE', fileName: '游戏.MP4' })).toBe('小狼：[视频]');
  expect(chatNotificationText({ ...base, type: 'FILE', fileName: '游戏.zip' })).toBe('小狼：[文件] 游戏.zip');
  expect(chatNotificationText({ ...base, type: 'TEXT', content: '🐺'.repeat(121) })).toBe('小狼：' + '🐺'.repeat(119) + '…');
});
