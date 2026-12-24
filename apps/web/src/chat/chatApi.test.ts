import { afterEach, expect, it, vi } from 'vitest';
import { authenticatedFetch } from '../auth/authApi';
import { desktopMediaUrl, videoPreviewStatus, fetchCompatibleVideo, downloadFile, fetchChatThumbnail, findMessages, sendMessage, sendFile, declareFile } from './chatApi';

vi.mock('../auth/authApi', () => ({ authenticatedFetch: vi.fn(), readApiError: vi.fn() }));

it('等待新消息沿用增量游标与固定路径，历史读取不进入长轮询', async () => {
  vi.mocked(authenticatedFetch).mockImplementation(async () => Response.json({ messages: [], hasMore: false }));
  await findMessages('group', { afterMessageId: 'cursor' }, undefined, true);
  const url = new URL(vi.mocked(authenticatedFetch).mock.calls[0][0], 'https://example.test');
  expect(url.pathname).toBe('/api/groups/group/messages');
  expect(url.searchParams.get('afterMessageId')).toBe('cursor');
  expect(url.searchParams.get('wait')).toBe('true');
  expect(Number(url.searchParams.get('requestId'))).toBeGreaterThan(0);
  await findMessages('group', { beforeMessageId: 'older' });
  expect(vi.mocked(authenticatedFetch).mock.calls[1][0]).toBe('/api/groups/group/messages?beforeMessageId=older&compact=true');
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('仅桌面端的图片消息标记为后台传输，文字和浏览器请求保持原样', async () => {
  vi.stubGlobal('window', { lycanDesktop: {} });
  vi.mocked(authenticatedFetch).mockImplementation(async () => Response.json({ id: 'sent' }));
  const image = new File(['test'], 'test.png', { type: 'image/png' });
  await sendMessage('group', '', image);
  await sendMessage('group', '普通文字');
  vi.stubGlobal('window', {});
  await sendMessage('group', '', image);
  expect(vi.mocked(authenticatedFetch).mock.calls.map(([, init]) =>
    new Headers(init?.headers).get('X-Chat-Image'))).toEqual(['1', null, null]);
});

it('图片登记和上传使用同一消息、引用和尝试 ID，兼容直发图片', async () => {
  vi.stubGlobal('window', { lycanDesktop: {} });
  vi.mocked(authenticatedFetch).mockImplementation(async () => Response.json({ id: 'image' }));
  const file = new File(['test'], '图片.png', { type: 'image/png' });
  const signal = new AbortController().signal;
  await declareFile('group', 'image', 'attempt', file, signal, undefined, 'target', true, { width: 96, height: 96 });
  await sendMessage('group', '', file, signal, 'image', undefined, 'target', 'attempt');
  await sendMessage('group', '', file, signal, 'old');
  const [declaration, upload, direct] = vi.mocked(authenticatedFetch).mock.calls;
  expect(declaration[0]).toBe('/api/groups/group/files/transfers/image');
  expect(JSON.parse(declaration[1]!.body as string)).toMatchObject({
    image: true, imageSize: { width: 96, height: 96 }, attemptId: 'attempt', byteSize: file.size, replyToMessageId: 'target',
  });
  const form = upload[1]!.body as FormData;
  expect([form.get('messageId'), form.get('replyToMessageId'), form.get('attemptId')]).toEqual(['image', 'target', 'attempt']);
  expect((direct[1]!.body as FormData).has('attemptId')).toBe(false);
});

it('浏览器慢上传有进度就续期，停滞后只中断本次请求', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', {});
  try {
    let source!: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({ start(controller) { source = controller; } });
    const file = { name: 'slow.bin', size: 2, stream: () => body };
    const progress = vi.fn();
    const user = new AbortController();
    vi.mocked(authenticatedFetch).mockImplementationOnce(async (_, init) => {
      const reader = (init!.body as ReadableStream).getReader();
      await reader.read();
      return new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener('abort', () => { void reader.cancel(); reject(init!.signal!.reason); });
      });
    });
    const sent = sendFile('group', file, 'upload', user.signal, progress, 'message');
    await vi.advanceTimersByTimeAsync(55_000);
    source.enqueue(new Uint8Array([1]));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(progress).toHaveBeenCalledWith(1);
    const failure = expect(sent).rejects.toThrow('没有进展');
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(user.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

const attachment = { id: 'file', byteSize: 3, contentType: 'application/octet-stream', fileName: 'sample.bin' };

it('桌面下载使用原生保存框并按本次请求取消', async () => {
  const pending = deferred<'cancelled'>();
  const downloadChatFile = vi.fn(() => pending.promise);
  const cancelChatDownload = vi.fn();
  vi.stubGlobal('window', { lycanDesktop: { downloadChatFile, cancelChatDownload } });
  const controller = new AbortController();
  const progress = vi.fn();
  const result = downloadFile('group', attachment, controller.signal, progress);
  expect(downloadChatFile).toHaveBeenCalledWith(expect.any(String), '/api/groups/group/files/file', 'sample.bin', 3, progress);
  controller.abort();
  expect(cancelChatDownload).toHaveBeenCalledExactlyOnceWith(downloadChatFile.mock.calls[0]?.at(0));
  pending.resolve('cancelled');
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(authenticatedFetch).not.toHaveBeenCalled();
});

it('缩略图请求专用接口，204 不触发原文件下载', async () => {
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(null, { status: 204 }));
  const signal = new AbortController().signal;
  expect(await fetchChatThumbnail('group', 'file', signal, 'file')).toBeNull();
  expect(await fetchChatThumbnail('group', 'picture', signal, 'image')).toBeNull();
  expect(vi.mocked(authenticatedFetch).mock.calls.map(([path]) => path))
    .toEqual(['/api/groups/group/files/file/thumbnail', '/api/groups/group/attachments/picture/thumbnail']);
});

it('只有桌面使用媒体地址，不向 URL 拼入登录凭据', () => {
  vi.stubGlobal('window', {});
  expect(desktopMediaUrl('group', 'file')).toBeNull();
  vi.stubGlobal('window', { lycanDesktop: {} });
  expect(desktopMediaUrl('group', 'file')).toBe('/api/groups/group/files/file/media');
});

it('下载内容不完整时中止写入，不把截断文件保存为成功', async () => {
  const { writer, controller, progress } = setup();
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(new Uint8Array([1, 2])));
  await expect(downloadFile('group', attachment, controller.signal, progress)).rejects.toThrow('文件未能完整下载');
  expect(writer.abort).toHaveBeenCalledOnce();
  expect(writer.close).not.toHaveBeenCalled();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function setup() {
  const writer = { write: vi.fn(async (_bytes: Uint8Array) => {}), close: vi.fn(async () => {}), abort: vi.fn(async () => {}) };
  const handle = { createWritable: vi.fn(async () => writer) };
  const picker = vi.fn(async () => handle);
  vi.stubGlobal('window', { showSaveFilePicker: picker });
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(new Uint8Array([1, 2, 3])));
  return { writer, handle, picker, controller: new AbortController(), progress: vi.fn() };
}

it('浏览器文件持续有进度时可跨过原半小时限制，随后停滞仍撤销临时写入', async () => {
  vi.useFakeTimers();
  const { writer, controller, progress } = setup();
  const cancel = vi.fn();
  let source!: ReadableStreamDefaultController<Uint8Array<ArrayBuffer>>;
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({ start(stream) { source = stream; }, cancel });
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(body));
  try {
    const download = downloadFile('group', { ...attachment, byteSize: 50 }, controller.signal, progress);
    for (let i = 0; i < 40; i++) {
      await vi.advanceTimersByTimeAsync(50_000);
      source.enqueue(new Uint8Array([1]));
    }
    await vi.advanceTimersByTimeAsync(59999);
    expect(progress).toHaveBeenLastCalledWith(40);
    expect(writer.abort).not.toHaveBeenCalled();
    const failed = expect(download).rejects.toThrow('没有进展');
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect(cancel).toHaveBeenCalledOnce();
    expect(writer.abort).toHaveBeenCalledOnce();
    expect(writer.close).not.toHaveBeenCalled();
    expect(body.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('正常下载逐块写入，完成后提交保存', async () => {
  const { writer, picker, controller, progress } = setup();
  await downloadFile('group', attachment, controller.signal, progress);
  expect(picker).toHaveBeenCalledWith({ suggestedName: 'sample.bin' });
  expect(writer.write).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]));
  expect(progress).toHaveBeenCalledWith(3);
  expect(writer.close).toHaveBeenCalledOnce();
  expect(writer.abort).not.toHaveBeenCalled();
});

it('收到超过声明大小的内容时中止下载，超出的数据不写入磁盘', async () => {
  const { writer, controller, progress } = setup();
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new Uint8Array([1, 2]));
      stream.enqueue(new Uint8Array([3, 4]));
      controller.signal.addEventListener('abort', () => stream.error(controller.signal.reason), { once: true });
    },
    cancel,
  });
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(body));
  // 最后留有未结束的流，超限处理不能依赖流读到末尾。
  const timeout = setTimeout(() => controller.abort(), 1000);
  try {
    await expect(downloadFile('group', attachment, controller.signal, progress)).rejects.toThrow('文件未能完整下载');
  } finally { clearTimeout(timeout); }
  expect(writer.write).toHaveBeenCalledExactlyOnceWith(new Uint8Array([1, 2]));
  expect(writer.close).not.toHaveBeenCalled();
  expect(writer.abort).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
});

it('保存对话框等待期间取消，迟到选址不创建写入或请求', async () => {
  const { handle, picker, controller, progress } = setup();
  const selection = deferred<typeof handle>();
  picker.mockReturnValueOnce(selection.promise);
  const downloading = downloadFile('group', attachment, controller.signal, progress);
  const rejected = expect(downloading).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  selection.resolve(handle);
  await rejected;
  expect(handle.createWritable).not.toHaveBeenCalled();
  expect(authenticatedFetch).not.toHaveBeenCalled();
});

it('创建写入等待期间取消，返回后中止写入，不请求文件', async () => {
  const { writer, handle, controller, progress } = setup();
  const opened = deferred<typeof writer>();
  const creating = deferred<void>();
  handle.createWritable.mockImplementationOnce(() => { creating.resolve(); return opened.promise; });
  const downloading = downloadFile('group', attachment, controller.signal, progress);
  const rejected = expect(downloading).rejects.toMatchObject({ name: 'AbortError' });
  await creating.promise;
  controller.abort();
  opened.resolve(writer);
  await rejected;
  expect(writer.abort).toHaveBeenCalledOnce();
  expect(writer.close).not.toHaveBeenCalled();
  expect(authenticatedFetch).not.toHaveBeenCalled();
});

it('最后一块磁盘写入等待期间取消，不把文件提交保存或报告完成进度', async () => {
  const { writer, controller, progress } = setup();
  const writing = deferred<void>();
  const written = deferred<void>();
  writer.write.mockImplementationOnce(() => { writing.resolve(); return written.promise; });
  const downloading = downloadFile('group', attachment, controller.signal, progress);
  const rejected = expect(downloading).rejects.toMatchObject({ name: 'AbortError' });
  await writing.promise;
  controller.abort();
  written.resolve();
  await rejected;
  expect(writer.abort).toHaveBeenCalledOnce();
  expect(writer.close).not.toHaveBeenCalled();
  expect(progress).not.toHaveBeenCalled();
});

it('写入错误中止网络读取和写入，保留原错误', async () => {
  const { writer, controller, progress } = setup();
  const diskError = new Error('磁盘空间不足');
  const reader = { read: vi.fn(async () => ({ done: false, value: new Uint8Array([1]) })), cancel: vi.fn(async () => {}), releaseLock: vi.fn() };
  vi.mocked(authenticatedFetch).mockResolvedValue({ ok: true, body: { getReader: () => reader } } as unknown as Response);
  writer.write.mockRejectedValueOnce(diskError);
  await expect(downloadFile('group', attachment, controller.signal, progress)).rejects.toBe(diskError);
  expect(reader.cancel).toHaveBeenCalledWith(diskError);
  expect(writer.abort).toHaveBeenCalledOnce();
  expect(writer.close).not.toHaveBeenCalled();
});


it('兼容预览查询不启动转换，只有显式启动才用 POST，播放仍附带会话', async () => {
  vi.mocked(authenticatedFetch).mockImplementation(async () => Response.json({ status: 'processing', message: null }));
  const signal = new AbortController().signal;
  await videoPreviewStatus('group', 'file', false, signal);
  expect(authenticatedFetch).toHaveBeenLastCalledWith('/api/groups/group/files/file/preview', expect.objectContaining({ method: 'GET' }));
  await videoPreviewStatus('group', 'file', true, signal);
  expect(authenticatedFetch).toHaveBeenLastCalledWith('/api/groups/group/files/file/preview', expect.objectContaining({ method: 'POST' }));
  vi.mocked(authenticatedFetch).mockResolvedValue(new Response(new Blob(['mp4'], { type: 'video/mp4' })));
  expect((await fetchCompatibleVideo('group', 'file', signal)).type).toBe('video/mp4');
  vi.stubGlobal('window', { lycanDesktop: {} });
  expect(desktopMediaUrl('group', 'file', true)).toBe('/api/groups/group/files/file/preview/media');
});
