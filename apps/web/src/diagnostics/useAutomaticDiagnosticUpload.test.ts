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
  fetchReport.mockClear();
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

async function setup(userId = 'own', server = 'https://example.test', hasSample = true) {
  vi.stubGlobal('window', { lycanDesktop: {
    getServerSettings: async () => ({ apiUrl: server }), getSystemIdleState: idle,
  } });
  const scope = effectScope();
  scopes.push(scope);
  const capturedAt = new Date().toISOString();
  const report = scope.run(() => useAutomaticDiagnosticUpload({ userId, ready: () => ready.value, busy: () => busy.value, digest: () => hasSample ? {
    capturedAt, clientVersion: '0.8.2', sampleCount: 3, peakLossPercent: 2, peakJitterMs: 4,
    disconnectReason: null,
  } : null }))!;
  await Promise.resolve();
  return { ...report, scope };
}

it('默认关闭，启用后避开通话与正在使用的设备，按日限量并隔离授权', async () => {
  const report = await setup();
  expect(report.available.value).toBe(true);
  expect(report.enabled.value).toBe(false);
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
  expect((await setup('someone-else')).enabled.value).toBe(false);
  expect((await setup('own', 'https://other.test')).enabled.value).toBe(false);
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
