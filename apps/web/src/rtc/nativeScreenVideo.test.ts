import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeScreenVideoSession, readNativeVideoInput, type NativeVideoDesktopBridge } from './nativeScreenVideo';

type FakeVideoFrame = VideoFrame & { close: ReturnType<typeof vi.fn> };

function createFrame(): FakeVideoFrame {
  return { close: vi.fn() } as unknown as FakeVideoFrame;
}

function createFakeTrack() {
  const track = { isMuted: false, stop: vi.fn(),
    mute: vi.fn(async () => { track.isMuted = true; }),
    unmute: vi.fn(async () => { track.isMuted = false; }),
  };
  return track;
}

function installWindowMessageTarget() {
  const target = new EventTarget() as EventTarget & { postMessage?: () => void };
  target.postMessage = () => {};
  Object.defineProperty(globalThis, 'window', { configurable: true, value: target });
  return target;
}

function dispatchFrame(target: EventTarget, frame: VideoFrame, sessionId?: string) {
  const event = new Event('message');
  Object.defineProperties(event, {
    source: { value: target },
    data: { value: { type: 'lycan-native-screen-frame', ...(sessionId === undefined ? {} : { sessionId }), frame } },
  });
  target.dispatchEvent(event);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, 'window');
});

describe('NativeScreenVideoSession', () => {
  function gameFollowFixture(options: { holdSwitch?: boolean; holdCleanup?: boolean; rejectSwitch?: boolean } = {}) {
    const target = installWindowMessageTarget();
    let reportError!: (failure: { sessionId: string; code: string }) => void;
    let reportSuspension!: (status: { sessionId: string; suspended: boolean }) => void;
    let nextSource: string | null = 'window:1:0';
    let nextSession = 1;
    const switched = deferred<{ sessionId: string; changed: boolean; gameFollowId: string }>();
    const cleanup = deferred<void>();
    const frames: VideoFrame[] = [];
    const track = createFakeTrack();
    const onError = vi.fn();
    const changed = vi.fn(async () => {});
    const changing = vi.fn(() => options.holdCleanup ? cleanup.promise : Promise.resolve());
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'capture-1', changed: true, gameFollowId: 'league-1' })),
      stopNativeVideo: vi.fn(async () => ({ changed: true })), configureNativeVideo: vi.fn(),
      onNativeVideoError: callback => { reportError = callback; return () => {}; },
      onNativeVideoSuspended: callback => { reportSuspension = callback; return () => {}; },
      findNativeGameSource: vi.fn(async () => ({ sourceId: nextSource })),
      endNativeGameFollow: vi.fn(async () => {}),
      switchNativeGameVideo: vi.fn(async () => {
        if (options.rejectSwitch) throw new Error('nativeGameFollowTargetInvalid');
        if (options.holdSwitch) return switched.promise;
        return { sessionId: `capture-${++nextSession}`, changed: true, gameFollowId: 'league-1' };
      }),
    };
    const generator = { writable: new WritableStream<VideoFrame>({ write: frame => { frames.push(frame); } }), stop: vi.fn() };
    const session = new NativeScreenVideoSession(desktop, { maxFps: 60,
      captureSettings: { hideBorder: true, hideCursor: false, followGame: 'league' },
      createGenerator: () => generator as never, createLocalTrack: () => track as never,
      onError, onGameSourceChanging: changing, onGameSourceChanged: changed });
    const start = async () => {
      const ready = session.start('window:1:0');
      await vi.advanceTimersByTimeAsync(0);
      dispatchFrame(target, createFrame(), 'capture-1');
      await ready;
      await vi.advanceTimersByTimeAsync(0);
    };
    return { session, desktop, generator, target, frames, track, onError, changing, changed, start, switched, cleanup,
      next: (id: string | null) => { nextSource = id; },
      suspend: (suspended: boolean) => reportSuspension({ sessionId: 'capture-1', suspended }),
      frame: (id: string) => dispatchFrame(target, createFrame(), id),
      closeTarget: (id: string) => reportError({ sessionId: id, code: 'captureTargetClosed' }) };
  }

  it('快速恢复后旧暂停失败不结束共享，待写帧仍等当前恢复完成', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture();
    await f.start();
    const pause = deferred<void>();
    const resume = deferred<void>();
    f.track.mute.mockReturnValueOnce(pause.promise);
    f.track.unmute.mockReturnValueOnce(resume.promise);
    f.suspend(true);
    f.suspend(false);
    f.frame('capture-1');
    pause.reject(new Error('superseded'));
    await vi.advanceTimersByTimeAsync(0);
    expect(f.onError).not.toHaveBeenCalled();
    expect(f.frames).toHaveLength(1);
    resume.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames).toHaveLength(2);
    expect(f.desktop.stopNativeVideo).not.toHaveBeenCalled();
    await f.session.stop();
  });

  it('当前暂停失败仍停止共享并释放原生会话', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture();
    await f.start();
    f.track.mute.mockRejectedValueOnce(new Error('mute failed'));
    f.suspend(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.onError).toHaveBeenCalledExactlyOnceWith('nativeVideoSuspensionFailed');
    expect(f.desktop.stopNativeVideo).toHaveBeenCalledExactlyOnceWith('capture-1');
  });

  it('大厅与对局切换保留同一轨道，新首帧到达后才恢复声音，旧来源关闭不终止共享', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture();
    await f.start();
    const track = f.session.track;
    f.next(null);
    await vi.advanceTimersByTimeAsync(1500);
    expect(f.changing).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
    f.next('window:2:0');
    await vi.advanceTimersByTimeAsync(750);
    expect(f.changing).toHaveBeenCalledOnce();
    expect(f.changed).not.toHaveBeenCalled();
    f.frame('capture-1');
    expect(f.changed).not.toHaveBeenCalled();
    f.frame('capture-2');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.changed).toHaveBeenLastCalledWith('window:2:0', 'capture-2');
    expect(f.session.track).toBe(track);
    expect(f.generator.stop).not.toHaveBeenCalled();
    f.closeTarget('capture-2');
    f.next('window:1:0');
    await vi.advanceTimersByTimeAsync(750);
    f.frame('capture-3');
    await vi.advanceTimersByTimeAsync(0);
    expect(f.changed).toHaveBeenLastCalledWith('window:1:0', 'capture-3');
    expect(f.onError).not.toHaveBeenCalled();
    await f.session.stop();
    expect(f.desktop.stopNativeVideo).toHaveBeenLastCalledWith('capture-3');
    expect(f.desktop.endNativeGameFollow).toHaveBeenCalledWith('league-1');
  });

  it('慢换窗期间只同步暂停，继续替换和释放待确认帧', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture({ holdSwitch: true });
    await f.start();
    f.next('window:2:0');
    await vi.advanceTimersByTimeAsync(750);
    const replaced = createFrame();
    dispatchFrame(f.target, replaced, 'capture-2');
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.track.isMuted).toBe(true);
    expect(f.frames).toHaveLength(1);
    expect(replaced.close).not.toHaveBeenCalled();
    const latest = createFrame();
    dispatchFrame(f.target, latest, 'capture-2');
    expect(replaced.close).toHaveBeenCalledOnce();
    f.switched.resolve({ sessionId: 'capture-2', changed: true, gameFollowId: 'league-1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(latest.close).toHaveBeenCalledOnce();
    expect(f.track.isMuted).toBe(false);
    expect(f.frames).toEqual([expect.anything(), latest]);
    expect(f.changed).toHaveBeenCalledWith('window:2:0', 'capture-2');
    expect(f.onError).not.toHaveBeenCalled();
    expect(f.generator.stop).not.toHaveBeenCalled();
    await f.session.stop();
  });

  it('声音清理期间主动停止，迟到清理不得启动下一局', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture({ holdCleanup: true });
    await f.start();
    f.next('window:2:0');
    await vi.advanceTimersByTimeAsync(750);
    await f.session.stop();
    f.cleanup.resolve();
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.desktop.switchNativeGameVideo).not.toHaveBeenCalled();
    expect(f.desktop.stopNativeVideo).toHaveBeenLastCalledWith('capture-1');
    expect(f.changed).not.toHaveBeenCalled();
  });

  it('新来源启动期间停止，等待真实响应并清理新会话，不恢复声音', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture({ holdSwitch: true });
    await f.start();
    f.next('window:2:0');
    await vi.advanceTimersByTimeAsync(750);
    const stopping = f.session.stop();
    f.switched.resolve({ sessionId: 'late-capture', gameFollowId: 'league-1', changed: true });
    await stopping;
    expect(f.desktop.stopNativeVideo).toHaveBeenLastCalledWith('late-capture');
    expect(f.changed).not.toHaveBeenCalled();
    expect(f.onError).not.toHaveBeenCalled();
  });

  it('切换请求在停止旧来源之前被拒绝，最终仍清理旧会话', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture({ rejectSwitch: true });
    await f.start();
    f.next('window:2:0');
    await vi.advanceTimersByTimeAsync(750);
    await f.session.stop();
    expect(f.onError).toHaveBeenCalledExactlyOnceWith('nativeGameFollowFailed');
    expect(f.desktop.stopNativeVideo).toHaveBeenLastCalledWith('capture-1');
  });

  it('候选消失后恢复大厅的画面和声音回调，随后仍可切到对局', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture();
    await f.start();
    try {
      vi.mocked(f.desktop.switchNativeGameVideo!).mockResolvedValueOnce({ sessionId: 'capture-1', changed: false, gameFollowId: 'league-1' });
      f.next('window:2:0');
      await vi.advanceTimersByTimeAsync(750);
      expect(f.onError).not.toHaveBeenCalled();
      expect(f.track.isMuted).toBe(false);
      expect(f.changed).toHaveBeenCalledExactlyOnceWith('window:1:0', 'capture-1');
      f.frame('capture-1');
      await vi.advanceTimersByTimeAsync(0);
      expect(f.frames).toHaveLength(2);
      expect(f.desktop.stopNativeVideo).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(750);
      f.frame('capture-2');
      await vi.advanceTimersByTimeAsync(0);
      expect(f.changed).toHaveBeenLastCalledWith('window:2:0', 'capture-2');
    } finally { await f.session.stop(); }
  });

  it('保留的大厅已最小化时保持暂停，无需等新首帧', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture();
    await f.start();
    try {
      vi.mocked(f.desktop.switchNativeGameVideo!).mockResolvedValueOnce({
        sessionId: 'capture-1', changed: false, gameFollowId: 'league-1', suspended: true,
      });
      f.next('window:2:0');
      await vi.advanceTimersByTimeAsync(750);
      expect(f.changed).toHaveBeenCalledExactlyOnceWith('window:1:0', 'capture-1');
      expect(f.track.isMuted).toBe(true);
      f.next('window:1:0');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.onError).not.toHaveBeenCalled();
      expect(f.desktop.stopNativeVideo).not.toHaveBeenCalled();
    } finally { await f.session.stop(); }
  });

  it('窗口退出后短暂等待不报错，三十秒没有可用窗口才正常结束，停止后不轮询', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture();
    await f.start();
    f.closeTarget('capture-1');
    f.next(null);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(f.onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.onError).toHaveBeenCalledExactlyOnceWith('captureTargetClosed');
    await f.session.stop();
    const lookups = vi.mocked(f.desktop.findNativeGameSource!).mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.desktop.findNativeGameSource).toHaveBeenCalledTimes(lookups);
  });

  it('初次启动途中停止也撤销迟到返回的游戏跟随授权', async () => {
    vi.useFakeTimers();
    const f = gameFollowFixture();
    const started = deferred<{ sessionId: string; changed: boolean; gameFollowId: string }>();
    vi.mocked(f.desktop.startNativeVideo).mockReturnValue(started.promise);
    const ready = expect(f.session.start('window:1:0')).rejects.toThrow('nativeVideoSessionStopped');
    const stopped = f.session.stop();
    started.resolve({ sessionId: 'late-capture', changed: true, gameFollowId: 'late-follow' });
    await stopped;
    await ready;
    expect(f.desktop.endNativeGameFollow).toHaveBeenCalledWith('late-follow');
    expect(f.desktop.stopNativeVideo).toHaveBeenCalledWith('late-capture');
  });

  it('启动中停止等待主进程的真实结果，不因超过旧的1.5秒而残留失败，迟到轨道不发布', async () => {
    vi.useFakeTimers();
    installWindowMessageTarget();
    const starting = deferred<{ sessionId: string; changed: boolean }>();
    const stopNativeVideo = vi.fn(async () => ({ changed: true }));
    vi.stubGlobal('MediaStream', class {});
    const generator = Object.assign(new EventTarget(), {
      kind: 'video', getSettings: () => ({}), getConstraints: () => ({}),
      writable: new WritableStream<VideoFrame>(), stop: vi.fn(),
    });
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(), startNativeVideo: () => starting.promise, stopNativeVideo,
      configureNativeVideo: vi.fn(), onNativeVideoError: () => () => {}, onNativeVideoSuspended: () => () => {},
    };
    const session = new NativeScreenVideoSession(desktop, { maxFps: 60,
      createGenerator: () => generator as never });
    const ready = expect(session.start('window:1:0')).rejects.toThrow('nativeVideoSessionStopped');
    let stopped = false;
    const stopping = session.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(2000);
    expect(stopped).toBe(false);
    expect(generator.stop).toHaveBeenCalledOnce();
    starting.resolve({ changed: true, sessionId: 'late-start' });
    await stopping;
    await ready;
    expect(stopNativeVideo).toHaveBeenCalledExactlyOnceWith('late-start');
    expect(desktop.recordScreenShareStartupTiming).not.toHaveBeenCalled();
  });

  it('首帧未送达时记录失败阶段，确认原生停止后新会话仍能接收画面', async () => {
    vi.useFakeTimers();
    const target = installWindowMessageTarget();
    let sequence = 0;
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: `attempt-${++sequence}`, changed: true })),
      stopNativeVideo: vi.fn(async () => ({ changed: true })), configureNativeVideo: vi.fn(),
      onNativeVideoError: () => () => {}, onNativeVideoSuspended: () => () => {},
    };
    const createSession = () => new NativeScreenVideoSession(desktop, { maxFps: 60, firstFrameTimeoutMs: 100,
      createGenerator: () => ({ writable: new WritableStream<VideoFrame>(), stop: vi.fn() }) as never,
      createLocalTrack: () => ({ stop: vi.fn() }) as never });
    const failed = createSession();
    const rejected = expect(failed.start('window:1:0')).rejects.toThrow('nativeVideoFirstFrameTimeout');
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(desktop.recordScreenShareStartupTiming).toHaveBeenCalledWith('attempt-1', 'screenVideoStartupFailed',
      expect.any(Number), { code: 'nativeVideoFirstFrameTimeout' });
    expect(desktop.stopNativeVideo).toHaveBeenCalledExactlyOnceWith('attempt-1');
    const next = createSession();
    const ready = next.start('window:1:0');
    await vi.advanceTimersByTimeAsync(0);
    dispatchFrame(target, createFrame(), 'attempt-2');
    await expect(ready).resolves.toBe(next.track);
    await next.stop();
  });

  it.each([0, 15, 90, 144, 181, 30.5, NaN, Infinity])('拒绝未开放的目标帧率 %s，且不创建页面视频资源', (maxFps) => {
    const createGenerator = vi.fn();
    expect(() => new NativeScreenVideoSession({} as NativeVideoDesktopBridge, { maxFps, createGenerator }))
      .toThrow('invalidNativeVideoFrameRate');
    expect(createGenerator).not.toHaveBeenCalled();
  });

  it('启动命令失败时清理轨道和监听，不遗留未处理的首帧拒绝', async () => {
    installWindowMessageTarget();
    const removeErrorListener = vi.fn();
    const removeSuspensionListener = vi.fn();
    const stopGenerator = vi.fn();
    const stopTrack = vi.fn(() => stopGenerator());
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: async () => { throw new Error('obsWindowRuntimeUnavailable'); },
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: async () => ({ changed: true }),
      onNativeVideoError: () => removeErrorListener,
      onNativeVideoSuspended: () => removeSuspensionListener,
    };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 60,
      createGenerator: () => ({ writable: new WritableStream<VideoFrame>(), stop: stopGenerator }) as never,
      createLocalTrack: () => ({ stop: stopTrack }) as never,
    });
    await expect(session.start('window:1:0')).rejects.toThrow('obsWindowRuntimeUnavailable');
    await session.stop();
    // 跨过拒绝检查时机；Vitest 会将未观察的首帧 Promise 拒绝判为失败。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stopGenerator).toHaveBeenCalledOnce();
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(removeErrorListener).toHaveBeenCalledOnce();
    expect(removeSuspensionListener).toHaveBeenCalledOnce();
    expect(desktop.stopNativeVideo).not.toHaveBeenCalled();
  });

  it('诊断区分真实帧提交、写入背压和暂停丢帧，停止后撤销轨道统计', async () => {
    const target = installWindowMessageTarget();
    const writeGate = deferred<void>();
    const writes: VideoFrame[] = [];
    let suspended!: (status: { sessionId: string; suspended: boolean }) => void;
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: async () => ({ sessionId: 'diagnostic-session', changed: true }),
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: async () => ({ changed: true }),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: (callback) => { suspended = callback; return () => {}; },
    };
    let now = 100;
    const session = new NativeScreenVideoSession(desktop, { maxFps: 120, now: () => now,
      createGenerator: () => ({ writable: new WritableStream<VideoFrame>({ write: (frame) => {
        writes.push(frame);
        if (writes.length === 1) return writeGate.promise;
      } }),
        stop: vi.fn() }) as never,
      createLocalTrack: (track) => ({ ...createFakeTrack(), mediaStreamTrack: track }) as never,
    });
    const track = session.track.mediaStreamTrack;
    expect(readNativeVideoInput({} as MediaStreamTrack)).toBeNull();
    const ready = session.start('window:1:0');
    await Promise.resolve();
    now = 125;
    dispatchFrame(target, createFrame(), 'diagnostic-session');
    await ready;
    const dropped = createFrame();
    const latest = createFrame();
    dispatchFrame(target, dropped, 'diagnostic-session');
    dispatchFrame(target, latest, 'diagnostic-session');
    dispatchFrame(target, createFrame(), 'old-session');
    expect(readNativeVideoInput(track)).toMatchObject({ receivedFrames: 3, submittedFrames: 1,
      backpressureDroppedFrames: 1, completedWrites: 0, pendingWrite: true, firstFrameMs: 25 });
    expect(desktop.recordScreenShareStartupTiming).toHaveBeenCalledExactlyOnceWith('diagnostic-session', 'screenVideoFirstFrame', 25);
    expect(dropped.close).toHaveBeenCalledOnce();
    expect(latest.close).not.toHaveBeenCalled();
    now += 12;
    writeGate.resolve();
    await vi.waitFor(() => expect(readNativeVideoInput(track)?.pendingWrite).toBe(false));
    expect(writes[1]).toBe(latest);
    expect(latest.close).toHaveBeenCalledOnce();
    suspended({ sessionId: 'diagnostic-session', suspended: true });
    dispatchFrame(target, createFrame(), 'diagnostic-session');
    expect(readNativeVideoInput(track)).toMatchObject({ receivedFrames: 4, submittedFrames: 2,
      suspendedDroppedFrames: 1, completedWrites: 2, backpressureDroppedFrames: 1, totalPendingMs: 12, totalWriteMs: 12 });
    expect(desktop.recordScreenShareStartupTiming).toHaveBeenCalledOnce();
    await session.stop();
    expect(readNativeVideoInput(track)).toBeNull();
    expect(desktop.stopNativeVideo).toHaveBeenCalledOnce();
  });

  it('uses visible dimensions through aligned textures, portrait resizing and already-correct frames', async () => {
    const target = installWindowMessageTarget();
    const frames: VideoFrame[] = [];
    const createAdjustedFrame = vi.fn((frame: VideoFrame, init: VideoFrameInit) =>
      Object.assign({}, frame, init, { close: vi.fn() }) as FakeVideoFrame);
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'resize-session', changed: true })),
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: () => () => {},
    };
    let now = 0;
    const captureSettings = { hideCursor: true, hideBorder: false, windowMethod: 'auto' as const };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 30,
      captureSettings,
      now: () => now,
      createAdjustedFrame,
      createGenerator: () => ({
        writable: new WritableStream<VideoFrame>({ write: (frame) => { frames.push(frame); } }),
        stop: vi.fn(),
      }) as never,
      createLocalTrack: () => ({ stop: vi.fn() } as never),
    });
    const ready = session.start('window:1:0');
    await Promise.resolve();
    expect(desktop.startNativeVideo).toHaveBeenCalledWith('window:1:0', 30, captureSettings, { width: 1920, height: 1080 }, undefined);
    expect(session.frameDimensions).toBeUndefined();
    const sizes = [
      { width: 1920, height: 1080, displayWidth: 1920, displayHeight: 1088 },
      { width: 800, height: 1048, displayWidth: 1920, displayHeight: 1088 },
      { width: 1200, height: 600, displayWidth: 1920, displayHeight: 1088 },
      { width: 1200, height: 600, displayWidth: 1200, displayHeight: 600 },
    ];
    for (const [index, size] of sizes.entries()) {
      now = index * 50;
      const original = Object.assign(createFrame(), {
        codedWidth: 1920, codedHeight: 1088, timestamp: now * 1000,
        displayWidth: size.displayWidth, displayHeight: size.displayHeight,
        visibleRect: { x: 0, y: 0, width: size.width, height: size.height },
      });
      dispatchFrame(target, original, 'resize-session');
      await ready;
      await vi.waitFor(() => expect(frames).toHaveLength(index + 1));
      const output = frames[index];
      expect(output.displayWidth).toBe(size.width);
      expect(output.displayHeight).toBe(size.height);
      expect(session.frameDimensions).toEqual({ width: size.width, height: size.height });
      expect(output.visibleRect).toEqual(original.visibleRect);
      expect(output.codedWidth).toBe(1920);
      expect(output.codedHeight).toBe(1088);
      expect(output.timestamp).toBe(original.timestamp);
      await vi.waitFor(() => expect(output.close).toHaveBeenCalledOnce());
      expect(original.close).toHaveBeenCalledOnce();
      if (index < 3) {
        expect(createAdjustedFrame).toHaveBeenLastCalledWith(original, {
          displayWidth: size.width, displayHeight: size.height,
        });
      } else {
        expect(output).toBe(original);
      }
    }
    expect(createAdjustedFrame).toHaveBeenCalledTimes(3);
    await session.stop();
  });

  it('releases the original frame and stops capture if display metadata adjustment fails', async () => {
    const target = installWindowMessageTarget();
    const onError = vi.fn();
    const write = vi.fn();
    const stopNativeVideo = vi.fn(async () => ({ changed: true }));
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'adjustment-fails', changed: true })),
      stopNativeVideo,
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: () => () => {},
    };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 30,
      onError,
      createAdjustedFrame: () => { throw new Error('frame adjustment failed'); },
      createGenerator: () => ({
        writable: new WritableStream<VideoFrame>({ write }),
        stop: vi.fn(),
      }) as never,
      createLocalTrack: () => ({ stop: vi.fn() } as never),
    });
    const ready = session.start('window:1:0');
    const rejected = expect(ready).rejects.toThrow('nativeVideoFrameAdjustmentFailed');
    await Promise.resolve();
    const original = Object.assign(createFrame(), {
      displayWidth: 1920, displayHeight: 1088,
      visibleRect: { x: 0, y: 0, width: 800, height: 1048 },
    });
    dispatchFrame(target, original, 'adjustment-fails');
    await rejected;
    await session.stop();
    expect(original.close).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith('nativeVideoFrameAdjustmentFailed');
    expect(stopNativeVideo).toHaveBeenCalledWith('adjustment-fails');
  });

  it('waits for an actual VideoFrame before exposing a publishable track and releases it on stop', async () => {
    const target = installWindowMessageTarget();
    const frames: VideoFrame[] = [];
    const generator = {
      contentHint: '',
      writable: new WritableStream<VideoFrame>({ write: (frame) => { frames.push(frame); } }),
      stop: vi.fn(),
    };
    const track = { stop: vi.fn(() => generator.stop()) };
    const started = vi.fn(async () => ({ sessionId: 'session-1', changed: true }));
    const stopped = vi.fn(async () => ({ changed: true }));
    let helperError: ((failure: { sessionId: string; code: string }) => void) | undefined;
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: started,
      stopNativeVideo: stopped,
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: (callback) => {
        helperError = callback;
        return () => { helperError = undefined; };
      },
      onNativeVideoSuspended: () => () => {},
    };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 30,
      createGenerator: () => generator as never,
      createLocalTrack: () => track as never,
    });

    const ready = session.start('monitor:1:0');
    await Promise.resolve();
    const frame = createFrame();
    dispatchFrame(target, frame, 'session-1');
    expect(await ready).toBe(track);
    expect(started).toHaveBeenCalledWith('monitor:1:0', 30, { hideCursor: false, hideBorder: false }, { width: 1920, height: 1080 }, undefined);
    expect(frames).toEqual([frame]);
    expect(frame.close).toHaveBeenCalledOnce();

    await session.stop();
    await session.stop();
    expect(generator.stop).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(stopped).toHaveBeenCalledWith('session-1');
    expect(helperError).toBeUndefined();
  });

  it('accepts only the matching session frame, including a frame received before start resolves', async () => {
    const target = installWindowMessageTarget();
    let finishStart!: (value: { sessionId: string; changed: boolean }) => void;
    const frames: VideoFrame[] = [];
    const generator = {
      contentHint: '',
      writable: new WritableStream<VideoFrame>({ write: (frame) => { frames.push(frame); } }),
      stop: vi.fn(),
    };
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: () => new Promise((resolve) => { finishStart = resolve; }),
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: () => () => {},
    };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 60,
      createGenerator: () => generator as never,
      createLocalTrack: () => ({ stop: vi.fn() } as never),
    });
    const ready = session.start('monitor:1:0');
    await Promise.resolve();

    const oldFrame = createFrame();
    const missingIdFrame = createFrame();
    dispatchFrame(target, oldFrame, 'older-session');
    dispatchFrame(target, missingIdFrame);
    expect(missingIdFrame.close).toHaveBeenCalledOnce();

    const firstFrame = createFrame();
    dispatchFrame(target, firstFrame, 'new-session');
    expect(oldFrame.close).toHaveBeenCalledOnce();
    expect(firstFrame.close).not.toHaveBeenCalled();
    finishStart({ sessionId: 'new-session', changed: true });
    await vi.waitFor(() => expect(session.captureSessionId).toBe('new-session'));
    const lateOldFrame = createFrame();
    dispatchFrame(target, lateOldFrame, 'older-session');
    expect(lateOldFrame.close).toHaveBeenCalledOnce();
    await expect(ready).resolves.toBeTruthy();
    await vi.waitFor(() => expect(frames).toEqual([firstFrame]));
    await session.stop();
  });

  it('stops local resources immediately and keeps a rejected native stop visible on repeated calls', async () => {
    const target = installWindowMessageTarget();
    const removeListener = vi.spyOn(target, 'removeEventListener');
    const nativeStop = deferred<{ changed: boolean }>();
    const stopNativeVideo = vi.fn(() => nativeStop.promise);
    const generator = {
      contentHint: '',
      writable: new WritableStream<VideoFrame>(),
      stop: vi.fn(),
    };
    const track = { stop: vi.fn(() => generator.stop()) };
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'stop-fails', changed: true })),
      stopNativeVideo,
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: () => () => {},
    };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 60,
      createGenerator: () => generator as never,
      createLocalTrack: () => track as never,
    });
    const ready = session.start('monitor:1:0');
    await Promise.resolve();
    const first = createFrame();
    dispatchFrame(target, first, 'stop-fails');
    await ready;

    const stopping = session.stop();
    expect(generator.stop).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(stopNativeVideo).toHaveBeenCalledWith('stop-fails'));
    const lateFrame = createFrame();
    dispatchFrame(target, lateFrame, 'stop-fails');
    expect(lateFrame.close).toHaveBeenCalledOnce();
    const nextFrame = createFrame();
    dispatchFrame(target, nextFrame, 'next-session');
    expect(nextFrame.close).not.toHaveBeenCalled();

    nativeStop.reject(new Error('videoStopFailed'));
    await expect(stopping).rejects.toThrow('videoStopFailed');
    expect(removeListener).toHaveBeenCalledWith('message', expect.any(Function));
    await expect(session.stop()).rejects.toThrow('videoStopFailed');
    expect(stopNativeVideo).toHaveBeenCalledOnce();
    stopNativeVideo.mockResolvedValueOnce({ changed: true });
    await Promise.all([session.stop(true), session.stop(true)]);
    expect(stopNativeVideo).toHaveBeenCalledTimes(2);
    expect(generator.stop).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    dispatchFrame(target, nextFrame, 'next-session');
    expect(nextFrame.close).not.toHaveBeenCalled();
  });

  it.each([30, 60, 120])('目标 %s FPS 写入空闲后立即送出最新帧，不在页面重复限帧', async (maxFps) => {
    const target = installWindowMessageTarget();
    let finishWrite!: () => void;
    const writes: VideoFrame[] = [];
    const generator = {
      contentHint: '',
      writable: new WritableStream<VideoFrame>({
        write: (frame) => {
          writes.push(frame);
          return new Promise<void>((resolve) => { finishWrite = resolve; });
        },
      }),
      stop: vi.fn(),
    };
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'session-2', changed: true })),
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: () => () => {},
    };
    let now = 0;
    const session = new NativeScreenVideoSession(desktop, {
      maxFps,
      now: () => now,
      createGenerator: () => generator as never,
      createLocalTrack: () => ({ stop: vi.fn() } as never),
    });
    const ready = session.start('window:1:0');
    await Promise.resolve();

    const first = createFrame();
    dispatchFrame(target, first, 'session-2');
    const pending = createFrame();
    dispatchFrame(target, pending, 'session-2');
    expect(pending.close).not.toHaveBeenCalled();
    expect(writes).toEqual([first]);

    await ready;
    expect(desktop.startNativeVideo).toHaveBeenCalledWith('window:1:0', maxFps, { hideCursor: false, hideBorder: false }, { width: 1920, height: 1080 }, undefined);
    expect(first.close).not.toHaveBeenCalled();
    finishWrite();
    await vi.waitFor(() => expect(writes).toEqual([first, pending]));
    expect(first.close).toHaveBeenCalledOnce();
    finishWrite();
    await vi.waitFor(() => expect(pending.close).toHaveBeenCalledOnce());
    now = 5;
    const next = createFrame();
    dispatchFrame(target, next, 'session-2');
    await vi.waitFor(() => expect(writes).toEqual([first, pending, next]));
    finishWrite();
    await session.stop();
  });

  it.each(['expired', 'suspended', 'stopped'])('写入恢复时释放失效的待交付帧：%s', async (state) => {
    const target = installWindowMessageTarget();
    const writeGate = deferred<void>();
    const write = vi.fn(() => writeGate.promise);
    let suspend!: (status: { sessionId: string; suspended: boolean }) => void;
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: async () => ({ sessionId: 'pending-session', changed: true }),
      stopNativeVideo: async () => ({ changed: true }),
      configureNativeVideo: async () => ({ changed: true }),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: (callback) => { suspend = callback; return () => {}; },
    };
    let now = 0;
    const session = new NativeScreenVideoSession(desktop, { maxFps: 30, now: () => now,
      createGenerator: () => ({ writable: new WritableStream<VideoFrame>({ write }), stop: vi.fn() }) as never,
      createLocalTrack: () => createFakeTrack() as never,
    });
    const ready = session.start('window:1:0');
    await Promise.resolve();
    const first = createFrame();
    const pending = createFrame();
    dispatchFrame(target, first, 'pending-session');
    await ready;
    dispatchFrame(target, pending, 'pending-session');
    if (state === 'suspended') suspend({ sessionId: 'pending-session', suspended: true });
    if (state === 'stopped') void session.stop();
    if (state === 'expired') now = 101;
    writeGate.resolve();
    await vi.waitFor(() => expect(first.close).toHaveBeenCalledOnce());
    expect(pending.close).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledExactlyOnceWith(first, expect.anything());
    await session.stop();
  });

  it('30 FPS 来源遇到 45 毫秒慢写入时，交付速率接近写入容量', async () => {
    vi.useFakeTimers();
    const target = installWindowMessageTarget();
    const write = vi.fn(() => new Promise<void>(resolve => setTimeout(resolve, 45)));
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: async () => ({ sessionId: 'cadence-session', changed: true }),
      stopNativeVideo: async () => ({ changed: true }),
      configureNativeVideo: async () => ({ changed: true }),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: () => () => {},
    };
    const session = new NativeScreenVideoSession(desktop, { maxFps: 30, now: () => Date.now(),
      createGenerator: () => ({ writable: new WritableStream<VideoFrame>({ write }), stop: vi.fn() }) as never,
      createLocalTrack: (track) => ({ mediaStreamTrack: track, stop: vi.fn() }) as never,
    });
    const ready = session.start('window:1:0');
    await Promise.resolve();
    for (let index = 0; index < 30; index++) {
      dispatchFrame(target, createFrame(), 'cadence-session');
      await vi.advanceTimersByTimeAsync(33);
    }
    await ready;
    const result = readNativeVideoInput(session.track.mediaStreamTrack);
    expect(result).toMatchObject({ receivedFrames: 30, submittedFrames: 23, completedWrites: 22, backpressureDroppedFrames: 7 });
    const stopped = session.stop();
    await vi.advanceTimersByTimeAsync(45);
    await stopped;
  });

  it.each([60, 120])('目标 %s FPS 的帧保持来源比例并按所选尺寸缩小', async (maxFps) => {
    const target = installWindowMessageTarget();
    const writes: VideoFrame[] = [];
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'quality-session', changed: true })),
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: () => () => {},
    };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps, resolution: { width: 1280, height: 720 },
      createAdjustedFrame: (frame, init) => Object.assign({}, frame, init, { close: vi.fn() }),
      createGenerator: () => ({ writable: new WritableStream<VideoFrame>({ write: (frame) => { writes.push(frame); } }), stop: vi.fn() }) as never,
      createLocalTrack: () => ({ stop: vi.fn() }) as never,
    });
    const ready = session.start('window:1:0');
    await Promise.resolve();
    const frame = Object.assign(createFrame(), {
      displayWidth: 1920, displayHeight: 1080, timestamp: 1,
      visibleRect: { x: 0, y: 0, width: 1920, height: 1080 },
    });
    dispatchFrame(target, frame, 'quality-session');
    await ready;
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    expect(desktop.startNativeVideo).toHaveBeenCalledWith('window:1:0', maxFps, { hideCursor: false, hideBorder: false }, { width: 1280, height: 720 }, undefined);
    expect(writes[0].displayWidth).toBe(1280);
    expect(writes[0].displayHeight).toBe(720);
    expect(frame.close).toHaveBeenCalledOnce();
    await session.stop();
  });

  it('stops the helper when it reports an output failure', async () => {
    installWindowMessageTarget();
    const stopNativeVideo = vi.fn(async () => ({ changed: true }));
    let reportError!: (failure: { sessionId: string; code: string }) => void;
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'session-3', changed: true })),
      stopNativeVideo,
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: (callback) => {
        reportError = callback;
        return () => {};
      },
      onNativeVideoSuspended: () => () => {},
    };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 60,
      createGenerator: () => ({
        contentHint: '',
        writable: new WritableStream<VideoFrame>(),
        stop: vi.fn(),
      }) as never,
      createLocalTrack: () => ({ stop: vi.fn() } as never),
    });
    const ready = session.start('monitor:1:0');
    await Promise.resolve();
    reportError({ sessionId: 'session-3', code: 'sharedTextureImportFailed' });
    await expect(ready).rejects.toThrow('sharedTextureImportFailed');
    await session.stop();
    expect(stopNativeVideo).toHaveBeenCalledWith('session-3');
  });

  it('ignores a late window-close event from an older capture session', async () => {
    const target = installWindowMessageTarget();
    const onError = vi.fn();
    let reportError!: (failure: { sessionId: string; code: string }) => void;
    const stopNativeVideo = vi.fn(async () => ({ changed: true }));
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'current-session', changed: true })),
      stopNativeVideo,
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: (callback) => {
        reportError = callback;
        return () => {};
      },
      onNativeVideoSuspended: () => () => {},
    };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 60,
      onError,
      createGenerator: () => ({
        contentHint: '',
        writable: new WritableStream<VideoFrame>(),
        stop: vi.fn(),
      }) as never,
      createLocalTrack: () => ({ stop: vi.fn() } as never),
    });
    const ready = session.start('window:1:0');
    await Promise.resolve();
    dispatchFrame(target, createFrame(), 'current-session');
    await ready;

    reportError({ sessionId: 'old-session', code: 'captureTargetClosed' });
    expect(onError).not.toHaveBeenCalled();
    expect(stopNativeVideo).not.toHaveBeenCalled();

    reportError({ sessionId: 'current-session', code: 'captureTargetClosed' });
    expect(onError).toHaveBeenCalledWith('captureTargetClosed');
    await session.stop();
    expect(stopNativeVideo).toHaveBeenCalledWith('current-session');
  });

  it('暂停期间只变更轨道状态，恢复时保留真实帧间隔', async () => {
    vi.useFakeTimers();
    const target = installWindowMessageTarget();
    const frames: VideoFrame[] = [];
    const adjustedFrames: VideoFrame[] = [];
    const onError = vi.fn();
    let reportSuspension!: (status: { sessionId: string; suspended: boolean }) => void;
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'window-session', changed: true })),
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: (callback) => {
        reportSuspension = callback;
        return () => {};
      },
    };
    let now = 10_000;
    const track = createFakeTrack();
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 30,
      now: () => now,
      onError,
      createAdjustedFrame: (frame, init) => {
        const adjusted = Object.assign({}, frame, init, { close: vi.fn() });
        adjustedFrames.push(adjusted);
        return adjusted;
      },
      createGenerator: () => ({
        contentHint: '',
        writable: new WritableStream<VideoFrame>({ write: (frame) => { frames.push(frame); } }),
        stop: vi.fn(),
      }) as never,
      createLocalTrack: () => track as never,
    });
    const ready = session.start('window:1:0');
    await Promise.resolve();
    dispatchFrame(target, Object.assign(createFrame(), { displayWidth: 800, displayHeight: 500, timestamp: 100_000 }), 'window-session');
    await ready;

    reportSuspension({ sessionId: 'old-session', suspended: true });
    expect(track.mute).not.toHaveBeenCalled();
    reportSuspension({ sessionId: 'window-session', suspended: true });
    now = 12_000;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(track.isMuted).toBe(true);
    expect(frames).toHaveLength(1);
    const staleFrame = createFrame();
    dispatchFrame(target, staleFrame, 'window-session');
    expect(staleFrame.close).toHaveBeenCalledOnce();

    reportSuspension({ sessionId: 'window-session', suspended: false });
    now = 12_200;
    const resumedFrame = Object.assign(createFrame(), {
      timestamp: 2_300_000, displayWidth: 1280, displayHeight: 720,
      visibleRect: { x: 0, y: 0, width: 800, height: 500 },
    });
    dispatchFrame(target, resumedFrame, 'window-session');
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(track.isMuted).toBe(false);
    expect(resumedFrame.close).toHaveBeenCalledOnce();
    expect(frames[1]).toBe(adjustedFrames[0]);
    expect(adjustedFrames[0].timestamp).toBe(2_300_000);
    expect(adjustedFrames[0].displayWidth).toBe(800);
    expect(adjustedFrames[0].displayHeight).toBe(500);
    expect(adjustedFrames).toHaveLength(1);
    await vi.waitFor(() => expect(adjustedFrames[0].close).toHaveBeenCalledOnce());
    const nextFrame = Object.assign(createFrame(), { timestamp: 2_333_333, displayWidth: 800, displayHeight: 500 });
    dispatchFrame(target, nextFrame, 'window-session');
    await vi.waitFor(() => expect(frames).toHaveLength(3));
    expect(frames[2].timestamp! - frames[1].timestamp!).toBe(33_333);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(frames).toHaveLength(3);
    expect(onError).not.toHaveBeenCalled();
    await session.stop();
  });

  it('已有真实帧写入受阻时，也能同步暂停且不产生新视频帧', async () => {
    vi.useFakeTimers();
    const target = installWindowMessageTarget();
    const pendingWrite = deferred<void>();
    const writes: VideoFrame[] = [];
    let reportSuspension!: (status: { sessionId: string; suspended: boolean }) => void;
    const generator = {
      contentHint: '',
      writable: new WritableStream<VideoFrame>({
        write: (frame) => {
          writes.push(frame);
          return pendingWrite.promise;
        },
      }),
      stop: vi.fn(() => pendingWrite.reject(new Error('stopped'))),
    };
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'busy-session', changed: true })),
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: (callback) => { reportSuspension = callback; return () => {}; },
    };
    const track = createFakeTrack();
    track.stop.mockImplementation(() => generator.stop());
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 30,
      createGenerator: () => generator as never,
      createLocalTrack: () => track as never,
    });
    const ready = session.start('window:1:0');
    await Promise.resolve();
    dispatchFrame(target, Object.assign(createFrame(), { timestamp: 100_000 }), 'busy-session');
    await ready;
    reportSuspension({ sessionId: 'busy-session', suspended: true });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(track.isMuted).toBe(true);
    expect(writes).toHaveLength(1);
    await session.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(writes).toHaveLength(1);
    expect(desktop.stopNativeVideo).toHaveBeenCalledWith('busy-session');
  });

  it.each([true, false])('最小化时可发布暂停状态，恢复后的真实首帧到达=%s', async receivesFrame => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const target = installWindowMessageTarget();
    let finishStart!: (value: { sessionId: string; changed: boolean }) => void;
    let reportSuspension!: (status: { sessionId: string; suspended: boolean }) => void;
    const frames: VideoFrame[] = [];
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: () => new Promise((resolve) => { finishStart = resolve; }),
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: (callback) => {
        reportSuspension = callback;
        return () => {};
      },
    };
    const track = createFakeTrack();
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 30, firstFrameTimeoutMs: 100, onError,
      createGenerator: () => ({
        contentHint: '',
        writable: new WritableStream<VideoFrame>({ write: frame => { frames.push(frame); } }),
        stop: vi.fn(),
      }) as never,
      createLocalTrack: () => track as never,
    });
    const ready = session.start('window:1:0');
    reportSuspension({ sessionId: 'early-session', suspended: true });
    finishStart({ sessionId: 'early-session', changed: true });
    expect(await ready).toBe(track);
    expect(track.isMuted).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(onError).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
    expect(desktop.recordScreenShareStartupTiming).not.toHaveBeenCalled();
    reportSuspension({ sessionId: 'early-session', suspended: false });
    if (receivesFrame) dispatchFrame(target, createFrame(), 'early-session');
    await vi.advanceTimersByTimeAsync(101);
    if (receivesFrame) {
      expect(track.isMuted).toBe(false);
      expect(frames).toHaveLength(1);
      expect(desktop.recordScreenShareStartupTiming).toHaveBeenCalledWith('early-session', 'screenVideoFirstFrame', expect.any(Number));
      expect(onError).not.toHaveBeenCalled();
    } else {
      expect(onError).toHaveBeenCalledWith('nativeVideoFirstFrameTimeout');
      expect(desktop.recordScreenShareStartupTiming).toHaveBeenCalledExactlyOnceWith('early-session',
        'screenVideoRuntimeFailed', undefined, { code: 'nativeVideoFirstFrameTimeout' });
    }
    await session.stop();
  });

  it('keeps a writer interruption caused by an explicit stop quiet', async () => {
    const target = installWindowMessageTarget();
    let interruptWrite!: (error: Error) => void;
    const onError = vi.fn();
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'session-stop', changed: true })),
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: () => () => {},
    };
    const generator = {
      contentHint: '',
      writable: new WritableStream<VideoFrame>({
        write: () => new Promise<void>((_resolve, reject) => { interruptWrite = reject; }),
      }),
      stop: vi.fn(() => interruptWrite(new Error('track stopped'))),
    };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 60,
      onError,
      createGenerator: () => generator as never,
      createLocalTrack: () => ({ stop: () => generator.stop() } as never),
    });
    const ready = session.start('monitor:1:0');
    await Promise.resolve();
    dispatchFrame(target, createFrame(), 'session-stop');
    await ready;

    await session.stop();
    await Promise.resolve();
    expect(onError).not.toHaveBeenCalled();
    expect(desktop.stopNativeVideo).toHaveBeenCalledWith('session-stop');
  });

  it('reports a genuine writer failure while the session is running', async () => {
    const target = installWindowMessageTarget();
    const onError = vi.fn();
    const desktop: NativeVideoDesktopBridge = {
      recordScreenShareStartupTiming: vi.fn(),
      startNativeVideo: vi.fn(async () => ({ sessionId: 'session-write-error', changed: true })),
      stopNativeVideo: vi.fn(async () => ({ changed: true })),
      configureNativeVideo: vi.fn(async () => ({ changed: true })),
      onNativeVideoError: () => () => {},
      onNativeVideoSuspended: () => () => {},
    };
    const session = new NativeScreenVideoSession(desktop, {
      maxFps: 60,
      onError,
      createGenerator: () => ({
        contentHint: '',
        writable: new WritableStream<VideoFrame>({ write: () => Promise.reject(new Error('real write failure')) }),
        stop: vi.fn(),
      }) as never,
      createLocalTrack: () => ({ stop: vi.fn() } as never),
    });
    const ready = session.start('window:1:0');
    await Promise.resolve();
    dispatchFrame(target, createFrame(), 'session-write-error');
    await ready;
    await Promise.resolve();

    expect(onError).toHaveBeenCalledWith('nativeVideoTrackWriteFailed');
    expect(session.readDiagnostics().writeFailures).toBe(1);
    await session.stop();
  });
});
