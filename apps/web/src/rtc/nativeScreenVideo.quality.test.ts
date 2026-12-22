import { afterEach, expect, it, vi } from 'vitest';
import { LocalParticipant } from 'livekit-client';
import { NativeScreenVideoSession, type NativeVideoDesktopBridge } from './nativeScreenVideo';

afterEach(() => vi.unstubAllGlobals());

async function createSession(dualLayer = false) {
  const target = new EventTarget();
  vi.stubGlobal('window', target);
  let parameters: RTCRtpSendParameters = {
    transactionId: 'quality-test', codecs: [], headerExtensions: [], rtcp: {},
    degradationPreference: 'maintain-framerate',
    encodings: dualLayer ? [
      { rid: 'q', active: true, maxBitrate: 500_000, maxFramerate: 30, scaleResolutionDownBy: 4 },
      { rid: 'h', active: true, maxBitrate: 12_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 },
    ] : [{ active: true, maxBitrate: 12_000_000, maxFramerate: 60 }],
  };
  const sender = {
    getParameters: () => structuredClone(parameters),
    setParameters: vi.fn(async (next) => { parameters = structuredClone(next); }),
  };
  const desktop: NativeVideoDesktopBridge = {
    recordScreenShareStartupTiming: vi.fn(),
    startNativeVideo: vi.fn(async () => ({ sessionId: 'quality-session', changed: true })),
    stopNativeVideo: vi.fn(async () => ({ changed: true })),
    configureNativeVideo: vi.fn(async () => ({ changed: true })),
    onNativeVideoError: () => () => {}, onNativeVideoSuspended: () => () => {},
  };
  const onError = vi.fn();
  const writes: VideoFrame[] = [];
  const track = { sender, stop: vi.fn(), publishOptions: {
    screenShareEncoding: { maxBitrate: 12_000_000, maxFramerate: 60 },
    degradationPreference: 'maintain-framerate' as RTCDegradationPreference,
  } };
  const session = new NativeScreenVideoSession(desktop, {
    maxFps: 60, onError,
    createAdjustedFrame: (frame, init) => Object.assign({}, frame, init, { close: vi.fn() }),
    createGenerator: () => ({ writable: new WritableStream<VideoFrame>({ write: (frame) => { writes.push(frame); } }), stop: vi.fn() }) as never,
    createLocalTrack: () => track as never,
  });
  const sendFrame = async (width = 1920, height = 1080) => {
    const count = writes.length;
    const frame = { close: vi.fn(), timestamp: count + 1, displayWidth: width, displayHeight: height,
      visibleRect: { x: 0, y: 0, width, height } };
    const event = new Event('message');
    Object.defineProperties(event, { source: { value: target }, data: { value: {
      type: 'lycan-native-screen-frame', sessionId: 'quality-session', frame,
    } } });
    target.dispatchEvent(event);
    await vi.waitFor(() => expect(writes).toHaveLength(count + 1));
    await vi.waitFor(() => expect(writes[count].close).toHaveBeenCalledOnce());
  };
  const ready = session.start('window:1:0');
  await Promise.resolve();
  await sendFrame();
  await ready;
  return { session, desktop, sender, track, onError, writes, sendFrame };
}

it('高码率切到等效自定义档时跳过发送器写入，仍更新重发布参数', async () => {
  const { session, desktop, sender, track } = await createSession(true);
  try {
    await session.configureQuality('highFrameRate');
    const previous = sender.getParameters();
    const previousPublishEncoding = track.publishOptions.screenShareEncoding;
    sender.setParameters.mockClear();

    await session.configureQuality('custom', { resolution: 1080, fps: 60, bitrateMbps: 12 });
    expect(sender.setParameters).not.toHaveBeenCalled();
    expect(desktop.configureNativeVideo).not.toHaveBeenCalled();
    expect(sender.getParameters()).toEqual(previous);
    expect(session.track).toBe(track);
    expect(track.publishOptions.screenShareEncoding).not.toBe(previousPublishEncoding);
    expect(track.publishOptions.screenShareEncoding).toEqual({ maxBitrate: 12_000_000, maxFramerate: 60, priority: 'medium' });
  } finally { await session.stop(); }
});

it('四档预设和自定义依次切换只更新同一轨道的发送参数及后续帧尺寸', async () => {
  const { session, desktop, sender, track, writes, sendFrame } = await createSession();
  try {
    for (const [quality, fps, width, height] of [
      ['highFrameRate', 60, 1920, 1080], ['custom', 30, 1920, 1080],
      ['standard', 60, 1920, 1080], ['economy', 30, 1280, 720],
    ] as const) {
      await session.configureQuality(quality, { resolution: 1080, fps: 30 });
      if (quality === 'highFrameRate') expect(desktop.configureNativeVideo).not.toHaveBeenCalled();
      else expect(desktop.configureNativeVideo).toHaveBeenLastCalledWith('quality-session', fps, { width, height });
      expect(sender.getParameters().encodings[0].maxFramerate).toBe(fps);
      if (quality === 'custom' && fps === 30) expect(sender.getParameters().degradationPreference).toBe('maintain-resolution');
      expect(track.publishOptions.screenShareEncoding.maxFramerate).toBe(fps);
      expect(session.track).toBe(track);
      await sendFrame(2560, 1440);
      expect(writes.at(-1)?.displayWidth).toBe(width);
      expect(writes.at(-1)?.displayHeight).toBe(height);
    }
    expect(desktop.startNativeVideo).toHaveBeenCalledOnce();
    expect(desktop.stopNativeVideo).not.toHaveBeenCalled();
  } finally { await session.stop(); }
});

it('1440p120 传到原生并接收真实尺寸，保留同一轨道及 SDK 的层暂停状态', async () => {
  const { session, desktop, sender, track, sendFrame, writes } = await createSession(true);
  try {
    const parameters = sender.getParameters();
    parameters.encodings[0].active = false;
    await sender.setParameters(parameters);
    await session.configureQuality('custom', { resolution: 1440, fps: 120 });
    expect(desktop.configureNativeVideo).toHaveBeenLastCalledWith('quality-session', 120, { width: 2560, height: 1440 });
    expect(sender.getParameters().encodings).toEqual([
      { rid: 'q', active: false, maxBitrate: 500_000, maxFramerate: 30, scaleResolutionDownBy: 5 },
      { rid: 'h', active: true, maxBitrate: 36_000_000, maxFramerate: 120, scaleResolutionDownBy: 1 },
    ]);
    await sendFrame(2560, 1440);
    expect([writes.at(-1)?.displayWidth, writes.at(-1)?.displayHeight]).toEqual([2560, 1440]);
    await sendFrame(800, 600);
    expect([writes.at(-1)?.displayWidth, writes.at(-1)?.displayHeight]).toEqual([800, 600]);
    expect(session.track).toBe(track);
    expect(desktop.startNativeVideo).toHaveBeenCalledOnce();
    vi.mocked(desktop.configureNativeVideo).mockRejectedValueOnce(new Error('resize failed'));
    await expect(session.configureQuality('economy')).rejects.toThrow('resize failed');
    expect(desktop.configureNativeVideo).toHaveBeenLastCalledWith('quality-session', 120, { width: 2560, height: 1440 });
    expect(track.publishOptions.screenShareEncoding.maxFramerate).toBe(120);
    expect(sender.getParameters().encodings[1].maxBitrate).toBe(36_000_000);
  } finally { await session.stop(); }
});

it.each([false, true])('按实际画面恢复推荐码率，单层和双层都保留目标帧率（双层 %s）', async dualLayer => {
  const { session, sender, track, sendFrame } = await createSession(dualLayer);
  try {
    await session.configureQuality('custom', { resolution: 1440, fps: 60 });
    // 升档后即使来源仍是原来的 1080p，也要在尺寸稳定后校正预算。
    for (const [width, height, bitrate] of [[1920, 1080, 12_000_000], [2560, 1440, 20_000_000], [1280, 720, 5_000_000]]) {
      await sendFrame(width, height);
      await vi.waitFor(() => {
        expect(sender.getParameters().encodings.at(-1)).toMatchObject({ maxBitrate: bitrate, maxFramerate: 60 });
        expect(track.publishOptions.screenShareEncoding.maxBitrate).toBe(bitrate);
      }, { timeout: 2000 });
    }
  } finally { await session.stop(); }
});

it('自定义 120 帧随实际尺寸调整码率，切回高码率后采用固定预算', async () => {
  const { session, sender, track, sendFrame } = await createSession(true);
  try {
    await session.configureQuality('custom', { resolution: 1440, fps: 120 });
    for (const [width, height, bitrate] of [[1920, 1080, 20_000_000], [2560, 1440, 36_000_000]]) {
      await sendFrame(width, height);
      await vi.waitFor(() => {
        expect(sender.getParameters().encodings.at(-1)).toMatchObject({ maxBitrate: bitrate, maxFramerate: 120 });
        expect(track.publishOptions.screenShareEncoding.maxBitrate).toBe(bitrate);
      }, { timeout: 2000 });
    }
    await session.configureQuality('highFrameRate');
    await sendFrame(1280, 720);
    await vi.waitFor(() => expect(sender.getParameters().encodings[0].scaleResolutionDownBy).toBe(3));
    expect(sender.getParameters().encodings.at(-1)).toMatchObject({ maxBitrate: 12_000_000, maxFramerate: 60 });
  } finally { await session.stop(); }
});

it('保留小窗口的整数缩放比，并同步 SDK 重发布参数', async () => {
  const { session, sender, track, sendFrame } = await createSession(true);
  try {
    await sendFrame(602, 902);
    await session.configureQuality('highFrameRate');
    expect(sender.getParameters().encodings[0].scaleResolutionDownBy).toBe(2);
    expect(track.publishOptions).toMatchObject({ screenShareSimulcastLayers: [{ width: 301, height: 451 }] });
  } finally { await session.stop(); }
});

it('从三层标准档热切推荐后，缩小来源也同步重发布的低层上限', async () => {
  const { session, sender, track, sendFrame } = await createSession(true);
  try {
    const parameters = sender.getParameters();
    parameters.encodings.push({ ...parameters.encodings[1], rid: 'f' });
    parameters.encodings[1].active = false;
    await sender.setParameters(parameters);
    await session.configureQuality('custom', { resolution: 1080, fps: 30 });
    await sendFrame(1280, 720);
    await vi.waitFor(() => {
      expect(sender.getParameters().encodings).toMatchObject([
        { maxBitrate: 500_000 }, { maxBitrate: 1_500_000, active: false }, { maxBitrate: 3_000_000 },
      ]);
      expect(track.publishOptions).toMatchObject({ screenShareSimulcastLayers: [
        { encoding: { maxBitrate: 500_000 } }, { encoding: { maxBitrate: 1_500_000 } },
      ] });
    }, { timeout: 2000 });
  } finally { await session.stop(); }
});

it('窗口连续缩放后只按最终尺寸更新预览层，保留订阅状态和主层预算', async () => {
  const { session, sender, track, sendFrame } = await createSession(true);
  try {
    await session.configureQuality('custom', { resolution: 1080, fps: 60, bitrateMbps: 0.5 });
    const previous = sender.getParameters();
    expect(previous.encodings.map(layer => layer.maxBitrate)).toEqual([250_000, 500_000]);
    previous.encodings[0].active = false;
    await sender.setParameters(previous);
    sender.setParameters.mockClear();
    await sendFrame(900, 600);
    await sendFrame(602, 902);
    await vi.waitFor(() => expect(sender.setParameters).toHaveBeenCalledOnce());
    const current = sender.getParameters();
    expect(current.encodings).toEqual([{ ...previous.encodings[0], scaleResolutionDownBy: 2 }, previous.encodings[1]]);
    expect(track.publishOptions).toMatchObject({ screenShareSimulcastLayers: [
      { width: 301, height: 451, encoding: { maxBitrate: 250_000 } },
    ] });
  } finally { await session.stop(); }
});

it('updates capture and encoder without replacing the track or session, and scales the next frame', async () => {
  const { session, desktop, sender, track, writes, sendFrame } = await createSession();
  try {
    await session.configureQuality('economy');
    expect(desktop.configureNativeVideo).toHaveBeenCalledWith('quality-session', 30, { width: 1280, height: 720 });
    expect(sender.getParameters().encodings[0]).toEqual({ active: true, maxBitrate: 2_500_000, maxFramerate: 30 });
    expect(track.publishOptions.screenShareEncoding.maxBitrate).toBe(2_500_000);
    expect(sender.getParameters().degradationPreference).toBe('maintain-resolution');
    expect(track.publishOptions.degradationPreference).toBe('maintain-resolution');
    expect(session.track).toBe(track);
    expect(session.captureSessionId).toBe('quality-session');
    expect(desktop.startNativeVideo).toHaveBeenCalledOnce();
    expect(desktop.stopNativeVideo).not.toHaveBeenCalled();
    await sendFrame();
    expect(writes.at(-1)?.displayWidth).toBe(1280);
    expect(writes.at(-1)?.displayHeight).toBe(720);
  } finally { await session.stop(); }
});

it('双层切换同时更新主层与缩略层，保持 RID、暂停状态和采集会话', async () => {
  const { session, sender, desktop, track } = await createSession(true);
  try {
    const parameters = sender.getParameters();
    parameters.encodings[0].active = false;
    await sender.setParameters(parameters);
    await session.configureQuality('economy');
    expect(sender.getParameters().encodings).toEqual([
      { rid: 'q', active: false, maxBitrate: 500_000, maxFramerate: 30, scaleResolutionDownBy: 3 },
      { rid: 'h', active: true, maxBitrate: 2_500_000, maxFramerate: 30, scaleResolutionDownBy: 1 },
    ]);
    await session.configureQuality('highFrameRate');
    expect(sender.getParameters().encodings).toEqual([
      { rid: 'q', active: false, maxBitrate: 500_000, maxFramerate: 30, scaleResolutionDownBy: 4 },
      { rid: 'h', active: true, maxBitrate: 12_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 },
    ]);
    expect(track.publishOptions.screenShareEncoding.maxFramerate).toBe(60);
    expect(desktop.startNativeVideo).toHaveBeenCalledOnce();
    expect(desktop.stopNativeVideo).not.toHaveBeenCalled();
  } finally { await session.stop(); }
});

it('三层在高码率与标准间往返时更新中层和重发布参数，保留暂停状态', async () => {
  const { session, sender, track } = await createSession(true);
  try {
    const parameters = sender.getParameters();
    parameters.encodings.push({ ...parameters.encodings[1], rid: 'f' });
    parameters.encodings[1] = { rid: 'h', active: false, maxBitrate: 1_500_000, maxFramerate: 30, scaleResolutionDownBy: 2 };
    await sender.setParameters(parameters);
    await session.configureQuality('standard');
    expect(sender.getParameters().encodings[1]).toMatchObject({ rid: 'h', active: false, maxBitrate: 2_000_000, scaleResolutionDownBy: 1.5 });
    await session.configureQuality('highFrameRate');
    expect(sender.getParameters().encodings).toEqual(parameters.encodings);
    expect(track.publishOptions).toMatchObject({ screenShareSimulcastLayers: [
      { width: 480, height: 270 }, { width: 960, height: 540, encoding: { maxBitrate: 1_500_000 } },
    ] });
  } finally { await session.stop(); }
});

it('三层热切省流档后中层小于主画面，保持 SDK 暂停状态与轨道身份', async () => {
  const { session, sender, track } = await createSession(true);
  try {
    const parameters = sender.getParameters();
    parameters.encodings.push({ ...parameters.encodings[1], rid: 'f' });
    parameters.encodings[1].active = false;
    await sender.setParameters(parameters);
    await session.configureQuality('economy');
    expect(sender.getParameters().encodings).toMatchObject([
      { rid: 'q', scaleResolutionDownBy: 3, maxBitrate: 500_000 },
      { rid: 'h', active: false, scaleResolutionDownBy: 2, maxBitrate: 1_250_000 },
      { rid: 'f', scaleResolutionDownBy: 1, maxBitrate: 2_500_000, maxFramerate: 30 },
    ]);
    expect(session.track).toBe(track);
  } finally { await session.stop(); }
});

it('双层失败回滚恢复每层码率、帧率和缩放，保留最新 dynacast 状态', async () => {
  const { session, sender, desktop, track } = await createSession(true);
  try {
    vi.mocked(desktop.configureNativeVideo).mockImplementationOnce(async () => {
      const parameters = sender.getParameters();
      parameters.encodings[1].active = false;
      await sender.setParameters(parameters);
      throw new Error('native rejected');
    });
    await expect(session.configureQuality('economy')).rejects.toThrow('native rejected');
    expect(sender.getParameters().encodings).toEqual([
      { rid: 'q', active: true, maxBitrate: 500_000, maxFramerate: 30, scaleResolutionDownBy: 4 },
      { rid: 'h', active: false, maxBitrate: 12_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 },
    ]);
    expect(track.publishOptions.screenShareEncoding.maxFramerate).toBe(60);
    expect(desktop.configureNativeVideo).toHaveBeenLastCalledWith('quality-session', 60, { width: 1920, height: 1080 });
  } finally { await session.stop(); }
});

it('restores encoder and native limits when the native update fails after the sender changed', async () => {
  const { session, desktop, sender, track, sendFrame, writes } = await createSession();
  try {
    vi.mocked(desktop.configureNativeVideo).mockRejectedValueOnce(new Error('configure failed'));
    await expect(session.configureQuality('economy')).rejects.toThrow('configure failed');
    expect(sender.getParameters().encodings[0]).toEqual({ active: true, maxBitrate: 12_000_000, maxFramerate: 60 });
    expect(desktop.configureNativeVideo).toHaveBeenLastCalledWith('quality-session', 60, { width: 1920, height: 1080 });
    expect(track.publishOptions.screenShareEncoding.maxBitrate).toBe(12_000_000);
    expect(sender.getParameters().degradationPreference).toBe('maintain-framerate');
    expect(track.publishOptions.degradationPreference).toBe('maintain-framerate');
    await sendFrame();
    expect(writes.at(-1)?.displayWidth).toBe(1920);
  } finally { await session.stop(); }
});

it('reports rollback failure as a stopped share', async () => {
  const { session, desktop, onError } = await createSession();
  vi.mocked(desktop.configureNativeVideo).mockRejectedValue(new Error('native unavailable'));
  await expect(session.configureQuality('custom', { resolution: 1080, fps: 30 })).rejects.toThrow('nativeVideoConfigurationRollbackFailed');
  expect(onError).toHaveBeenCalledWith('nativeVideoConfigurationRollbackFailed');
  await vi.waitFor(() => expect(desktop.stopNativeVideo).toHaveBeenCalledWith('quality-session'));
  await session.stop();
});

it('发送器拒绝画质修改且旧设置仍在时，原共享继续交付画面', async () => {
  const { session, desktop, sender, track, onError, sendFrame, writes } = await createSession();
  try {
    sender.setParameters.mockRejectedValue(new Error('encoder unavailable'));
    await expect(session.configureQuality('economy')).rejects.toThrow('encoder unavailable');
    expect(sender.setParameters).toHaveBeenCalledOnce();
    expect(desktop.configureNativeVideo).not.toHaveBeenCalled();
    expect(sender.getParameters().encodings[0]).toEqual({ active: true, maxBitrate: 12_000_000, maxFramerate: 60 });
    expect(desktop.stopNativeVideo).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(session.track).toBe(track);
    await sendFrame();
    expect(writes.at(-1)?.displayWidth).toBe(1920);
  } finally { await session.stop(); }
});

it.each([false, true])('发送器写入部分参数后拒绝时仍执行恢复（恢复失败 %s）', async rollbackFails => {
  const { session, desktop, sender, onError } = await createSession();
  const write = sender.setParameters.getMockImplementation()!;
  try {
    sender.setParameters.mockImplementationOnce(async next => {
      const current = sender.getParameters();
      current.encodings[0].maxBitrate = next.encodings[0].maxBitrate;
      current.encodings[0].active = false;
      await write(current);
      throw new Error('encoder unavailable');
    });
    if (rollbackFails) sender.setParameters.mockRejectedValueOnce(new Error('sender rollback rejected'));
    await expect(session.configureQuality('economy')).rejects.toThrow(rollbackFails
      ? 'nativeVideoConfigurationRollbackFailed' : 'encoder unavailable');
    expect(sender.setParameters).toHaveBeenCalledTimes(2);
    expect(desktop.configureNativeVideo).not.toHaveBeenCalled();
    if (rollbackFails) {
      expect(onError).toHaveBeenCalledWith('nativeVideoConfigurationRollbackFailed');
      await vi.waitFor(() => expect(desktop.stopNativeVideo).toHaveBeenCalledOnce());
    } else {
      expect(sender.getParameters().encodings[0]).toEqual({ active: false, maxBitrate: 12_000_000, maxFramerate: 60 });
      expect(desktop.stopNativeVideo).not.toHaveBeenCalled();
    }
  } finally { await session.stop(); }
});

it('preserves the latest SDK active state when restoring limits', async () => {
  const { session, desktop, sender } = await createSession();
  try {
    vi.mocked(desktop.configureNativeVideo).mockImplementationOnce(async () => {
      const parameters = sender.getParameters();
      parameters.encodings[0].active = false;
      await sender.setParameters(parameters);
      throw new Error('native rejected');
    });
    await expect(session.configureQuality('economy')).rejects.toThrow('native rejected');
    expect(sender.getParameters().encodings[0]).toEqual({ active: false, maxBitrate: 12_000_000, maxFramerate: 60 });
  } finally { await session.stop(); }
});

it('does not apply or roll back a late native update after the capture was stopped', async () => {
  const { session, desktop, track } = await createSession();
  let complete!: (value: { changed: boolean }) => void;
  vi.mocked(desktop.configureNativeVideo).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  const changing = session.configureQuality('custom', { resolution: 1080, fps: 120 });
  const rejected = expect(changing).rejects.toThrow('nativeVideoSessionStopped');
  await vi.waitFor(() => expect(desktop.configureNativeVideo).toHaveBeenCalledOnce());
  await session.stop();
  complete({ changed: true });
  await rejected;
  expect(desktop.configureNativeVideo).toHaveBeenCalledOnce();
  expect(track.publishOptions.screenShareEncoding.maxFramerate).toBe(60);
});

it('SDK 重发布读取更新后的屏幕编码和降级策略，不恢复初始预设', async () => {
  const { session, track } = await createSession();
  // SDK 发布时让 publication.options 与 track.publishOptions 引用同一配置对象。
  const publication = { track, options: track.publishOptions };
  const participant = {
    trackPublications: new Map([['share-sid', publication]]),
    unpublishTrack: vi.fn(async () => {}),
    publishOrRepublishTrack: vi.fn(async () => {}),
  };
  try {
    await session.configureQuality('custom', { resolution: 1080, fps: 30 });
    await LocalParticipant.prototype.republishAllTracks.call(participant as never, undefined, false);
    expect(participant.unpublishTrack).toHaveBeenCalledWith(track, false);
    expect(participant.publishOrRepublishTrack).toHaveBeenCalledWith(track, expect.objectContaining({
      screenShareEncoding: { maxBitrate: 8_000_000, maxFramerate: 30, priority: 'medium' },
      degradationPreference: 'maintain-resolution',
    }), true);
    expect(publication.options).not.toHaveProperty('videoEncoding');
  } finally { await session.stop(); }
});

it('SDK 重发布期间 sender 被替换时，不把旧画质更新登记到新 sender', async () => {
  const { session, desktop, sender, track } = await createSession();
  let complete!: (value: { changed: boolean }) => void;
  vi.mocked(desktop.configureNativeVideo).mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  try {
    const changing = session.configureQuality('custom', { resolution: 1440, fps: 120 });
    const rejected = expect(changing).rejects.toThrow('nativeVideoSessionStopped');
    await vi.waitFor(() => expect(desktop.configureNativeVideo).toHaveBeenCalledOnce());
    track.sender = { ...sender, setParameters: vi.fn(async () => {}) };
    complete({ changed: true });
    await rejected;
    expect(track.sender.setParameters).not.toHaveBeenCalled();
    expect(desktop.configureNativeVideo).toHaveBeenLastCalledWith('quality-session', 60, { width: 1920, height: 1080 });
    expect(track.publishOptions.screenShareEncoding.maxFramerate).toBe(60);
    expect(track.publishOptions.degradationPreference).toBe('maintain-framerate');
  } finally { await session.stop(); }
});

it('仅改手动码率或恢复推荐只更新同一 sender，不重置原生采集，失败保留旧上限', async () => {
  const { session, sender, desktop, track } = await createSession(true);
  try {
    const parameters = sender.getParameters();
    parameters.encodings[0].active = false;
    await sender.setParameters(parameters);
    await session.configureQuality('custom', { resolution: 1080, fps: 60, bitrateMbps: 6 });
    expect(sender.getParameters().encodings[1].maxBitrate).toBe(6_000_000);
    expect(sender.getParameters().encodings[0]).toMatchObject({ active: false, maxBitrate: 500_000 });
    expect(track.publishOptions.screenShareEncoding.maxBitrate).toBe(6_000_000);
    expect(desktop.configureNativeVideo).not.toHaveBeenCalled();
    sender.setParameters.mockRejectedValueOnce(new Error('bitrate rejected'));
    await expect(session.configureQuality('custom', { resolution: 1080, fps: 60, bitrateMbps: 10 })).rejects.toThrow('bitrate rejected');
    expect(sender.getParameters().encodings[1].maxBitrate).toBe(6_000_000);
    expect(track.publishOptions.screenShareEncoding.maxBitrate).toBe(6_000_000);
    await session.configureQuality('custom', { resolution: 1080, fps: 60 });
    expect(sender.getParameters().encodings[1].maxBitrate).toBe(12_000_000);
    expect(desktop.configureNativeVideo).not.toHaveBeenCalled();
    expect(desktop.startNativeVideo).toHaveBeenCalledOnce();
  } finally { await session.stop(); }
});
