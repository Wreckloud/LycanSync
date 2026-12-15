import { afterEach, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../auth/authApi';
import { declareFile, downloadFile, sendFile, sendMessage, stopFile, type ChatMessage } from './chatApi';
import { createChatTransfers } from './useChatTransfers';

vi.mock('./chatApi', async original => ({ ...await original<typeof import('./chatApi')>(),
  declareFile: vi.fn(), downloadFile: vi.fn(), sendFile: vi.fn(), sendMessage: vi.fn(), stopFile: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

const attachment = { id: 'file', fileName: 'test.bin', byteSize: 4, contentType: 'application/octet-stream' };
const message: ChatMessage = { id: 'file', senderUserId: 'self', senderNickname: '自己', type: 'FILE',
  content: '', createdAt: '2026-12-15T01:00:00Z', attachment };

function setup() {
  const sent = vi.fn();
  const revoked = vi.fn((id: string): void => transfers.revokeGroup(id));
  const transfers = createChatTransfers({ id: 'self', nickname: '自己', avatar: '', administrator: false }, sent, revoked);
  const receive = vi.fn();
  transfers.listeners.add(receive);
  const enqueue = (group: string, id: string) => transfers.enqueue(group,
    { id, kind: 'FILE', file: new File(['test'], 'test.bin'), previewUrl: '' });
  vi.mocked(declareFile).mockImplementation(async (_, id) => ({ ...message, id,
    attachment: { ...attachment, id, transferStatus: 'PENDING' } }));
  return { transfers, enqueue, sent, receive, revoked };
}

it('撤权只停止该群上传、排队和下载，迟到回执不能恢复原群的消息', async () => {
  const { transfers, enqueue, receive, sent } = setup();
  let finish!: (message: ChatMessage) => void;
  const upload = new Promise<ChatMessage>(resolve => { finish = resolve; });
  vi.mocked(sendFile).mockImplementation((_, _file, _attempt, _signal, _progress, id) =>
    upload.then(result => ({ ...result, id })));
  let done!: () => void;
  vi.mocked(downloadFile).mockReturnValue(new Promise(resolve => { done = resolve; }));
  try {
    enqueue('a', 'file');
    enqueue('b', 'keep');
    enqueue('a', 'queued');
    const first = transfers.download('a', attachment);
    const other = transfers.download('b', { ...attachment, id: 'second' });
    await vi.waitFor(() => expect(declareFile).toHaveBeenCalledTimes(3));
    const queued = transfers.outgoing.get('queued')!;
    expect(queued.state).toBe('queued');
    transfers.revokeGroup('a');
    expect(queued.controller.signal.aborted).toBe(true);
    expect(vi.mocked(sendFile).mock.calls.map(([group, , , signal]) => [group, signal.aborted]))
      .toEqual([['a', true], ['b', false]]);
    expect(vi.mocked(downloadFile).mock.calls.map(([group, , signal]) => [group, signal.aborted]))
      .toEqual([['a', true], ['b', false]]);
    expect([...transfers.downloads.keys()]).toEqual(['second']);
    expect([...transfers.outgoing.keys()]).toEqual(['keep']);
    receive.mockClear();
    finish(message);
    done();
    await Promise.all([first, other]);
    expect(receive).toHaveBeenCalledExactlyOnceWith('b', { ...message, id: 'keep' });
    expect(sent).toHaveBeenCalledExactlyOnceWith('b');
    expect(sendFile).toHaveBeenCalledTimes(2);
    expect(stopFile).not.toHaveBeenCalled();
  } finally { transfers.dispose(); }
});

it('撤权终止登记并释放本群队列，重入后同编号任务忽略旧登记回执', async () => {
  const { transfers, enqueue, receive, sent } = setup();
  let finish!: (message: ChatMessage) => void;
  const registration = new Promise<ChatMessage>(resolve => { finish = resolve; });
  vi.mocked(declareFile).mockReturnValueOnce(registration).mockReturnValueOnce(new Promise(() => {}));
  try {
    enqueue('a', 'file');
    transfers.enqueue('a', '旧队列中的文字');
    await vi.waitFor(() => expect(declareFile).toHaveBeenCalledOnce());
    transfers.revokeGroup('a');
    expect(vi.mocked(declareFile).mock.calls[0][4].aborted).toBe(true);
    enqueue('a', 'file');
    await vi.waitFor(() => expect(declareFile).toHaveBeenCalledTimes(2));
    finish(message);
    await registration;
    await Promise.resolve();
    expect(receive).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(transfers.outgoing.get('file')?.state).toBe('queued');
  } finally { transfers.dispose(); }
});

it('只有有效任务明确收到群不存在才上报失权，不误伤附件缺失、单次拒绝或登录失效', async () => {
  const { transfers, revoked } = setup();
  const missingGroup = new ApiRequestError(404, 'GROUP_NOT_FOUND', '已离群');
  let fail!: (error: Error) => void;
  vi.mocked(downloadFile).mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }))
    .mockRejectedValueOnce(new ApiRequestError(404, 'CHAT_ATTACHMENT_NOT_FOUND', '附件不存在'))
    .mockRejectedValueOnce(new ApiRequestError(403, 'ACCESS_DENIED', '禁止下载'))
    .mockRejectedValueOnce(new ApiRequestError(401, 'INVALID_SESSION', '登录失效'));
  vi.mocked(sendMessage).mockRejectedValue(missingGroup);
  try {
    const old = transfers.download('a', attachment);
    transfers.revokeGroup('a');
    await transfers.download('a', attachment);
    fail(missingGroup);
    await old;
    expect(transfers.downloads.get('file')?.error).toBe('附件不存在');
    await transfers.download('a', attachment);
    await transfers.download('a', attachment);
    expect(revoked).not.toHaveBeenCalled();
    transfers.enqueue('a', '第一条');
    transfers.enqueue('a', '第二条');
    await vi.waitFor(() => expect(revoked).toHaveBeenCalledExactlyOnceWith('a'));
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(transfers.outgoing.size).toBe(0);
    expect(transfers.downloads.size).toBe(0);
  } finally { transfers.dispose(); }
});
