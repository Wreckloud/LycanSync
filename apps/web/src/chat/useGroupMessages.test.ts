import { effectScope, ref, watch } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../auth/authApi';
import { setMultiDeviceEnabled } from '../auth/multiDevice';
import type { AccountCache } from '../cache/localCache';
import { fileStates, findChatSenders, findMessages, type ChatMessage, type ChatMessagePage } from './chatApi';
import { useGroupMessagePrefetch, useGroupMessages } from './useGroupMessages';

vi.mock('./chatApi', async importOriginal => ({ ...await importOriginal<typeof import('./chatApi')>(),
  findMessages: vi.fn(), findChatSenders: vi.fn(), fileStates: vi.fn() }));
const scopes: ReturnType<typeof effectScope>[] = [];
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.stop());
  setMultiDeviceEnabled(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function message(id: string): ChatMessage {
  return { id, senderUserId: 'friend', senderNickname: '朋友', type: 'TEXT', content: id,
    createdAt: '2026-11-11T12:00:00Z', attachment: null };
}

function setup(getMembers?: () => Map<string, { avatar: string }>) {
  vi.stubGlobal('document', { visibilityState: 'visible' });
  const scope = effectScope(); scopes.push(scope);
  const cache: AccountCache = { revision: 0, peekMessages: vi.fn().mockReturnValue(null), read: vi.fn().mockResolvedValue(null), write: vi.fn(),
    discard: vi.fn(), revokeGroup: vi.fn(), allowGroups: vi.fn(), dispose: vi.fn() };
  const scroll: Parameters<typeof useGroupMessages>[0]['scroll'] = {
    list: ref({} as HTMLElement), atBottom: ref(false), followingScroll: ref(false), unreadMessageIds: ref<string[]>([]),
    scrollToBottom: vi.fn().mockResolvedValue(undefined), updateReadMessages: vi.fn(),
    preserveHistoryPosition: vi.fn(() => vi.fn()), finishHistoryLoad: vi.fn(),
    resetReadingPosition: vi.fn(() => { scroll.unreadMessageIds.value = []; }),
  };
  const initialLoad = vi.fn();
  const accessLost = vi.fn();
  const prefetch = scope.run(() => useGroupMessagePrefetch(cache))!;
  const messages = scope.run(() => useGroupMessages({ getGroupId: () => 'group', getUserId: () => 'self',
    cache, scroll, getMembers, takePrefetch: prefetch.take, onInitialLoad: initialLoad, onGroupAccessLost: accessLost }))!;
  return { scope, cache, scroll, messages, initialLoad, accessLost, prefetch };
}

it('只收到修改时更新原位置、引用和缓存，迟到的旧版本不会覆盖修改或复活已删除消息', async () => {
  const f = setup();
  const source = message('x');
  const reply = { ...message('y'), replyTo: { id: source.id, available: true, senderNickname: '朋友',
    type: source.type, preview: 'x', fileName: null } };
  const updated = { ...source, editSequence: 8, editedAt: '2026-11-11T12:05:00Z', content: '北门' };
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [source, reply], hasMore: false, editCursor: 0 })
    .mockResolvedValueOnce({ messages: [], hasMore: false, editCursor: 8, editedMessages: [updated] });
  await f.messages.refresh();
  await f.messages.refresh();
  expect(vi.mocked(findMessages).mock.calls.at(-1)?.[5]).toBe(0);
  f.messages.applyEdits([{ ...source, editSequence: 7, editedAt: updated.editedAt }]);
  expect(f.messages.messages.value.map(row => row.content)).toEqual(['北门', 'y']);
  expect(f.messages.messages.value[1].replyTo).toMatchObject({ preview: '北门', editedAt: updated.editedAt });
  // 修改回复的回执在原消息更新后才到，正文应该生效，引用不能退回旧内容。
  f.messages.applyEdits([{ ...reply, content: '北门见', editSequence: 6, editedAt: '2026-11-11T12:04:00Z' }]);
  expect(f.messages.messages.value[1]).toMatchObject({ content: '北门见', replyTo: { preview: '北门', editSequence: 8 } });
  expect(f.scroll.unreadMessageIds.value).toEqual([]);
  f.messages.applyDeletions(['x']);
  f.messages.applyEdits([updated]);
  expect(f.messages.messages.value[0]).toMatchObject({ content: '', deleted: true });
  expect(f.messages.messages.value[1].replyTo?.available).toBe(false);
  f.scope.stop();
  expect(f.cache.write).toHaveBeenCalledWith('messages', 'group', expect.objectContaining({ editCursor: 8 }));
});

it.each([[400, 'INVALID_REQUEST'], [403, 'ACCESS_DENIED'], [404, 'GROUP_NOT_FOUND']] as const)(
  '刷新确认不可用（%s）后，取消历史并阻止迟到历史恢复内容', async (status, code) => {
  const f = setup();
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('base')], hasMore: true });
  await f.messages.refresh();
  let finish!: (page: ChatMessagePage) => void;
  vi.mocked(findMessages).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const history = f.messages.loadOlder();
  const signal = vi.mocked(findMessages).mock.calls.at(-1)![2]!;
  f.scroll.unreadMessageIds.value = ['unread'];
  vi.mocked(findMessages).mockRejectedValueOnce(new ApiRequestError(status, code, '无法读取群聊'));
  await f.messages.refresh();
  expect(signal.aborted).toBe(true);
  expect(f.messages.loadingOlder.value).toBe(false);
  expect(f.messages.hasMore.value).toBe(false);
  expect(f.scroll.unreadMessageIds.value).toEqual([]);
  finish({ messages: [message('late-history')], hasMore: true });
  await history;
  expect(f.messages.messages.value).toEqual([]);
  expect(f.messages.initialLoaded.value).toBe(false);
  expect(f.messages.pollError.value).toBe('无法读取群聊');
  if (status === 400) expect(f.accessLost).not.toHaveBeenCalled();
  else expect(f.accessLost).toHaveBeenCalledExactlyOnceWith('group');
});

it.each([new Error('连接中断'), new ApiRequestError(404, 'UNKNOWN_ERROR', '代理暂时找不到接口')])(
  '未确认失去群权限时保留消息和历史，重试继续使用游标（$message）', async error => {
  const f = setup();
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('base')], hasMore: true });
  await f.messages.refresh();
  let finish!: (page: ChatMessagePage) => void;
  vi.mocked(findMessages).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const history = f.messages.loadOlder();
  const signal = vi.mocked(findMessages).mock.calls.at(-1)![2]!;
  vi.mocked(findMessages).mockRejectedValueOnce(error);
  await f.messages.refresh();
  expect(signal.aborted).toBe(false);
  expect(f.messages.messages.value.map(item => item.id)).toEqual(['base']);
  finish({ messages: [message('older')], hasMore: false }); await history;
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('new')], hasMore: false });
  await f.messages.refresh();
  expect(vi.mocked(findMessages).mock.calls.at(-1)![1]).toEqual({ afterMessageId: 'base' });
  expect(f.messages.messages.value.map(item => item.id)).toEqual(['older', 'base', 'new']);
  expect(f.accessLost).not.toHaveBeenCalled();
});

it('断网提示可读，重连后即使没有新消息也立即核对并清除提示', async () => {
  const { messages } = setup();
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('base')], hasMore: false })
    .mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce({ messages: [], hasMore: false });
  await messages.refresh();
  await messages.refresh(true);
  expect(messages.pollError.value).toBe('暂时无法同步群聊消息。');
  await messages.retryRefresh();
  expect(vi.mocked(findMessages).mock.calls.at(-1)?.[3]).toBe(false);
  expect(messages.pollError.value).toBe('');
  expect(messages.messages.value.map(item => item.id)).toEqual(['base']);
});

it('翻历史确认失去群权限后，迟到的正常轮询不会恢复当前消息', async () => {
  const f = setup();
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('base')], hasMore: true });
  await f.messages.refresh();
  let finish!: (page: ChatMessagePage) => void;
  vi.mocked(findMessages).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const poll = f.messages.refresh(true);
  const signal = vi.mocked(findMessages).mock.calls.at(-1)![2]!;
  vi.mocked(findMessages).mockRejectedValueOnce(new ApiRequestError(404, 'GROUP_NOT_FOUND', '已离开群组'));
  await f.messages.loadOlder();
  expect(f.accessLost).toHaveBeenCalledExactlyOnceWith('group');
  expect(signal.aborted).toBe(true);
  finish({ messages: [message('late-poll')], hasMore: false });
  await poll;
  expect(f.messages.messages.value).toEqual([]);
});

it('文件状态确认撤群后中止轮询，重连和迟到响应不再恢复原群消息', async () => {
  const f = setup();
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [{ ...message('pending'), type: 'FILE',
    attachment: { id: 'file', byteSize: 5, contentType: '', transferStatus: 'PENDING' } }], hasMore: false });
  await f.messages.refresh();
  let finish!: (page: ChatMessagePage) => void;
  vi.mocked(findMessages).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  vi.mocked(fileStates).mockRejectedValueOnce(new ApiRequestError(404, 'GROUP_NOT_FOUND', '已离群'));
  const polling = f.messages.pollMessages();
  await Promise.resolve();
  finish({ messages: [message('late')], hasMore: false });
  await polling;
  expect(f.accessLost).toHaveBeenCalledExactlyOnceWith('group');
  f.messages.refreshOnReconnect();
  expect(findMessages).toHaveBeenCalledTimes(2);
  expect(f.messages.messages.value).toEqual([]);
});

it('已切走的聊天忽略迟到的权限失败', async () => {
  const f = setup();
  let fail!: (error: Error) => void;
  vi.mocked(findMessages).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  const reading = f.messages.refresh();
  await vi.waitFor(() => expect(findMessages).toHaveBeenCalledOnce());
  f.scope.stop();
  fail(new ApiRequestError(404, 'GROUP_NOT_FOUND', '已离开群组'));
  await reading;
  expect(f.accessLost).not.toHaveBeenCalled();
});

it('快照只存文字和附件元数据，旧服务端的历史头像不再跨登录恢复', async () => {
  const first = setup();
  const page = ['old', 'old', 'new', 'new', ''].map((senderAvatar, i) => ({ ...message(String(i)), senderAvatar }));
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: page, hasMore: false });
  await first.messages.refresh();
  first.scope.stop();
  const snapshot = JSON.parse(JSON.stringify(vi.mocked(first.cache.write).mock.calls[0][2]));
  expect(snapshot.messages).toEqual(page.map(row => message(row.id)));
  const second = setup();
  vi.mocked(second.cache.peekMessages!).mockReturnValue(snapshot);
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [], hasMore: false });
  const refresh = second.messages.refresh();
  expect(second.messages.messages.value).toEqual(snapshot.messages);
  await refresh;
});

it('旧快照内嵌头像和引用不再渲染，新快照淘汰旧消息后仍能独立恢复最近页', async () => {
  const first = setup();
  const page = Array.from({ length: 501 }, (_, i) => ({ ...message(String(i)), senderAvatar: 'avatar' }));
  vi.mocked(first.cache.read).mockResolvedValueOnce({ messages: page.slice(0, 500), hasMore: false });
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: page.slice(500), hasMore: false });
  await first.messages.refresh();
  first.scope.stop();
  const snapshot = JSON.parse(JSON.stringify(vi.mocked(first.cache.write).mock.calls[0][2]));
  expect(snapshot.messages).toHaveLength(500);
  expect(snapshot.messages[0]).toEqual(message('1'));
  expect(snapshot.messages.at(-1)).toEqual(message('500'));
  const second = setup();
  vi.mocked(second.cache.read).mockResolvedValueOnce(snapshot);
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [], hasMore: false });
  await second.messages.refresh();
  expect(second.messages.messages.value).toEqual(page.slice(-30).map(row => message(row.id)));
});

it.each([-1, 0, 1, 2])('拒绝越界或跨发送者的头像引用 %i，从服务端读取最近页', async avatarFrom => {
  const f = setup();
  vi.mocked(f.cache.read).mockResolvedValueOnce({ messages: [
    { ...message('first'), senderAvatar: 'private' }, { ...message('second'), senderUserId: 'other', avatarFrom },
  ], hasMore: false });
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('fresh')], hasMore: false });
  await f.messages.refresh();
  expect(f.cache.discard).toHaveBeenCalledWith('messages', 'group');
  expect(f.messages.messages.value).toEqual([message('fresh')]);
});

it('切群只恢复最近一页，并从第一条可见消息向前读取历史', async () => {
  const f = setup();
  const cached = Array.from({ length: 500 }, (_, index) => message('cached-' + index));
  vi.mocked(f.cache.read).mockResolvedValueOnce({ messages: cached, hasMore: false, deletionCursor: 42 });
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [], hasMore: false, deletionCursor: 42 });
  await f.messages.refresh();
  expect(f.messages.messages.value).toEqual(cached.slice(-30));
  expect(f.messages.hasMore.value).toBe(true);
  expect(findMessages).toHaveBeenLastCalledWith('group', { afterMessageId: 'cached-499' }, expect.any(AbortSignal), false, 42, 0);

  vi.mocked(findMessages).mockResolvedValueOnce({ messages: cached.slice(-60, -30), hasMore: true });
  await f.messages.loadOlder();
  expect(vi.mocked(findMessages).mock.calls.at(-1)?.[1]).toEqual({ beforeMessageId: 'cached-470' });
  expect(f.messages.messages.value).toEqual(cached.slice(-60));
  expect(f.scroll.preserveHistoryPosition).toHaveBeenCalledOnce();
  f.scope.stop();
  expect(f.cache.write).toHaveBeenLastCalledWith('messages', 'group', { messages: cached, hasMore: false, deletionCursor: 42 });
});

it('恢复一页后，空轮询和切群保留完整的 500 条快照', async () => {
  const f = setup();
  const cached = Array.from({ length: 500 }, (_, index) => message('cached-' + index));
  vi.mocked(f.cache.read).mockResolvedValueOnce({ messages: cached, hasMore: false, deletionCursor: 42 });
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [], hasMore: false, deletionCursor: 42 });
  await f.messages.refresh();
  expect(f.messages.messages.value).toEqual(cached.slice(-30));
  f.scope.stop();
  expect(f.cache.write).toHaveBeenLastCalledWith('messages', 'group', { messages: cached, hasMore: false, deletionCursor: 42 });
});

it('切回刚访问的群时同步回显最近一页，再用同一快照校对服务端', async () => {
  const f = setup();
  const cached = Array.from({ length: 500 }, (_, index) => message('cached-' + index));
  vi.mocked(f.cache.peekMessages!).mockReturnValue({ messages: cached, hasMore: false, deletionCursor: 42 });
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [], hasMore: false, deletionCursor: 42 });
  const refreshing = f.messages.refresh();
  expect(f.messages.messages.value).toEqual(cached.slice(-30));
  expect(f.cache.read).not.toHaveBeenCalled();
  await refreshing;
  f.scope.stop();
  expect(f.cache.write).toHaveBeenLastCalledWith('messages', 'group', { messages: cached, hasMore: false, deletionCursor: 42 });
});

it('未展示的历史也应用删除记录，新增已确认消息后仍只保存最近 500 条', async () => {
  const f = setup();
  const cached = Array.from({ length: 500 }, (_, index) => message('cached-' + index));
  cached[3].replyTo = { id: 'cached-2', available: true, senderNickname: '朋友', type: 'TEXT', preview: 'cached-2', fileName: null };
  vi.mocked(f.cache.read).mockResolvedValueOnce({ messages: cached, hasMore: false, deletionCursor: 42 });
  const newest = message('newest');
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [newest], hasMore: false, deletionCursor: 43, deletedMessageIds: ['cached-2'] });
  await f.messages.refresh();
  f.messages.appendMessages([message('unconfirmed')]);
  f.scope.stop();
  expect(f.cache.write).toHaveBeenLastCalledWith('messages', 'group', {
    messages: [cached[1], { ...cached[2], content: '', deleted: true, replyTo: null },
      { ...cached[3], replyTo: { id: 'cached-2', available: false, senderNickname: null, type: null, preview: null, fileName: null } },
      ...cached.slice(4), newest],
    hasMore: true, deletionCursor: 43,
  });
});

it('过期缓存换到最近页时取消旧历史，保留本机发送回执', async () => {
  const f = setup();
  vi.mocked(f.cache.read).mockResolvedValueOnce({ messages: [message('cached')], hasMore: true });
  vi.mocked(findMessages).mockRejectedValueOnce(new Error('连接中断'));
  await f.messages.refresh();
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('older')], hasMore: true });
  await f.messages.loadOlder();
  let finishHistory!: (page: ChatMessagePage) => void;
  vi.mocked(findMessages).mockReturnValueOnce(new Promise(resolve => { finishHistory = resolve; }));
  const history = f.messages.loadOlder();
  const historySignal = vi.mocked(findMessages).mock.calls.at(-1)![2]!;
  const sent = { ...message('local-sent'), senderUserId: 'self' };
  f.messages.appendMessages([sent]);
  const recent = Array.from({ length: 30 }, (_, index) => message('recent-' + index));
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: recent, hasMore: false })
    .mockResolvedValueOnce({ messages: recent, hasMore: true });
  await f.messages.refresh();
  finishHistory({ messages: [message('late-older')], hasMore: true });
  await history;
  expect(historySignal.aborted).toBe(true);
  expect(f.messages.messages.value).toEqual([...recent, sent]);
  expect(f.messages.hasMore.value).toBe(true);
});

it('多端从缓存逐页补齐 65 条，读过的内容仍下载，另行补回删除记录', async () => {
  setMultiDeviceEnabled(true);
  const f = setup();
  vi.mocked(f.cache.read).mockResolvedValueOnce({ messages: [message('base')], hasMore: false, deletionCursor: 2 });
  const offline = Array.from({ length: 65 }, (_, i) => message(String(i + 1)));
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: offline.slice(0, 31), hasMore: false, deletionCursor: 2 })
    .mockResolvedValueOnce({ messages: offline.slice(31, 62), hasMore: false, deletionCursor: 50, deletedMessageIds: ['17'] })
    .mockResolvedValueOnce({ messages: offline.slice(62), hasMore: false, deletionCursor: 50 });
  for (let i = 0; i < 3; i++) await f.messages.refresh();
  expect(vi.mocked(findMessages).mock.calls.map(call => call[1]?.afterMessageId)).toEqual(['base', '31', '62']);
  expect(f.messages.messages.value.map(item => item.id)).toEqual(['base', ...offline.map(item => item.id)]);
  expect(f.messages.messages.value[17]).toMatchObject({ deleted: true, content: '' });
  expect(f.scroll.unreadMessageIds.value).toEqual([]);
});

it('快速隐藏再显示后重新挂起详情等待，不被上次激活节流挡住', () => {
  const f = setup();
  vi.mocked(f.cache.peekMessages!).mockReturnValue({ messages: [message('base')], hasMore: false });
  vi.mocked(findMessages).mockReturnValueOnce(new Promise(() => {})).mockReturnValueOnce(new Promise(() => {}));
  f.messages.refreshOnActivation();
  vi.stubGlobal('document', { visibilityState: 'hidden' });
  f.messages.handleVisibilityChange();
  vi.stubGlobal('document', { visibilityState: 'visible' });
  f.messages.handleVisibilityChange();
  expect(vi.mocked(findMessages).mock.calls.map(call => call[2]?.aborted)).toEqual([true, false]);
});

it('已有游标的空响应不更新消息列表，保留本机回执且不推进查询游标', async () => {
  const f = setup();
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('base')], hasMore: true });
  await f.messages.refresh();
  f.messages.appendMessages([{ ...message('local-sent'), senderUserId: 'self' }]);
  const current = f.messages.messages.value;
  const changed = vi.fn();
  const stopWatching = watch(f.messages.messages, changed, { flush: 'sync' });
  try {
    vi.mocked(findMessages).mockResolvedValue({ messages: [], hasMore: false });
    for (let index = 0; index < 10; index++) await f.messages.refresh(true);
    expect(changed).toHaveBeenCalledTimes(0);
    expect(f.messages.messages.value).toBe(current);
    expect(current.map(item => item.id)).toEqual(['base', 'local-sent']);
    expect(f.messages.hasMore.value).toBe(true);
    expect(vi.mocked(findMessages).mock.calls.at(-1)![1]).toEqual({ afterMessageId: 'base' });
  } finally { stopWatching(); }
});

it('非空快照仍按服务端顺序补齐本机回执之前的消息，并去重游标前消息', async () => {
  const f = setup();
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('base')], hasMore: false });
  await f.messages.refresh();
  const sent = { ...message('local-sent'), senderUserId: 'self' };
  f.messages.appendMessages([sent]);
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('base'), message('between'), sent], hasMore: false });
  await f.messages.refresh();
  expect(f.messages.messages.value.map(item => item.id)).toEqual(['base', 'between', 'local-sent']);
  expect(f.scroll.unreadMessageIds.value).toEqual(['between']);
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [], hasMore: false });
  await f.messages.refresh();
  expect(vi.mocked(findMessages).mock.calls.at(-1)![1]).toEqual({ afterMessageId: 'local-sent' });
});

it('系统记录随消息游标推进，但不会计入未读', async () => {
  const f = setup();
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('base')], hasMore: false });
  await f.messages.refresh();
  const notices: ChatMessage[] = [
    { ...message('joined'), type: 'MEMBER_JOINED' }, { ...message('renamed'), type: 'GROUP_RENAMED' },
    { ...message('owner'), type: 'OWNER_CHANGED' }, { ...message('profile'), type: 'GROUP_EDITED' },
  ];
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [...notices, message('unread')], hasMore: false });
  await f.messages.refresh();
  expect(f.messages.messages.value.map(item => item.id)).toEqual(['base', 'joined', 'renamed', 'owner', 'profile', 'unread']);
  expect(f.scroll.unreadMessageIds.value).toEqual(['unread']);
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [{ ...message('last'), type: 'MEMBER_JOINED' }], hasMore: false });
  await f.messages.refresh();
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [], hasMore: false });
  await f.messages.refresh();
  expect(vi.mocked(findMessages).mock.calls.at(-1)![1]).toEqual({ afterMessageId: 'last' });
  expect(f.scroll.unreadMessageIds.value).toEqual(['unread']);
});

it('复用成员，退群后只查一次，换图和注销覆盖同一人的全部历史，迟到页不能恢复头像', async () => {
  vi.useFakeTimers();
  const members = ref(new Map([['friend', { avatar: 'member' }]]));
  const f = setup(() => members.value);
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('1'), message('2')], hasMore: true, senderProfiles: true });
  await f.messages.refresh();
  await vi.advanceTimersByTimeAsync(100);
  expect(findChatSenders).not.toHaveBeenCalled();
  const sender = { userId: 'friend', version: '1', deletedAt: null, avatar: 'old' };
  vi.mocked(findChatSenders).mockResolvedValueOnce([sender])
    .mockResolvedValueOnce([{ ...sender, version: '2', avatar: 'new' }])
    .mockResolvedValueOnce([{ ...sender, version: 'default', avatar: null, deletedAt: '2026-12-24T00:00:00Z' }]);
  members.value = new Map();
  await vi.advanceTimersByTimeAsync(100);
  expect(findChatSenders).toHaveBeenCalledTimes(1);
  expect(f.messages.senderProfiles.get('friend')?.avatar).toBe('old');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(vi.mocked(findChatSenders).mock.calls[1].slice(0, 3)).toEqual(['group', ['friend'], ['1']]);
  expect(f.messages.senderProfiles.get('friend')?.avatar).toBe('new');
  await vi.advanceTimersByTimeAsync(60_000);
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [{ ...message('0'), senderAvatar: 'old' }], hasMore: false });
  await f.messages.loadOlder();
  expect(f.messages.messages.value).toHaveLength(3);
  expect(f.messages.messages.value.every(row => row.senderDeletedAt && !row.senderAvatar)).toBe(true);
});

it('成员名单后到或切群时放弃头像请求，即使服务端晚回也不写入', async () => {
  vi.useFakeTimers();
  const members = ref(new Map<string, { avatar: string }>());
  const f = setup(() => members.value);
  let finish!: () => void;
  vi.mocked(findChatSenders).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve([{ userId: 'friend', version: '1', avatar: 'stale', deletedAt: null }]);
  }));
  vi.mocked(findMessages).mockResolvedValueOnce({ messages: [message('1')], hasMore: false, senderProfiles: true });
  await f.messages.refresh();
  await vi.advanceTimersByTimeAsync(100);
  members.value = new Map([['friend', { avatar: 'current' }]]);
  await vi.advanceTimersByTimeAsync(1);
  expect(vi.mocked(findChatSenders).mock.calls[0][3].aborted).toBe(true);
  f.scope.stop();
  finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.messages.senderProfiles.size).toBe(0);
});

function ordered(sequenceNumber: number, changeSequence = sequenceNumber): ChatMessage {
  return { ...message(String(sequenceNumber)), sequenceNumber, changeSequence };
}

function changes(fromSequence: number | null, syncCursor: number, rows: ChatMessage[], moreChanges = false): ChatMessagePage {
  return { membershipId: 'epoch', fromSequence, syncCursor, messages: rows, hasMore: true, moreChanges };
}

it('离线后立即连续补三页，忽略抢先回执的位置，删除和编辑按版本合并', async () => {
  const f = setup();
  const start = ordered(1);
  const reply = { ...ordered(2), replyTo: { id: '1', available: true, senderNickname: '朋友',
    type: start.type, preview: '1', fileName: null } };
  vi.mocked(findMessages).mockResolvedValueOnce(changes(null, 2, [start, reply]))
    .mockResolvedValueOnce(changes(2, 32, Array.from({ length: 30 }, (_, i) => ordered(i + 3)), true))
    .mockResolvedValueOnce(changes(32, 62, Array.from({ length: 30 }, (_, i) => ordered(i + 33)), true))
    .mockResolvedValueOnce(changes(62, 65, [{ ...ordered(1, 63), deleted: true, content: '' },
      { ...ordered(3, 64), content: '改后', editSequence: 64 }, ordered(65)]));
  await f.messages.refresh();
  f.messages.appendMessages([ordered(65), ordered(65)]);
  await f.messages.refresh();
  expect(vi.mocked(findMessages).mock.calls.slice(1).map(call => call[1])).toEqual([2, 32, 62].map(syncCursor => ({ membershipId: 'epoch', syncCursor })));
  expect(f.messages.messages.value.map(row => row.sequenceNumber)).toEqual([...Array.from({ length: 62 }, (_, i) => i + 1), 65]);
  expect(f.messages.messages.value[1].replyTo?.available).toBe(false);
  expect(f.messages.preserveNewerReply(reply, f.messages.messages.value[1]).replyTo?.available).toBe(false);
  expect(f.messages.preserveNewerReply(ordered(3), f.messages.messages.value[2]).content).toBe('改后');
  expect(f.messages.synchronized.value).toBe(true);
  f.scope.stop();
  expect(vi.mocked(f.cache.write).mock.calls[0][2]).toMatchObject({ progress: { membershipId: 'epoch', syncCursor: 65 } });
});

it('附件登记后继续聊天，交付只替换原位，迟到的状态响应不会覆盖新版', async () => {
  const f = setup();
  const file = { id: 'file', byteSize: 5, contentType: 'text/plain' };
  const pending = { ...ordered(1), type: 'FILE' as const, attachment: { ...file, transferStatus: 'PENDING' as const } };
  const ready = { ...pending, changeSequence: 3, attachment: file };
  let finish!: (messages: ChatMessage[]) => void;
  vi.mocked(fileStates).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.mocked(findMessages).mockResolvedValueOnce(changes(null, 1, [pending]))
    .mockResolvedValueOnce(changes(1, 2, [ordered(2)]))
    .mockResolvedValueOnce(changes(2, 3, [ready]));
  await f.messages.refresh();
  await f.messages.refresh();
  await f.messages.refresh();
  finish([pending]);
  await Promise.resolve();
  expect(f.messages.messages.value).toEqual([ready, ordered(2)]);
});

it('按下时预取，点击后只接管一次，成员关系确认前不显示缓存', async () => {
  const f = setup();
  vi.mocked(f.cache.peekMessages!).mockReturnValue({ messages: [ordered(1)], hasMore: false,
    progress: { membershipId: 'epoch', syncCursor: 1 } });
  let resolve!: (page: ChatMessagePage) => void;
  vi.mocked(findMessages).mockReturnValueOnce(new Promise(done => { resolve = done; }));
  f.prefetch.prepare('group');
  expect(findMessages).toHaveBeenCalledWith('group', { membershipId: 'epoch', syncCursor: 1 }, expect.any(AbortSignal));
  const reading = f.messages.refresh();
  f.prefetch.cancel();
  expect(f.messages.messages.value).toEqual([]);
  expect(vi.mocked(findMessages).mock.calls[0][2]?.aborted).toBe(false);
  resolve(changes(1, 2, [ordered(2)]));
  await reading;
  expect(f.messages.messages.value.map(row => row.id)).toEqual(['1', '2']);
  expect(findMessages).toHaveBeenCalledOnce();
});

it('拖动取消后，尚未读完的缓存不会继续触发请求', async () => {
  const f = setup();
  f.prefetch.prepare('group');
  f.prefetch.cancel();
  await Promise.resolve();
  expect(findMessages).not.toHaveBeenCalled();
  expect(f.prefetch.take('group')).toBeUndefined();
});

it('预取后切走，迟到的撤权响应不影响新群', async () => {
  const f = setup();
  let reject!: (reason: Error) => void;
  vi.mocked(findMessages).mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  f.prefetch.prepare('group');
  const reading = f.messages.refresh();
  await vi.waitFor(() => expect(findMessages).toHaveBeenCalledOnce());
  f.scope.stop();
  expect(vi.mocked(findMessages).mock.calls[0][2]?.aborted).toBe(true);
  reject(new ApiRequestError(404, 'GROUP_NOT_FOUND', '已离开群组'));
  await reading;
  expect(f.accessLost).not.toHaveBeenCalled();
});

it('已确认切群时仍处理预取的权限拒绝，不能展示旧消息', async () => {
  const f = setup();
  vi.mocked(f.cache.peekMessages!).mockReturnValue({ messages: [ordered(1)], hasMore: false,
    progress: { membershipId: 'epoch', syncCursor: 1 } });
  vi.mocked(findMessages).mockRejectedValueOnce(new ApiRequestError(403, 'ACCESS_DENIED', '无权查看'));
  f.prefetch.prepare('group');
  expect(f.accessLost).not.toHaveBeenCalled();
  await f.messages.refresh();
  expect(f.accessLost).toHaveBeenCalledExactlyOnceWith('group');
  expect(f.messages.messages.value).toEqual([]);
  expect(findMessages).toHaveBeenCalledOnce();
});

it('长按过期后放弃预取，松手时重新核对身份', async () => {
  vi.useFakeTimers();
  const f = setup();
  vi.mocked(findMessages).mockResolvedValueOnce(changes(null, 1, [ordered(1)]))
    .mockResolvedValueOnce(changes(null, 2, [ordered(2)]));
  f.prefetch.prepare('group');
  await vi.advanceTimersByTimeAsync(500);
  expect(vi.mocked(findMessages).mock.calls[0][2]?.aborted).toBe(true);
  await f.messages.refresh();
  expect(f.messages.messages.value).toEqual([ordered(2)]);
});

it.each([true, false])('新版缓存等成员关系确认后再显示，重入同一群不沿用上一次身份，预取 %s', async prefetch => {
  const f = setup();
  vi.mocked(f.cache.peekMessages!).mockReturnValue({ messages: [ordered(1)], hasMore: true,
    progress: { membershipId: 'previous', syncCursor: 1 } });
  vi.mocked(findMessages).mockResolvedValueOnce(changes(null, 42, [ordered(42)]));
  if (prefetch) f.prefetch.prepare('group');
  const request = f.messages.refresh();
  expect(f.messages.messages.value).toEqual([]);
  await request;
  expect(f.messages.messages.value).toEqual([ordered(42)]);
  expect(f.cache.discard).toHaveBeenCalledWith('messages', 'group');
});

it('缺页或乱序不能越过连续进度，重试从上次确认处开始', async () => {
  const f = setup();
  vi.mocked(findMessages).mockResolvedValueOnce(changes(null, 10, [ordered(10)]))
    .mockResolvedValueOnce(changes(11, 12, [ordered(12)]))
    .mockResolvedValueOnce(changes(10, 12, [ordered(11), ordered(12)]));
  await f.messages.refresh();
  await f.messages.refresh();
  expect(f.messages.messages.value).toEqual([ordered(10)]);
  await f.messages.refresh();
  expect(vi.mocked(findMessages).mock.calls.at(-1)?.[1]).toMatchObject({ syncCursor: 10 });
  expect(f.messages.messages.value.map(row => row.id)).toEqual(['10', '11', '12']);
});

it('正文直推不追加查询，消息与回执只显示一次，缺页立即 HTTP 补齐，切群后丢弃旧帧', async () => {
  vi.useFakeTimers();
  let receive!: (page: ChatMessagePage | null) => void;
  const disconnect = vi.fn();
  const subscribeChat = vi.fn((_id: string, _progress: unknown, callback: typeof receive) => {
    receive = callback;
    return disconnect;
  });
  vi.stubGlobal('window', { lycanDesktop: { subscribeChat } });
  const f = setup();
  vi.mocked(findMessages).mockResolvedValueOnce({ ...changes(null, 1, [ordered(1)]), streamSupported: true })
    .mockResolvedValueOnce({ ...changes(2, 4, [ordered(3), ordered(4)]), streamSupported: true });
  await f.messages.pollMessages();
  expect(subscribeChat).toHaveBeenCalledTimes(1);
  f.messages.appendMessages([ordered(2)]);
  receive({ ...changes(1, 2, [ordered(2)]), streamSupported: true });
  receive(changes(1, 2, [ordered(2)]));
  expect(findMessages).toHaveBeenCalledTimes(1);
  expect(f.messages.messages.value.map(row => row.id)).toEqual(['1', '2']);
  receive(changes(3, 4, [ordered(4)]));
  await Promise.resolve();
  await Promise.resolve();
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(vi.mocked(findMessages).mock.calls.at(-1)?.[1]).toMatchObject({ syncCursor: 2 });
  expect(f.messages.messages.value.map(row => row.id)).toEqual(['1', '2', '3', '4']);
  f.scope.stop();
  receive(changes(4, 5, [ordered(5)]));
  expect(f.messages.messages.value).toHaveLength(4);
});
