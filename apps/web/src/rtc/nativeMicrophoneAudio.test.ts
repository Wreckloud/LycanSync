import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeMicrophoneAudioSession, type NativeMicrophoneDesktopBridge } from './nativeMicrophoneAudio';

class FakePort {
  postMessage = vi.fn();
  close = vi.fn();
}

function createFakes() {
  const port = new FakePort();
  const node = { port, connect: vi.fn(), disconnect: vi.fn() };
  const context = {
    sampleRate: 48_000,
    state: 'running',
    audioWorklet: { addModule: vi.fn(async (_url: string) => {}) },
    createMediaStreamDestination: () => ({ stream: { getAudioTracks: () => [{}] } }),
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => { context.state = 'closed'; }),
  };
  return { context: context as unknown as AudioContext, node: node as unknown as AudioWorkletNode,
    port, addModule: context.audioWorklet.addModule, close: context.close, connect: node.connect, disconnect: node.disconnect };
}

beforeEach(() => vi.stubGlobal('window', new EventTarget()));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function transferPort(sessionId: string, source: EventTarget = window) {
  const port = {};
  window.dispatchEvent(Object.assign(new Event('message'), {
    data: { type: 'lycan-native-microphone-port', sessionId }, source, ports: [port],
  }));
  return port;
}

describe('NativeMicrophoneAudioSession', () => {
  it('音频模块加载与交付进程并行准备，只有音轨就绪后才把先到的端口交给音频线程', async () => {
    const h = cleanupHarness();
    const ready = deferred<void>();
    h.addModule.mockImplementation(() => ready.promise);
    const starting = h.start();
    const port = transferPort('session');
    expect(h.started).toHaveBeenCalledOnce();
    expect(h.port.postMessage).not.toHaveBeenCalled();
    ready.resolve();
    await starting;
    expect(h.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'connect', sessionId: 'session' }, [port]);
    await h.session.stop();
  });

  it('准备期间关麦会关闭先到的端口，迟到的模块不会恢复采集', async () => {
    const h = cleanupHarness();
    const ready = deferred<void>();
    h.addModule.mockImplementation(() => ready.promise);
    const starting = h.start();
    const port = Object.assign(transferPort('session'), { close: vi.fn() });
    await h.session.stop('microphoneButton');
    ready.resolve();
    await expect(starting).rejects.toThrow('microphoneSessionStopped');
    expect(port.close).toHaveBeenCalledOnce();
    expect(h.port.postMessage).not.toHaveBeenCalled();
    expect(h.stopped).toHaveBeenCalledExactlyOnceWith('session', 'microphoneButton');
  });

  it('只把当前窗口和本次会话的端口转交一次，停止后撤销监听', async () => {
    const h = cleanupHarness();
    await h.start();
    transferPort('session', new EventTarget());
    transferPort('old');
    expect(h.port.postMessage).not.toHaveBeenCalled();
    const port = transferPort('session');
    transferPort('session');
    expect(h.port.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'connect', sessionId: 'session' }, [port]);
    await h.session.configure({ inputGain: 0.75, noiseSuppression: true, autoGainControl: true,
      voiceEnhancement: true, echoCancellation: true });
    expect(h.configured).toHaveBeenCalledWith('session', expect.objectContaining({ inputGain: 0.75 }));
    await h.session.stop();
    transferPort('session');
    expect(h.port.postMessage).toHaveBeenCalledOnce();
    expect(h.stopped).toHaveBeenCalledWith('session', 'cleanup');
    expect(h.addModule).toHaveBeenCalledWith(expect.stringContaining('nativeMicrophoneAudio.worklet.js'));
  });

  it('按键只更新发送授权，音频线程与宿主使用同一发言代次', async () => {
    const h = cleanupHarness();
    await h.start();
    for (const held of [true, false, true]) {
      h.session.setTransmission(true, held);
      const epoch = h.transmission.mock.calls.at(-1)![3];
      expect(h.port.postMessage).toHaveBeenLastCalledWith({ type: 'gate', pushToTalk: true, held, epoch });
    }
    expect(h.transmission.mock.calls.at(-1)![3]).toBeGreaterThan(h.transmission.mock.calls[0][3]);
    expect(h.started).toHaveBeenCalledOnce();
    await h.session.stop();
  });

  it('转交失败时立即关闭端口和采集，不等待超时', async () => {
    const h = cleanupHarness();
    await h.start();
    const port = { close: vi.fn() };
    h.port.postMessage.mockImplementation(() => { throw new Error('transfer failed'); });
    window.dispatchEvent(Object.assign(new Event('message'), {
      data: { type: 'lycan-native-microphone-port', sessionId: 'session' }, source: window, ports: [port],
    }));
    await h.session.stop();
    expect(port.close).toHaveBeenCalledOnce();
    expect(h.onError).toHaveBeenCalledWith('microphoneWorkletFailed');
    expect(h.stopped).toHaveBeenCalledOnce();
  });

  it('音频线程异常时通知调用方并关闭会话', async () => {
    const h = cleanupHarness();
    await h.start();
    h.onError.mockImplementation(() => { void h.session.stop('captureFailure'); });
    h.node.onprocessorerror!(new Event('processorerror') as ErrorEvent);
    await h.session.stop();
    expect(h.onError).toHaveBeenCalledWith('microphoneWorkletFailed');
    expect(h.node.onprocessorerror).toBeNull();
    expect(h.stopped).toHaveBeenCalledExactlyOnceWith('session', 'workletFailure');
  });
});

function cleanupHarness(onStopPending?: (confirm: () => Promise<boolean>) => void) {
  const fakes = createFakes();
  const format = { sampleRate: 48000 as const, channels: 1 as const,
    bitsPerSample: 32 as const, nominalChunkMs: 10 as const };
  const started = vi.fn(async () => format);
  const stopped = vi.fn(async () => ({ changed: true }));
  const transmission = vi.fn();
  const configured = vi.fn(async () => ({ changed: true }));
  const removeErrors = vi.fn();
  const track = { stop: vi.fn() };
  const onError = vi.fn();
  let reportError!: () => void;
  const desktop: NativeMicrophoneDesktopBridge = {
    startNativeMicrophone: started,
    setNativeMicrophoneTransmission: transmission,
    stopNativeMicrophone: stopped,
    configureNativeMicrophone: configured,
    onNativeMicrophoneError: (callback) => { reportError = () => callback({ sessionId: 'session', code: 'microphoneDeviceUnavailable' }); return removeErrors; },
  };
  const session = new NativeMicrophoneAudioSession(desktop, { onError, onStopPending,
    createContext: () => fakes.context, createWorkletNode: () => fakes.node,
    createLocalTrack: () => track as never });
  return { ...fakes, format, started, stopped, transmission, configured, removeErrors, track, onError, session,
    start: () => session.start('session', { inputGain: 1, noiseSuppression: true, autoGainControl: true, voiceEnhancement: true, echoCancellation: true }), reportError: () => reportError() };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

describe('NativeMicrophoneAudioSession cleanup failures', () => {
  it('仅复核超时的原生会话，不重复关闭音轨和音频上下文', async () => {
    const pending = vi.fn();
    const h = cleanupHarness(pending);
    await h.start();
    const timeout = new Error("Error invoking remote method 'media:native-microphone:stop': Error: microphoneCaptureStopFailed");
    h.stopped.mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout);
    await h.session.stop('microphoneCard');
    expect(pending).toHaveBeenCalledOnce();
    const confirm = pending.mock.calls[0][0];
    expect(await confirm()).toBe(false);
    expect(await confirm()).toBe(true);
    expect(h.stopped.mock.calls).toEqual(Array(3).fill(['session', 'microphoneCard']));
    expect(h.stopped.mock.invocationCallOrder[0]).toBeLessThan(h.close.mock.invocationCallOrder[0]);
    expect(h.track.stop).toHaveBeenCalledOnce();
    expect(h.close).toHaveBeenCalledOnce();
  });

  it('宿主超时不能掩盖音轨清理失败', async () => {
    const h = cleanupHarness(vi.fn());
    await h.start();
    h.stopped.mockRejectedValueOnce(new Error('microphoneCaptureStopFailed'));
    h.track.stop.mockImplementation(() => { throw new Error('track stop failed'); });
    await expect(h.session.stop()).rejects.toThrow('track stop failed');
  });

  it.each(['context', 'native', 'both'] as const)('attempts every cleanup when %s fails and shares the failed stop promise', async (failure) => {
    const harness = cleanupHarness();
    await harness.start();
    const contextError = new Error('context close failed');
    const nativeError = new Error('native stop failed');
    if (failure !== 'native') harness.close.mockRejectedValue(contextError);
    if (failure !== 'context') harness.stopped.mockRejectedValue(nativeError);
    const stopping = harness.session.stop();
    expect(harness.session.stop()).toBe(stopping);
    if (failure === 'both') {
      await expect(stopping).rejects.toMatchObject({ name: 'AggregateError', errors: [contextError, nativeError] });
    } else await expect(stopping).rejects.toBe(failure === 'context' ? contextError : nativeError);
    expect(harness.removeErrors).toHaveBeenCalledOnce();
    expect(harness.port.close).toHaveBeenCalledOnce();
    expect(harness.disconnect).toHaveBeenCalledOnce();
    expect(harness.track.stop).toHaveBeenCalledOnce();
    expect(harness.close).toHaveBeenCalledOnce();
    expect(harness.stopped).toHaveBeenCalledOnce();
    expect(harness.onError).not.toHaveBeenCalled();
    await expect(harness.session.stop()).rejects.toBeDefined();
    expect(harness.stopped).toHaveBeenCalledOnce();
  });

  it.each(['listener', 'port', 'node'] as const)('已停止采集、音轨和上下文后，%s 清理失败只报告一次', async failure => {
    const harness = cleanupHarness();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await harness.start();
    const release = { listener: harness.removeErrors, port: harness.port.close, node: harness.disconnect }[failure];
    release.mockImplementation(() => { throw new Error(failure); });
    await harness.session.stop();
    harness.reportError();
    await harness.session.stop();
    expect(warn).toHaveBeenCalledOnce();
    expect(harness.onError).not.toHaveBeenCalled();
    expect(harness.disconnect).toHaveBeenCalledOnce();
    expect(harness.track.stop).toHaveBeenCalledOnce();
    expect(harness.close).toHaveBeenCalledOnce();
    expect(harness.stopped).toHaveBeenCalledOnce();
  });

  it('辅助清理失败不能掩盖原生停止失败', async () => {
    const h = cleanupHarness();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await h.start();
    h.port.close.mockImplementation(() => { throw new Error('port failed'); });
    h.stopped.mockRejectedValue(new Error('native stop failed'));
    await expect(h.session.stop()).rejects.toThrow('native stop failed');
  });

  it('原生明确拒绝重复采集时只清理页面资源，不向另一个会话发送停止', async () => {
    const h = cleanupHarness();
    h.started.mockRejectedValue(new Error('Error: microphoneCaptureAlreadyRunning'));
    h.stopped.mockRejectedValue(new Error('microphoneCaptureSessionMismatch'));
    await expect(h.start()).rejects.toThrow('microphoneCaptureAlreadyRunning');
    await h.session.stop();
    expect(h.stopped).not.toHaveBeenCalled();
    expect(h.track.stop).toHaveBeenCalledOnce();
    expect(h.close).toHaveBeenCalledOnce();
  });

  it.each([true, false])('取消先于启动回复，只有明确未取得设备才能忽略会话不匹配（被占用=%s）', async busy => {
    const h = cleanupHarness();
    const reply = deferred<void>();
    h.started.mockImplementation(async () => {
      await reply.promise;
      if (busy) throw new Error('Error: microphoneCaptureAlreadyRunning');
      return h.format;
    });
    h.stopped.mockRejectedValue(new Error('Error: microphoneCaptureSessionMismatch'));
    const starting = h.start().catch((error: Error) => error);
    // 交付请求现在先于音轨创建。此用例覆盖音轨已存在但采集回复仍在途的取消。
    await vi.waitFor(() => expect(h.session.track).toBe(h.track));
    const stopping = h.session.stop('test');
    const result = stopping.catch((error: Error) => error);
    await vi.waitFor(() => expect(h.stopped).toHaveBeenCalledOnce());
    reply.resolve();
    if (busy) {
      expect(await result).toBeUndefined();
      expect(await starting).toMatchObject({ message: 'Error: microphoneCaptureAlreadyRunning' });
    } else {
      expect(await result).toMatchObject({ message: 'Error: microphoneCaptureSessionMismatch' });
      expect(await starting).toBeInstanceOf(AggregateError);
    }
    expect(h.track.stop).toHaveBeenCalledOnce();
    expect(h.close).toHaveBeenCalledOnce();
  });

  it('requests native stop before pending startup completes and still waits for cleanup acknowledgement', async () => {
    const harness = cleanupHarness();
    const nativeReady = deferred<typeof harness.format>();
    const startRequested = deferred<void>();
    const stopRequested = deferred<void>();
    const stopAcknowledged = deferred<{ changed: boolean }>();
    harness.started.mockImplementation(() => { startRequested.resolve(); return nativeReady.promise; });
    harness.stopped.mockImplementation(() => { stopRequested.resolve(); return stopAcknowledged.promise; });
    const starting = harness.start();
    const startResult = starting.catch((error: unknown) => error);
    await startRequested.promise;
    const stopping = harness.session.stop('microphoneButton');
    let finished = false;
    void stopping.then(() => { finished = true; });
    await stopRequested.promise;
    expect(finished).toBe(false);
    expect(harness.session.stop('leave')).toBe(stopping);
    expect(harness.stopped).toHaveBeenCalledExactlyOnceWith('session', 'microphoneButton');
    stopAcknowledged.resolve({ changed: true });
    await stopping;
    nativeReady.resolve(harness.format);
    expect(await startResult).toMatchObject({ message: 'microphoneSessionStopped' });
    expect(harness.stopped).toHaveBeenCalledOnce();
    expect(harness.onError).not.toHaveBeenCalled();
  });

  it('preserves startup and cleanup errors together', async () => {
    const harness = cleanupHarness();
    const startupError = new Error('worklet initialization failed');
    const cleanupError = new Error('context close failed');
    harness.addModule.mockRejectedValue(startupError);
    harness.close.mockRejectedValue(cleanupError);
    await expect(harness.start()).rejects.toMatchObject({ name: 'AggregateError', errors: [startupError, cleanupError] });
    expect(harness.removeErrors).toHaveBeenCalledOnce();
    expect(harness.close).toHaveBeenCalledOnce();
    expect(harness.started).toHaveBeenCalledOnce();
    expect(harness.stopped).toHaveBeenCalledExactlyOnceWith('session', 'startFailure');
    expect(harness.port.postMessage).not.toHaveBeenCalled();
  });

  it('observes failed cleanup after a capture error without reporting an intentional stop as a new capture fault', async () => {
    const harness = cleanupHarness();
    await harness.start();
    const logged = deferred<void>();
    const log = vi.spyOn(console, 'error').mockImplementation(() => { logged.resolve(); });
    const error = new Error('native stop failed');
    harness.stopped.mockRejectedValue(error);
    harness.reportError();
    await logged.promise;
    await expect(harness.session.stop()).rejects.toBe(error);
    harness.reportError();
    expect(harness.onError).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.any(String), error);
    expect(harness.stopped).toHaveBeenCalledOnce();
  });
});
