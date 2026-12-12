import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
async function fixture() {
  vi.resetModules();
  const videos: Array<ReturnType<typeof createVideo>> = [];
  function createVideo() {
    const video = { src: '', videoWidth: 1920, videoHeight: 1080, duration: 10, currentTime: 0,
      onloadedmetadata: null as (() => void) | null, onseeked: null as (() => void) | null, onerror: null as (() => void) | null,
      frame: () => {}, pause: vi.fn(), play: vi.fn(async () => {}), load: vi.fn(), removeAttribute: vi.fn(),
      requestVideoFrameCallback(callback: () => void) { video.frame = callback; return 1; }, cancelVideoFrameCallback: vi.fn() };
    return video;
  }
  const cover = { width: 240, height: 135, data: new Uint8ClampedArray(240 * 135 * 4) } as ImageData;
  const bitmap = { width: 240, height: 135, close: vi.fn() };
  vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
  vi.stubGlobal('document', { createElement: (kind: string) => {
    if (kind === 'video') { const video = createVideo(); videos.push(video); return video; }
    return { width: 0, height: 0, getContext: () => ({ drawImage() {}, getImageData: () => cover }) };
  } });
  const loader = await import('./recordingThumbnails');
  const finish = async (index: number) => {
    const video = videos[index]!; video.onloadedmetadata!(); video.onseeked!(); video.frame();
    await vi.waitFor(() => expect(video.removeAttribute).toHaveBeenCalledWith('src'));
  };
  return { ...loader, videos, finish, cover, bitmap };
}

it('最多两路解码，排队取消不创建播放器，缓存命中不再解码', async () => {
  const f = await fixture();
  const first = f.loadRecordingThumbnail('first', new AbortController().signal);
  const second = f.loadRecordingThumbnail('second', new AbortController().signal);
  const cancelled = new AbortController();
  const third = f.loadRecordingThumbnail('third', cancelled.signal).catch(() => 'cancelled');
  const fourth = f.loadRecordingThumbnail('fourth', new AbortController().signal);
  expect(f.videos).toHaveLength(2); cancelled.abort(); expect(await third).toBe('cancelled');
  await f.finish(0); await first; expect(f.videos).toHaveLength(3);
  await f.finish(1); await second; await f.finish(2); await fourth;
  expect(await f.loadRecordingThumbnail('first', new AbortController().signal)).toBe(f.cover);
  expect(f.videos).toHaveLength(3); expect(f.bitmap.close).toHaveBeenCalledTimes(3);
});

it('活动任务取消释放视频，迟到帧不缓存；再次请求可以成功', async () => {
  const f = await fixture(); const controller = new AbortController();
  const pending = f.loadRecordingThumbnail('cancel', controller.signal).catch(() => 'cancelled');
  f.videos[0]!.onseeked!(); const late = f.videos[0]!.frame;
  controller.abort(); expect(await pending).toBe('cancelled'); late();
  expect(f.videos[0]!.cancelVideoFrameCallback).toHaveBeenCalledWith(1);
  const retry = f.loadRecordingThumbnail('cancel', new AbortController().signal);
  await f.finish(1); await retry; expect(f.videos).toHaveLength(2);
});

it('缓存只留32张，重新关联后丢弃旧封面；失败不缓存', async () => {
  const f = await fixture();
  for (let index = 0; index < 33; index++) {
    const pending = f.loadRecordingThumbnail(`lycan://app/recordings/${index}`, new AbortController().signal);
    await f.finish(index); await pending;
  }
  const evicted = f.loadRecordingThumbnail('lycan://app/recordings/0', new AbortController().signal);
  await f.finish(33); await evicted;
  f.forgetRecordingThumbnail('0');
  const invalidated = f.loadRecordingThumbnail('lycan://app/recordings/0', new AbortController().signal).catch(() => 'failed');
  f.videos[34]!.onerror!(); expect(await invalidated).toBe('failed');
  const retried = f.loadRecordingThumbnail('lycan://app/recordings/0', new AbortController().signal);
  await f.finish(35); await retried; expect(f.videos).toHaveLength(36);
});

it('同一封面共享解码，单个调用方取消不影响另一个', async () => {
  const f = await fixture();
  const list = new AbortController();
  const first = f.loadRecordingThumbnail('same', list.signal).catch(() => 'cancelled');
  const second = f.loadRecordingThumbnail('same', new AbortController().signal);
  const other = f.loadRecordingThumbnail('other', new AbortController().signal);
  expect(f.videos.map(video => video.src)).toEqual(['same', 'other']);
  list.abort();
  expect(await first).toBe('cancelled');
  expect(f.videos[0]!.pause).not.toHaveBeenCalled();
  await f.finish(0); await f.finish(1);
  expect(await second).toBe(f.cover);
  await other;
});

it('失效时取消全部等待者，新请求不会复用旧任务', async () => {
  const f = await fixture();
  const source = 'lycan://app/recordings/old';
  const old = [1, 2].map(() => f.loadRecordingThumbnail(source, new AbortController().signal).catch(() => 'cancelled'));
  f.forgetRecordingThumbnail('old');
  const fresh = f.loadRecordingThumbnail(source, new AbortController().signal);
  expect(await Promise.all(old)).toEqual(['cancelled', 'cancelled']);
  expect(f.videos[0]!.removeAttribute).toHaveBeenCalledWith('src');
  await f.finish(1);
  expect(await fresh).toBe(f.cover);
});

it('排队期间所有调用方离开，不再创建播放器', async () => {
  const f = await fixture();
  const visible = ['one', 'two'].map(source => f.loadRecordingThumbnail(source, new AbortController().signal));
  const first = new AbortController(), second = new AbortController();
  const queued = [first, second].map(owner => f.loadRecordingThumbnail('queued', owner.signal).catch(() => 'cancelled'));
  first.abort(); second.abort();
  expect(await Promise.all(queued)).toEqual(['cancelled', 'cancelled']);
  await f.finish(0); await f.finish(1);
  await Promise.all(visible);
  expect(f.videos).toHaveLength(2);
});
