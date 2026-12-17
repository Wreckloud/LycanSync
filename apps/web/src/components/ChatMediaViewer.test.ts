import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { computed, watch, effectScope, onScopeDispose, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import { chatMediaFormat } from '../chat/chatMedia';

const script = parse(readFileSync(new URL('./ChatMediaViewer.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const parsed = ts.createSourceFile('viewer.ts', script, ts.ScriptTarget.Latest, true);
const compiled = ts.transpile(parsed.statements.filter(statement => !ts.isImportDeclaration(statement))
  .map(statement => statement.getText(parsed)).join('\n'), { target: ts.ScriptTarget.ES2022 });

function setup(imageMessage = false, desktop = false, previewBlob?: Blob, localSource?: string, cache: { read: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn>; revision: number } | null = null, byteSize = 3) {
  const scope = effectScope();
  const pending: Array<{ resolve(blob: Blob): void; signal: AbortSignal }> = [];
  const fetchFilePreview = vi.fn((_group: string, _id: string, signal: AbortSignal, _progress?: (bytes: number) => void) =>
    new Promise<Blob>(resolve => pending.push({ resolve, signal })));
  const fetchAttachment = vi.fn(fetchFilePreview);
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:preview');
  const revokeObjectURL = vi.fn();
  const emit = vi.fn();
  const videoPreviewStatus = vi.fn().mockResolvedValue({ status: 'ready', message: null });
  const fetchCompatibleVideo = vi.fn().mockResolvedValue(new Blob(['converted'], { type: 'video/mp4' }));
  const accountCache = Symbol();
  const decode = vi.fn().mockResolvedValue(undefined);
  const viewer = scope.run(() => runInNewContext(`${compiled}\n({load,loadOriginal,close,source,error,player,convertVideo,videoPlayable,playbackFailed,compatible,converting})`, {
    Image: class { decode = decode; }, CHAT_IMAGE_CACHE_LIMIT: 1024,
    ref, computed, watch, nextTick: async () => {}, ACCOUNT_CACHE: accountCache, CHAT_TRANSFERS: Symbol(), inject: (key: symbol) => key === accountCache ? cache : ({ downloads: new Map() }), onScopeDispose, onMounted: () => {}, defineEmits: () => emit,
    defineProps: () => ({ groupId: 'group', imageMessage, previewBlob, localSource, thumbnail: imageMessage && Boolean(cache),
      attachment: { id: 'file', fileName: imageMessage ? 'test.png' : 'test.mp4', byteSize, contentType: 'application/octet-stream' } }),
    desktopMediaUrl: (_group: string, _id: string, compatible: boolean) => desktop ? '/api/groups/group/files/file/' + (compatible ? 'preview/media' : 'media') : null, chatMediaFormat, useLoadingHint: () => ref(false), useBackdropDismiss: () => ({}),
    videoPreviewStatus, fetchCompatibleVideo, setTimeout, clearTimeout, Date,
    fetchAttachment, fetchFilePreview, downloadFile: vi.fn(), AbortController, Error, DOMException, TypeError,
    URL: { createObjectURL, revokeObjectURL },
  })) as { load(mode?: 'manual'): Promise<void>; loadOriginal(): Promise<void>; close(): void; convertVideo(start: boolean): Promise<void>; videoPlayable(): void; playbackFailed(code?: number): void; compatible: { value: boolean }; converting: { value: boolean }; source: { value: string }; error: { value: string }; player: { value: unknown } };
  return { scope, viewer, pending, decode, createObjectURL, revokeObjectURL, fetchAttachment, fetchFilePreview, videoPreviewStatus, fetchCompatibleVideo, emit };
}

it('恰好 10 MiB 的图片点开即加载，关闭时取消请求并忽略迟到的图片', async () => {
  const cache = { revision: 0, read: vi.fn().mockResolvedValue(null), write: vi.fn() };
  const f = setup(true, false, new Blob(['thumb']), undefined, cache, 10 * 1024 * 1024);
  try {
    await f.viewer.load();
    await vi.waitFor(() => expect(f.pending).toHaveLength(1));
    expect(f.viewer.source.value).toBe('blob:preview');
    f.viewer.close();
    expect(f.pending[0].signal.aborted).toBe(true);
    f.pending[0].resolve(new Blob(['image']));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(f.decode).not.toHaveBeenCalled();
    expect(cache.write).not.toHaveBeenCalled();
  } finally { f.scope.stop(); }
});

it('超过 10 MiB 的图片原图未命中不联网，随后点击 HD 仍可加载', async () => {
  const cache = { revision: 0, read: vi.fn().mockResolvedValue(null), write: vi.fn() };
  const f = setup(true, false, new Blob(['thumb']), undefined, cache, 10 * 1024 * 1024 + 1);
  try {
    await f.viewer.load();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(f.fetchAttachment).not.toHaveBeenCalled();
    const loading = f.viewer.loadOriginal();
    await vi.waitFor(() => expect(f.pending).toHaveLength(1));
    f.pending[0].resolve(new Blob(['image']));
    await loading;
    expect(cache.write).toHaveBeenCalledOnce();
  } finally { f.scope.stop(); }
});

it.each([true, false])('点 HD 接续未完成的原图缓存读取，命中 %s', async hit => {
  let finish!: (value: Blob | null) => void;
  const read = vi.fn(() => new Promise<Blob | null>(resolve => { finish = resolve; }));
  const f = setup(true, false, new Blob(['thumb']), undefined, { read, write: vi.fn(), revision: 0 }, 11 * 1024 * 1024);
  try {
    await f.viewer.load();
    const loading = f.viewer.loadOriginal();
    expect(read).toHaveBeenCalledTimes(1);
    finish(hit ? new Blob(['image']) : null);
    if (!hit) {
      await vi.waitFor(() => expect(f.pending).toHaveLength(1));
      f.pending[0].resolve(new Blob(['image']));
    }
    await loading;
    expect(f.fetchAttachment).toHaveBeenCalledTimes(hit ? 0 : 1);
    expect(f.decode).toHaveBeenCalledTimes(1);
  } finally { f.scope.stop(); }
});

it('关闭时立即释放解码中的原图，迟到的解码不再重复释放', async () => {
  const cache = { revision: 0, read: vi.fn().mockResolvedValue(new Blob(['image'])), write: vi.fn() };
  const f = setup(true, false, new Blob(['thumb']), undefined, cache);
  let finish!: () => void;
  f.decode.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  f.createObjectURL.mockReturnValueOnce('blob:thumb').mockReturnValueOnce('blob:original');
  try {
    await f.viewer.load();
    await vi.waitFor(() => expect(f.decode).toHaveBeenCalledOnce());
    f.viewer.close();
    expect(f.revokeObjectURL).toHaveBeenCalledWith('blob:original');
  } finally {
    finish?.();
    await Promise.resolve();
    f.scope.stop();
  }
  expect(f.revokeObjectURL).toHaveBeenCalledTimes(2);
});

it('浏览器二次打开短视频复用完整文件，桌面仍按范围读取', async () => {
  let saved: Blob | null = null;
  const cache = { revision: 0, read: vi.fn(async () => saved),
    write: vi.fn(async (_kind: string, _group: string, blob: Blob) => { saved = blob; }) };
  const first = setup(false, false, undefined, undefined, cache);
  const second = setup(false, false, undefined, undefined, cache);
  const desktop = setup(false, true, undefined, undefined, cache);
  try {
    const loading = first.viewer.load();
    await vi.waitFor(() => expect(first.pending).toHaveLength(1));
    first.pending[0].resolve(new Blob(['mp4'])); await loading;
    expect(cache.write).not.toHaveBeenCalled();
    first.viewer.videoPlayable();
    first.viewer.videoPlayable();
    expect(cache.write).toHaveBeenCalledTimes(1);
    first.viewer.close();
    await second.viewer.load();
    expect(second.fetchFilePreview).not.toHaveBeenCalled();
    expect(second.createObjectURL.mock.calls[0][0].size).toBe(3);
    await desktop.viewer.load();
    expect(cache.read).toHaveBeenCalledTimes(2);
    expect(desktop.viewer.source.value).toMatch(/media$/);
  } finally { first.scope.stop(); second.scope.stop(); desktop.scope.stop(); }
});

it('关闭取消加载，迟到响应不能创建媒体 URL', async () => {
  const f = setup();
  try {
    const loading = f.viewer.load();
    f.viewer.close();
    expect(f.pending[0].signal.aborted).toBe(true);
    f.pending[0].resolve(new Blob(['late'])); await loading;
    expect(f.createObjectURL).not.toHaveBeenCalled();
    expect(f.emit).toHaveBeenCalledWith('close');
  } finally { f.scope.stop(); }
});

it('解码失败清理已命中的原片，首次下载失败或兼容版本就绪均不写原片缓存', async () => {
  const cache = { revision: 0, read: vi.fn().mockResolvedValueOnce(new Blob(['bad'])).mockResolvedValue(null),
    write: vi.fn(), discard: vi.fn() };
  const cached = setup(false, false, undefined, undefined, cache);
  const fresh = setup(false, false, undefined, undefined, cache);
  try {
    await cached.viewer.load();
    cached.viewer.playbackFailed(3);
    expect(cache.discard).toHaveBeenCalledExactlyOnceWith('video', 'group', 'file');
    await vi.waitFor(() => expect(cached.viewer.compatible.value).toBe(true));
    cached.viewer.videoPlayable();
    const loading = fresh.viewer.load();
    await vi.waitFor(() => expect(fresh.pending).toHaveLength(1));
    fresh.pending[0].resolve(new Blob(['bad']));
    await loading;
    fresh.viewer.playbackFailed(3);
    fresh.viewer.videoPlayable();
    expect(cache.write).not.toHaveBeenCalled();
    expect(cache.discard).toHaveBeenCalledTimes(1);
  } finally { cached.scope.stop(); fresh.scope.stop(); }
});

it('关闭停止播放并释放 Blob，重新加载先释放上一份资源', async () => {
  const f = setup();
  try {
    const loading = f.viewer.load(); f.pending[0].resolve(new Blob(['first'])); await loading;
    expect(f.createObjectURL.mock.calls[0][0].type).toBe('video/mp4');
    const player = { pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn() };
    f.viewer.player.value = player;
    const retry = f.viewer.load();
    expect(f.revokeObjectURL).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(f.pending).toHaveLength(2));
    f.pending[1].resolve(new Blob(['second'])); await retry;
    f.viewer.close();
    expect(player.pause).toHaveBeenCalled();
    expect(player.removeAttribute).toHaveBeenCalledWith('src');
    expect(f.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(f.viewer.source.value).toBe('');
  } finally { f.scope.stop(); }
});

it('原聊天图片继续使用图片接口，不请求普通文件接口', async () => {
  const f = setup(true);
  try {
    const loading = f.viewer.load();
    expect(f.fetchAttachment).toHaveBeenCalledWith('group', 'file', expect.any(AbortSignal));
    f.pending[0].resolve(new Blob(['image'])); await loading;
    expect(f.createObjectURL.mock.calls[0][0].type).toBe('image/png');
  } finally { f.scope.stop(); }
});

it('已加载的聊天原图直接复用 Blob，查看器独立释放自己的 URL', async () => {
  const original = new Blob(['original image bytes'], { type: 'image/png' });
  const f = setup(true, false, original);
  try {
    await f.viewer.load();
    expect(f.fetchAttachment).not.toHaveBeenCalled();
    expect(f.fetchFilePreview).not.toHaveBeenCalled();
    const viewed = f.createObjectURL.mock.calls[0][0];
    expect(viewed.type).toBe('image/png');
    expect(await viewed.text()).toBe(await original.text());
    f.viewer.close();
    expect(f.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:preview');
    expect(f.viewer.source.value).toBe('');
  } finally { f.scope.stop(); }
});

it('桌面视频启动断流仅自动重试一次，继续卡住时结束等待，手动重试后可正常播放', async () => {
  vi.useFakeTimers();
  const f = setup(false, true);
  try {
    await f.viewer.load('manual');
    f.viewer.playbackFailed(2);
    expect(f.viewer.source.value).toBe('');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.viewer.source.value).toBe('/api/groups/group/files/file/media');
    expect(f.emit).toHaveBeenCalledExactlyOnceWith('progress', 0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.emit.mock.calls).toEqual([['progress', 0], ['ready']]);
    expect(f.viewer.source.value).toBe('');
    expect(f.viewer.error.value).toContain('中断');
    expect(f.videoPreviewStatus).not.toHaveBeenCalled();
    await f.viewer.load('manual');
    f.viewer.videoPlayable();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.viewer.error.value).toBe('');
    expect(f.viewer.source.value).toBe('/api/groups/group/files/file/media');
    expect(vi.getTimerCount()).toBe(0);
  } finally { f.scope.stop(); vi.useRealTimers(); }
});

it('浏览器持续收包可超过超时时间，停滞才中止旧请求，取消后晚到的结果无效', async () => {
  vi.useFakeTimers();
  const f = setup();
  try {
    const first = f.viewer.load('manual');
    await vi.advanceTimersByTimeAsync(9_000);
    f.fetchFilePreview.mock.calls[0][3]!(1);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(f.pending).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.pending[0].signal.aborted).toBe(true);
    expect(f.pending).toHaveLength(2);
    f.viewer.close();
    expect(f.pending[1].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    for (const request of f.pending) request.resolve(new Blob(['old']));
    await first;
    expect(f.createObjectURL).not.toHaveBeenCalled();
    expect(f.emit).not.toHaveBeenCalledWith('ready');
  } finally { f.scope.stop(); vi.useRealTimers(); }
});

it('桌面播放使用受认证的媒体地址，不下载整段 Blob，关闭不撤销普通 URL', async () => {
  const f = setup(false, true);
  await f.viewer.load();
  expect(f.viewer.source.value).toBe('/api/groups/group/files/file/media');
  expect(f.fetchFilePreview).not.toHaveBeenCalled();
  expect(f.createObjectURL).not.toHaveBeenCalled();
  f.viewer.close();
  expect(f.revokeObjectURL).not.toHaveBeenCalled();
  f.scope.stop();
});

it('待发送预览复用附件来源，失败不请求服务器，关闭不撤销聊天持有的 URL', async () => {
  for (const source of ['blob:pending', 'lycan://app/recordings/local-id']) {
    const f = setup(false, true, undefined, source);
    try {
      await f.viewer.load();
      expect(f.viewer.source.value).toBe(source);
      f.viewer.playbackFailed();
      expect(f.viewer.error.value).toContain('仍可作为附件发送');
      expect(f.fetchFilePreview).not.toHaveBeenCalled();
      expect(f.videoPreviewStatus).not.toHaveBeenCalled();
      f.viewer.close();
      expect(f.revokeObjectURL).not.toHaveBeenCalled();
    } finally { f.scope.stop(); }
  }
});

it('正常播放不转换，网络中断也不触发转码，解码失败先查询，用户操作才启动转码', async () => {
  const f = setup(false, true);
  await f.viewer.load();
  expect(f.videoPreviewStatus).not.toHaveBeenCalled();
  f.viewer.playbackFailed(2);
  expect(f.videoPreviewStatus).not.toHaveBeenCalled();
  f.videoPreviewStatus.mockResolvedValueOnce({ status: 'absent' });
  f.viewer.playbackFailed(3);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(f.videoPreviewStatus).toHaveBeenCalledExactlyOnceWith('group', 'file', false, expect.any(AbortSignal));
  await f.viewer.convertVideo(true);
  expect(f.videoPreviewStatus).toHaveBeenCalledWith('group', 'file', true, expect.any(AbortSignal));
  expect(f.viewer.source.value).toBe('/api/groups/group/files/file/preview/media');
  expect(f.viewer.compatible.value).toBe(true);
  expect(f.fetchCompatibleVideo).not.toHaveBeenCalled();
  f.scope.stop();
});

it('播放失败后自动复用已有兼容预览，不重新启动转换', async () => {
  const f = setup(false, true);
  await f.viewer.load();
  f.viewer.playbackFailed();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(f.videoPreviewStatus).toHaveBeenCalledExactlyOnceWith('group', 'file', false, expect.any(AbortSignal));
  expect(f.viewer.source.value).toBe('/api/groups/group/files/file/preview/media');
  f.scope.stop();
});

it('另一位观看者已发起转换时只查状态，重复点击不会再提交', async () => {
  vi.useFakeTimers();
  const f = setup(false, true);
  try {
    f.videoPreviewStatus.mockResolvedValueOnce({ status: 'processing' });
    const watching = f.viewer.convertVideo(false);
    await vi.advanceTimersByTimeAsync(10);
    await f.viewer.convertVideo(true);
    await vi.advanceTimersByTimeAsync(1000); await watching;
    expect(f.videoPreviewStatus.mock.calls.map(call => call[2])).toEqual([false, false]);
    expect(f.viewer.compatible.value).toBe(true);
  } finally { f.scope.stop(); vi.useRealTimers(); }
});

it('关闭查看器取消转换等待，迟到结果不替换画面', async () => {
  const f = setup(false, true);
  let resolve!: (value: unknown) => void;
  f.videoPreviewStatus.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const conversion = f.viewer.convertVideo(true);
  f.viewer.close();
  expect(f.videoPreviewStatus.mock.calls[0][3].aborted).toBe(true);
  resolve({ status: 'ready' }); await conversion;
  expect(f.viewer.source.value).toBe('');
  expect(f.createObjectURL).not.toHaveBeenCalled();
  f.scope.stop();
});

it('转换未完成只轮询状态，失败可重试，不伪造成功', async () => {
  vi.useFakeTimers();
  const f = setup(false, true);
  try {
    f.videoPreviewStatus.mockResolvedValueOnce({ status: 'processing' }).mockResolvedValueOnce({ status: 'failed', message: '无法转换' });
    const conversion = f.viewer.convertVideo(true);
    await vi.advanceTimersByTimeAsync(1000); await conversion;
    expect(f.videoPreviewStatus.mock.calls.map(call => call[2])).toEqual([true, false]);
    expect(f.viewer.error.value).toBe('无法转换');
    expect(f.viewer.converting.value).toBe(false);
    expect(f.viewer.compatible.value).toBe(false);
    await f.viewer.convertVideo(true);
    expect(f.viewer.compatible.value).toBe(true);
  } finally { f.scope.stop(); vi.useRealTimers(); }
});
