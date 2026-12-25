import { effectScope, nextTick, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useClientUpdate } from './useClientUpdate';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}

const current: StartupUpdateState = { phase: 'ready', version: '0.0.9', supported: true, autoUpdate: true, message: '当前已是最新版本' };
const available: StartupUpdateState = { ...current, nextVersion: '0.0.10', message: '发现新版' };

async function setup(initial = current) {
  const scope = effectScope();
  const active = ref(true);
  let listener!: (state: StartupUpdateState) => void;
  const removeListener = vi.fn();
  const bridge = {
    getUpdateState: vi.fn(async () => initial),
    checkUpdates: vi.fn(async () => initial),
    restartForUpdate: vi.fn(async () => {}),
    onUpdateState: vi.fn((callback: typeof listener) => { listener = callback; return removeListener; }),
  };
  const update = scope.run(() => useClientUpdate(bridge, () => active.value))!;
  await nextTick();
  await nextTick();
  bridge.checkUpdates.mockResolvedValue(available);
  return { scope, active, bridge, update, notify: (state: StartupUpdateState) => listener(state), removeListener };
}

describe('设置页手动检查更新', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('进入和切回设置只读本地状态，不访问更新源', async () => {
    const { scope, active, bridge, update } = await setup();
    active.value = false; await nextTick();
    active.value = true; await nextTick();
    expect(bridge.getUpdateState).toHaveBeenCalledOnce();
    expect(bridge.checkUpdates).not.toHaveBeenCalled();
    expect(update.dialogOpen.value).toBe(false);
    scope.stop();
  });

  it('立即打开并检查，快响应在 800ms 后展示，不因双击重复请求', async () => {
    const { scope, bridge, update } = await setup({ ...current, autoUpdate: false });
    const first = update.check();
    expect(update.dialogOpen.value).toBe(true);
    expect(bridge.checkUpdates).toHaveBeenCalledOnce();
    await first;
    vi.advanceTimersByTime(799);
    await update.check();
    await update.restart();
    expect(update.checking.value).toBe(true);
    expect(bridge.checkUpdates).toHaveBeenCalledOnce();
    expect(bridge.restartForUpdate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(update.checking.value).toBe(false);
    scope.stop();
  });

  it('慢请求关闭后仍可接收状态，迟到结果不重开、不执行更新', async () => {
    const { scope, bridge, update } = await setup();
    const delayed = deferred<StartupUpdateState>();
    bridge.checkUpdates.mockReturnValueOnce(delayed.promise);
    const request = update.check();
    vi.advanceTimersByTime(1000);
    expect(update.checking.value).toBe(true);
    update.cancel();
    delayed.resolve(available);
    await request;
    await update.restart();
    expect(update.dialogOpen.value).toBe(false);
    expect(bridge.restartForUpdate).not.toHaveBeenCalled();
    scope.stop();
  });

  it('发现新版只显示确认，用户确认后才申请重启；重复确认只执行一次', async () => {
    const { scope, update, bridge } = await setup();
    await update.check();
    vi.advanceTimersByTime(800);
    expect(update.dialogOpen.value).toBe(true);
    expect(update.state.value?.nextVersion).toBe('0.0.10');
    expect(bridge.restartForUpdate).not.toHaveBeenCalled();
    await update.restart();
    await update.restart();
    expect(bridge.restartForUpdate).toHaveBeenCalledOnce();
    expect(update.busy.value).toBe(false);
    expect(update.dialogOpen.value).toBe(false);
    scope.stop();
  });

  it('取消继续使用当前版本，不重启；再次检查可以重新确认', async () => {
    const { scope, update, bridge } = await setup();
    await update.check();
    vi.advanceTimersByTime(800);
    update.cancel();
    await update.restart();
    expect(bridge.restartForUpdate).not.toHaveBeenCalled();
    expect(update.state.value?.nextVersion).toBe('0.0.10');
    await update.check();
    vi.advanceTimersByTime(800);
    expect(update.dialogOpen.value).toBe(true);
    expect(update.state.value?.nextVersion).toBe('0.0.10');
    scope.stop();
  });

  it('没有新版或检查失败时不询问重启，不伪造可更新状态', async () => {
    const { scope, update, bridge } = await setup();
    bridge.checkUpdates.mockResolvedValueOnce(current);
    await update.check();
    vi.advanceTimersByTime(800);
    expect(update.dialogOpen.value).toBe(true);
    expect(update.state.value?.nextVersion).toBeUndefined();
    await update.restart();
    bridge.checkUpdates.mockResolvedValueOnce({ ...available, error: true, message: '检查失败' });
    await update.check();
    vi.advanceTimersByTime(800);
    expect(update.error.value).toBe('检查失败');
    await update.restart();
    bridge.checkUpdates.mockRejectedValueOnce(new Error('IPC failed'));
    await update.check();
    vi.advanceTimersByTime(800);
    expect(update.error.value).toContain('无法检查更新');
    expect(bridge.restartForUpdate).not.toHaveBeenCalled();
    scope.stop();
  });

  it('检查期间切栏再返回，迟到结果不重新弹出确认', async () => {
    const { scope, update, bridge, active } = await setup();
    const delayed = deferred<StartupUpdateState>();
    bridge.checkUpdates.mockReturnValueOnce(delayed.promise);
    const checking = update.check();
    await update.check();
    vi.advanceTimersByTime(800);
    expect(bridge.checkUpdates).toHaveBeenCalledOnce();
    active.value = false;
    await nextTick();
    active.value = true;
    await nextTick();
    delayed.resolve(available);
    await checking;
    expect(update.dialogOpen.value).toBe(false);
    scope.stop();
  });

  it('更新失败就近报错，重新检查后允许重试', async () => {
    const { scope, update, bridge } = await setup();
    await update.check();
    vi.advanceTimersByTime(800);
    bridge.restartForUpdate.mockRejectedValueOnce(new Error('restart failed'));
    await update.restart();
    expect(update.error.value).toContain('无法完成更新');
    expect(update.dialogOpen.value).toBe(true);
    await update.restart();
    expect(bridge.restartForUpdate).toHaveBeenCalledOnce();
    expect(update.busy.value).toBe(false);
    await update.check();
    vi.advanceTimersByTime(800);
    expect(update.dialogOpen.value).toBe(true);
    expect(update.state.value?.nextVersion).toBe('0.0.10');
    scope.stop();
  });

  it('销毁后忽略迟到结果并移除状态监听', async () => {
    const { scope, update, bridge, removeListener, notify } = await setup();
    const delayed = deferred<StartupUpdateState>();
    bridge.checkUpdates.mockReturnValueOnce(delayed.promise);
    const checking = update.check();
    scope.stop();
    delayed.resolve(available);
    await checking;
    notify(available);
    expect(update.dialogOpen.value).toBe(false);
    expect(removeListener).toHaveBeenCalledOnce();
    expect(bridge.restartForUpdate).not.toHaveBeenCalled();
  });

  it('初次读取期间切回客户端复用请求，始终不联网检查', async () => {
    const scope = effectScope();
    const active = ref(true);
    const delayed = deferred<StartupUpdateState>();
    const bridge = { getUpdateState: vi.fn(() => delayed.promise), checkUpdates: vi.fn(async () => current),
      restartForUpdate: async () => {}, onUpdateState: () => () => {} };
    const update = scope.run(() => useClientUpdate(bridge, () => active.value))!;
    try {
      active.value = false; await nextTick();
      active.value = true; await nextTick();
      expect(bridge.getUpdateState).toHaveBeenCalledOnce();
      expect(update.state.value).toBeUndefined();
      delayed.resolve(current);
      await nextTick();
      expect(bridge.checkUpdates).not.toHaveBeenCalled();
      expect(update.state.value).toEqual(current);
    } finally { scope.stop(); }
  });

  it('初始状态读取的迟到快照不会覆盖已收到的新状态', async () => {
    const scope = effectScope();
    const delayed = deferred<StartupUpdateState>();
    let listener!: (state: StartupUpdateState) => void;
    const bridge = { getUpdateState: () => delayed.promise,
      checkUpdates: async () => available, restartForUpdate: async () => {},
      onUpdateState: (callback: typeof listener) => { listener = callback; return () => {}; } };
    const update = scope.run(() => useClientUpdate(bridge, () => true))!;
    listener(available);
    delayed.resolve(current);
    await nextTick();
    expect(update.state.value).toEqual(available);
    scope.stop();
  });

  it('浏览器或不支持更新的入口不执行检查和重启', async () => {
    const scope = effectScope();
    const browser = scope.run(() => useClientUpdate(undefined, () => true))!;
    await browser.check();
    await browser.restart();
    expect(browser.dialogOpen.value).toBe(false);
    scope.stop();
    const setupDesktop = await setup({ ...current, supported: false });
    await setupDesktop.update.check();
    expect(setupDesktop.bridge.checkUpdates).not.toHaveBeenCalled();
    setupDesktop.scope.stop();
  });
});
