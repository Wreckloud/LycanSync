import { afterEach, expect, it, vi } from 'vitest';
import { createFilePacer, fetchFileDownload, updateFileTraffic } from '../../electron/chat-pacing.mjs';

afterEach(() => vi.useRealTimers());

function source(bytes: number) {
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes).fill(42));
      controller.close();
    },
  });
}

it('两份同向文件轮流使用一份带宽，离房立即放行未发出的部分且不丢字节', async () => {
  vi.useFakeTimers();
  const pacer = createFilePacer();
  pacer.update('start');
  const counts = [0, 0];
  const files = counts.map(async (_, i) => {
    const reader = pacer.stream(source(600_000), new AbortController().signal).getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      expect(value[0]).toBe(42);
      counts[i] += value.length;
    }
  });
  await vi.advanceTimersByTimeAsync(999);
  expect(counts).toEqual([250_000, 250_000]);
  pacer.update('poor');
  await vi.advanceTimersByTimeAsync(1000);
  expect(counts[0] + counts[1]).toBe(562_500);
  pacer.update('off');
  await Promise.all(files);
  expect(counts).toEqual([600_000, 600_000]);
  expect(vi.getTimerCount()).toBe(0);
});

it('通话期间连续三个健康样本后提速，空闲不超起步速度，拥塞立即让速', async () => {
  vi.useFakeTimers();
  const pacer = createFilePacer();
  pacer.update('start');
  for (let i = 0; i < 10; i++) pacer.update('good');
  const abort = new AbortController();
  const reader = pacer.stream(source(2_000_000), abort.signal).getReader();
  const step = async () => {
    const pending = reader.read();
    await vi.advanceTimersByTimeAsync(20);
    return (await pending).value!.length;
  };
  expect(await step()).toBe(10000);
  pacer.update('busy');
  expect(await step()).toBe(5000);
  pacer.update('good');
  expect(await step()).toBe(5000);
  pacer.update('hold');
  for (let i = 0; i < 3; i++) {
    expect(await step()).toBe(5000);
    pacer.update('good');
  }
  expect(await step()).toBe(7500);
  pacer.update('poor');
  pacer.update('start');
  expect(await step()).toBe(1250);
  await reader.cancel();
  expect(vi.getTimerCount()).toBe(0);
});

it('取消在队列中等待的读取会取消原流，不牵连另一份文件', async () => {
  vi.useFakeTimers();
  const pacer = createFilePacer();
  const abort = new AbortController();
  const cancel = vi.fn();
  pacer.update('poor');
  const first = pacer.stream(source(5000), new AbortController().signal).getReader();
  expect((await first.read()).value?.length).toBe(1250);
  const queued = pacer.stream(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(2000)); }, cancel,
  }), abort.signal).getReader();
  const pending = queued.read();
  await vi.advanceTimersByTimeAsync(5);
  abort.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(cancel).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  pacer.update('off');
  expect((await first.read()).value?.length).toBe(3750);
  expect((await first.read()).done).toBe(true);
});

it('通话分段校验内容范围、按需读取下一段，离房后一次取完剩余部分', async () => {
  updateFileTraffic('poor');
  const signal = new AbortController().signal;
  const calls: string[] = [];
  try {
    const response = await fetchFileDownload(100_000, signal, async range => {
      calls.push(range!);
      const [start, end] = range!.slice(6).split('-').map(Number);
      return new Response(new Uint8Array(end - start + 1), {
        status: 206, headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/100000' },
      });
    });
    const reader = response.body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(32768);
    expect(calls).toEqual(['bytes=0-32767']);
    updateFileTraffic('off');
    expect((await reader.read()).value?.byteLength).toBe(67232);
    expect((await reader.read()).done).toBe(true);
    expect(calls).toEqual(['bytes=0-32767', 'bytes=32768-99999']);
  } finally { updateFileTraffic('off'); }
});

it('第一段可兼容完整响应，后续重复返回整份文件或分段错位不能拼接', async () => {
  updateFileTraffic('poor');
  const signal = new AbortController().signal;
  try {
    const full = new Response(new Uint8Array(65536));
    expect(await fetchFileDownload(65536, signal, async () => full)).toBe(full);
    for (const second of [new Response(new Uint8Array(65536)),
      new Response(new Uint8Array(32768), { status: 206, headers: { 'Content-Range': 'bytes 0-32767/65536' } })]) {
      const response = await fetchFileDownload(65536, signal, async range => range === 'bytes=0-32767'
        ? new Response(new Uint8Array(32768), { status: 206, headers: { 'Content-Range': 'bytes 0-32767/65536' } }) : second);
      await expect(response.arrayBuffer()).rejects.toThrow('分段不完整');
    }
  } finally { updateFileTraffic('off'); }
});

it('弱网空闲恢复不超过起步速率，解除保护后下一份文件不再分段', () => {
  const pacer = createFilePacer();
  pacer.update('poor');
  expect(pacer.rangeBytes()).toBe(32768);
  for (let i = 0; i < 24; i++) pacer.update('good');
  expect(pacer.rangeBytes()).toBe(250000);
  pacer.update('off');
  expect(pacer.rangeBytes()).toBe(Infinity);
});

it('取消正在读取的分段不再拉取下一段', async () => {
  updateFileTraffic('poor');
  const stop = new AbortController();
  const cancel = vi.fn();
  const request = vi.fn(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(3000)); }, cancel,
  }), { status: 206, headers: { 'Content-Range': 'bytes 0-32767/65536' } }));
  try {
    const response = await fetchFileDownload(65536, stop.signal, request);
    const reader = response.body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(3000);
    await reader.cancel();
    expect(cancel).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  } finally { updateFileTraffic('off'); }
});
