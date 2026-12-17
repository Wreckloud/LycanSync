import { effectScope, ref } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAutomaticDiagnosticUpload } from './useAutomaticDiagnosticUpload';

const scopes: ReturnType<typeof effectScope>[] = [];
const preferences = new Map<string, string>();
const idle = vi.fn();
const fetchReport = vi.fn(async (_path: string, _init: RequestInit) => new Response(null, { status: 204 }));
const busy = ref(false);
const ready = ref(true);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
  busy.value = false;
  ready.value = true;
  preferences.clear();
  idle.mockReset().mockResolvedValue({ state: 'idle', idleSeconds: 300 });
  fetchReport.mockReset();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => preferences.get(key) ?? null,
    setItem: (key: string, value: string) => preferences.set(key, value),
  });
  vi.stubGlobal('fetch', fetchReport);
});
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.stop());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup(userId = 'own', server = 'https://example.test', hasSample = true, recordFailures = true) {
  vi.stubGlobal('window', { lycanDesktop: {
    getServerSettings: async () => ({ apiUrl: server }), getSystemIdleState: idle,
  } });
  const scope = effectScope();
  scopes.push(scope);
  const capturedAt = new Date().toISOString();
  const report = scope.run(() => useAutomaticDiagnosticUpload({ userId, recordFailures: () => recordFailures,
    ready: () => ready.value, busy: () => busy.value, digest: () => hasSample ? {
    capturedAt, clientVersion: '0.8.2', sampleCount: 3, peakLossPercent: 2, peakJitterMs: 4,
    disconnectReason: null,
  } : null }))!;
  await Promise.resolve();
  return { ...report, scope };
}

it('测试版默认开启，手动关闭后保留选择，开启后避开通话与正在使用的设备', async () => {
  const report = await setup();
  expect(report.available.value).toBe(true);
  expect(report.enabled.value).toBe(true);
  report.setEnabled(false);
  expect((await setup()).enabled.value).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(idle).not.toHaveBeenCalled();
  report.setEnabled(true);
  busy.value = true;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(idle).not.toHaveBeenCalled();
  busy.value = false;
  idle.mockResolvedValueOnce({ state: 'active', idleSeconds: 0 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchReport).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(1));
  const [url, init] = fetchReport.mock.calls[0];
  expect(url).toBe('/api/diagnostics/reports/automatic');
  const text = await new Response((init.body as Blob).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  expect(JSON.parse(text)).toMatchObject({ samples: [], automaticSummary: { peakLossPercent: 2, peakJitterMs: 4 } });
  expect(text).not.toMatch(/notes|savedReports|own|example\.test/);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchReport).toHaveBeenCalledTimes(1);
  expect((await setup('someone-else')).enabled.value).toBe(true);
  expect((await setup('own', 'https://other.test')).enabled.value).toBe(true);
});

it('同日多次启动和重新开关都保留已发送时间，满 24 小时后才可再次上传', async () => {
  const first = await setup();
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(1));
  const lastSent = first.sentAt.value;
  first.scope.stop();
  for (let count = 0; count < 3; count++) {
    const reopened = await setup();
    expect(reopened.sentAt.value).toBe(lastSent);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchReport).toHaveBeenCalledTimes(1);
    reopened.setEnabled(false);
    reopened.scope.stop();
  }
  const disabled = await setup();
  expect(disabled.enabled.value).toBe(false);
  expect(disabled.sentAt.value).toBe(lastSent);
  disabled.setEnabled(true);
  await vi.advanceTimersByTimeAsync(lastSent + 24 * 60 * 60_000 - Date.now() - 1);
  expect(fetchReport).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(2));
});

it('重开等应用准备完成后发送上一轮摘要，无需等系统闲置', async () => {
  const previous = await setup();
  previous.setEnabled(true);
  previous.scope.stop();
  ready.value = false;
  await setup('own', 'https://example.test', false);
  idle.mockResolvedValue({ state: 'active', idleSeconds: 0 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchReport).not.toHaveBeenCalled();
  ready.value = true;
  await vi.advanceTimersByTimeAsync(4_999);
  expect(fetchReport).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(1));
  expect(idle).not.toHaveBeenCalled();
});

it('启动时忙碌则耗掉一次启动机会，之后仍须系统闲置，关闭时取消正在准备的发送', async () => {
  const previous = await setup();
  previous.setEnabled(true);
  previous.scope.stop();
  const current = await setup('own', 'https://example.test', false);
  busy.value = true;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(fetchReport).not.toHaveBeenCalled();
  expect(idle).not.toHaveBeenCalled();
  busy.value = false;
  let resolveIdle!: (value: { state: string; idleSeconds: number }) => void;
  idle.mockImplementationOnce(() => new Promise(resolve => { resolveIdle = resolve; }));
  await vi.advanceTimersByTimeAsync(60_000);
  current.setEnabled(false);
  resolveIdle({ state: 'idle', idleSeconds: 500 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchReport).not.toHaveBeenCalled();
  expect(JSON.parse([...preferences.values()][0])).toMatchObject({ enabled: false, pending: null });
});

it('离开语音后等忙碌操作结束，活动中的电脑也可发送一次摘要', async () => {
  busy.value = true;
  idle.mockResolvedValue({ state: 'active', idleSeconds: 0 });
  const report = await setup();
  report.afterLeave();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchReport).not.toHaveBeenCalled();
  busy.value = false;
  await vi.advanceTimersByTimeAsync(9_999);
  expect(fetchReport).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(report.sentAt.value).toBeGreaterThan(0));
  report.beginClose();
  await report.flushOnClose();
  expect(fetchReport).toHaveBeenCalledTimes(1);
  expect(idle).not.toHaveBeenCalled();
});

it('正常退出时尝试发送，网络不响应时在退出预算内取消并保留待发摘要', async () => {
  const report = await setup();
  fetchReport.mockImplementationOnce((_path, init) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  }));
  report.beginClose();
  const closing = report.flushOnClose();
  await vi.waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(600);
  await closing;
  expect(fetchReport.mock.calls[0][1].signal?.aborted).toBe(true);
  expect(JSON.parse([...preferences.values()][0])).toMatchObject({ sentAt: 0, pending: { sampleCount: 3 } });
});

it('自动发送关闭时，离房和退出均不发送', async () => {
  const report = await setup();
  report.setEnabled(false);
  report.afterLeave();
  await vi.advanceTimersByTimeAsync(60_000);
  report.beginClose();
  await report.flushOnClose();
  expect(fetchReport).not.toHaveBeenCalled();
});

it('离房等待期间重新忙碌会暂停发送，忙碌结束后重新计时', async () => {
  const report = await setup();
  report.afterLeave();
  await vi.advanceTimersByTimeAsync(9_000);
  busy.value = true;
  await vi.advanceTimersByTimeAsync(61_000);
  expect(fetchReport).not.toHaveBeenCalled();
  busy.value = false;
  await vi.advanceTimersByTimeAsync(9_999);
  expect(fetchReport).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(fetchReport).toHaveBeenCalledTimes(1));
});

const failedWindow = { source: 'window', stage: 'capture', code: 'nativeVideoFirstFrameTimeout' } as const;
const sharedMonitor = { source: 'monitor', stage: 'published', code: 'published' } as const;
const stored = () => JSON.parse([...preferences.values()][0]);

async function failureBody(index = 0) {
  const [url, init] = fetchReport.mock.calls[index];
  expect(url).toBe('/api/diagnostics/reports/share-failure');
  const compressed = init.body as Blob;
  expect(compressed.size).toBeLessThan(1024);
  const text = await new Response(compressed.stream().pipeThrough(new DecompressionStream('gzip'))).text();
  expect(text).not.toMatch(/private|example\.test|sessionId|members|notes|automaticSummary/);
  return JSON.parse(text).shareFailure;
}

it('正常发布不写记录，通话中连续失败只保留首个和最近七个结果，退出时优先发故障', async () => {
  const report = await setup();
  report.recordShareOutcome(sharedMonitor);
  expect(preferences.size).toBe(0);
  busy.value = true;
  report.recordShareOutcome(failedWindow);
  for (let i = 0; i < 30; i++) report.recordShareOutcome({ source: 'monitor', stage: 'publish', code: 'privateTitle' });
  report.recordShareOutcome(sharedMonitor);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(fetchReport).not.toHaveBeenCalled();
  expect(stored().failure.events).toHaveLength(8);
  expect([...preferences.values()][0].length).toBeLessThan(3000);
  report.beginClose();
  busy.value = false;
  await report.flushOnClose();
  const { events } = await failureBody();
  expect(events[0]).toMatchObject(failedWindow);
  expect(events[6].code).toBe('unknown');
  expect(events[7]).toMatchObject(sharedMonitor);
  expect(stored()).toMatchObject({ failure: null, sentAt: 0, pending: { sampleCount: 3 } });
});

it('关闭自动记录后不再补发或保存共享故障', async () => {
  const first = await setup('own', undefined, false);
  first.recordShareOutcome(failedWindow);
  first.scope.stop();
  const next = await setup('own', undefined, false, false);
  next.recordShareOutcome(failedWindow);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchReport).not.toHaveBeenCalled();
  expect(stored().failure).toBeNull();
});

it('模拟强退后跨启动补传，账户和服务器隔离，重试成功保留原始故障', async () => {
  const first = await setup();
  first.recordShareOutcome(failedWindow);
  const saved = stored();
  saved.failure.events[0].title = 'private';
  // 模拟强退只恢复故障当时的记录，不依赖退出时的写入。
  ready.value = false;
  const other = await setup('different');
  const server = await setup('own', 'https://other.test');
  first.scope.stop();
  preferences.set([...preferences.keys()][0], JSON.stringify(saved));
  ready.value = true;
  await vi.advanceTimersByTimeAsync(6_000);
  expect(fetchReport).not.toHaveBeenCalled();
  other.scope.stop();
  server.scope.stop();
  const reopened = await setup('own', undefined, false);
  busy.value = true;
  reopened.recordShareOutcome(sharedMonitor);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(fetchReport).not.toHaveBeenCalled();
  busy.value = false;
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(stored().failure).toBeNull());
  const { events } = await failureBody();
  expect(events).toMatchObject([{ ...failedWindow, afterRestart: false }, { ...sharedMonitor, afterRestart: true }]);
});

it('已有每日摘要仍可发故障，故障限频跨重启，关闭开关清理待发且不再发送', async () => {
  const first = await setup();
  first.afterLeave();
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(first.sentAt.value).toBeGreaterThan(0));
  first.recordShareOutcome(failedWindow);
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.waitFor(() => expect(stored().failure).toBeNull());
  await failureBody(1);
  first.recordShareOutcome(failedWindow);
  first.scope.stop();
  const second = await setup();
  await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
  expect(fetchReport).toHaveBeenCalledTimes(2);
  second.setEnabled(false);
  second.recordShareOutcome(failedWindow);
  expect(stored().failure).toBeNull();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(fetchReport).toHaveBeenCalledTimes(2);
});

it('退出网络无响应时仍只等 600ms，重启用同一编号补交，仅接受 204 回执', async () => {
  const first = await setup('own', undefined, false);
  first.recordShareOutcome(failedWindow);
  const id = stored().failure.id;
  fetchReport.mockImplementationOnce((_path, init) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  }));
  first.beginClose();
  const closing = first.flushOnClose();
  await vi.waitFor(() => expect(fetchReport).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(600);
  await closing;
  expect(fetchReport.mock.calls[0][1].signal?.aborted).toBe(true);
  expect(stored().failure.id).toBe(id);
  fetchReport.mockResolvedValueOnce(new Response('proxy', { status: 200 }));
  const second = await setup('own', undefined, false);
  await vi.advanceTimersByTimeAsync(5000);
  await vi.waitFor(() => expect(second.error.value).not.toBe(''));
  expect(stored().failure.id).toBe(id);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  await vi.waitFor(() => expect(stored().failure).toBeNull());
  expect((await failureBody(2)).id).toBe(id);
});

it('退出已发成功时，重启后仅补充重试结果和原编号，不重发第一次失败', async () => {
  const first = await setup('own', undefined, false);
  first.recordShareOutcome(failedWindow);
  first.beginClose();
  await first.flushOnClose();
  const original = await failureBody();
  expect(stored().failure).toBeNull();
  const next = await setup('own', undefined, false);
  next.recordShareOutcome(sharedMonitor);
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  await vi.waitFor(() => expect(stored().failure).toBeNull());
  const recovery = await failureBody(1);
  expect(recovery.previousId).toBe(original.id);
  expect(recovery.events).toMatchObject([{ ...sharedMonitor, afterRestart: true }]);
  next.recordShareOutcome(sharedMonitor);
  expect(stored().failure).toBeNull();
});

it('超过一天的故障不再补传', async () => {
  const first = await setup('own', undefined, false);
  first.recordShareOutcome(failedWindow);
  first.scope.stop();
  vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
  await setup('own', undefined, false);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(fetchReport).not.toHaveBeenCalled();
  expect(stored().failure).toBeNull();
});
