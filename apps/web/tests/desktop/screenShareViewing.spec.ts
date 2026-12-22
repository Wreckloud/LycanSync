import { expect, test, type ElectronApplication } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { launchBenchmarkClient, startEncodingBenchmarkServer } from './fixtures/encodingBenchmarkServer';

interface ScenarioWindow {
  livekit: typeof import('livekit-client');
  viewing: {
    sample(): Promise<{ encodings: RTCRtpEncodingParameters[]; width: number; height: number; decoded: number; enabled: boolean }>;
    high(): void; hide(): void;
    show(): Promise<{ firstMs: number; frames3s: number; frames10s: number; maxGapMs: number }>;
    configure(): Promise<void>; stop(): Promise<void>;
  };
}

test.skip(process.env.LYCANSYNC_RUN_ENCODING_BENCHMARK !== '1', '需明确启用隔离 LiveKit 合成测试');

test('双层真实订阅切换、无人观看暂停、恢复及运行中画质更新', async ({}, testInfo) => {
  test.setTimeout(120_000);
  const server = await startEncodingBenchmarkServer();
  let application: ElectronApplication | undefined;
  try {
    const directory = testInfo.outputPath('viewing-client');
    application = await launchBenchmarkClient(directory, server, true);
    const page = await application.firstWindow();
    await page.waitForFunction(() => Boolean((window as unknown as ScenarioWindow).livekit));
    await page.evaluate(async ({ url, publisherToken, receiverToken, options }) => {
      const sdk = (window as unknown as ScenarioWindow).livekit;
      const { observeScreenShareView } = await import('/screenShareViewing.js' as string) as typeof import('../../src/rtc/screenShareViewing');
      const { applyScreenShareEncoding, readScreenShareEncoding, screenShareEncodingLimits } = await import('/screenShareEncoding.js' as string) as typeof import('../../src/rtc/screenShareEncoding');
      const { screenShareThumbnailPreset, screenShareQuality } = await import('/screenShareQuality.js' as string) as typeof import('../../src/rtc/screenShareQuality');
      const publisher = new sdk.Room({ adaptiveStream: false, dynacast: true });
      const receiver = new sdk.Room({ adaptiveStream: false });
      const canvas = document.createElement('canvas'); canvas.width = 1920; canvas.height = 1080;
      const context = canvas.getContext('2d')!;
      const stream = canvas.captureStream(0);
      const source = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
      const localTrack = new sdk.LocalVideoTrack(source, undefined, true);
      const video = document.createElement('video'); video.autoplay = true; video.muted = true;
      video.width = 640; video.height = 360; document.body.append(video);
      let remoteTrack: import('livekit-client').RemoteTrack | undefined;
      let remotePublication: import('livekit-client').RemoteTrackPublication | undefined;
      let view: ReturnType<typeof observeScreenShareView> | undefined;
      receiver.on(sdk.RoomEvent.TrackSubscribed, (track, publication) => {
        if (track.kind !== 'video') return;
        remoteTrack = track; remotePublication = publication; track.attach(video);
        view = observeScreenShareView(publication, video, sdk.VideoQuality.LOW);
      });
      let frame = 0;
      let resumed = false;
      let callback: number | undefined;
      const interval = setInterval(() => {
        context.fillStyle = '#151b21'; context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = '#74ccae'; context.fillRect(frame++ * 9 % canvas.width, 100, 200, 200);
        if (resumed) { context.fillStyle = 'white'; context.fillRect(0, 0, 100, 100); }
        source.requestFrame();
      }, 1000 / 120);
      (window as unknown as ScenarioWindow).viewing = {
        async sample() {
          const stats = await remoteTrack?.getRTCStatsReport();
          let width = 0, height = 0, decoded = 0;
          stats?.forEach((stat) => {
            if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
              width = stat.frameWidth; height = stat.frameHeight; decoded = stat.framesDecoded;
            }
          });
          return { encodings: localTrack.sender?.getParameters().encodings ?? [], width, height, decoded,
            enabled: remotePublication?.isEnabled ?? false };
        },
        high: () => view!.setQuality(sdk.VideoQuality.HIGH),
        hide: () => { video.style.display = 'none'; },
        async show() {
          const track = remoteTrack;
          const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
          const start = performance.now();
          const times: number[] = [];
          let last: number | undefined;
          const observe: VideoFrameRequestCallback = (now, metadata) => {
            if (track !== remoteTrack) return;
            // 恢复后才画白块。旧帧重新进入合成器时，不能当作新画面。
            if (!times.length) pixel.drawImage(video, 0, 0, 10, 10, 0, 0, 1, 1);
            if ((times.length || pixel.getImageData(0, 0, 1, 1).data[0] > 200) && metadata.mediaTime !== last) {
              times.push(now);
              last = metadata.mediaTime;
            }
            callback = video.requestVideoFrameCallback(observe);
          };
          resumed = true;
          video.style.display = '';
          callback = video.requestVideoFrameCallback(observe);
          while (!times.length || performance.now() < times[0] + 10_000) {
            if (!times.length && performance.now() - start > 30_000) throw new Error('恢复观看后未显示新标记');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          video.cancelVideoFrameCallback(callback);
          callback = undefined;
          const end = times[0] + 10_000;
          const frames = times.filter(time => time <= end);
          const gaps = frames.map((time, i) => (frames[i + 1] ?? end) - time);
          return { firstMs: times[0] - start, frames3s: frames.filter(time => time <= times[0] + 3000).length,
            frames10s: frames.length, maxGapMs: Math.max(...gaps) };
        },
        async configure() {
          const sender = localTrack.sender!;
          const limits = readScreenShareEncoding(sender);
          const custom = { resolution: 1080, fps: 30 } as const;
          await applyScreenShareEncoding(sender, screenShareEncodingLimits('custom', limits, { width: 1920, height: 1080 }, custom));
          const quality = screenShareQuality('custom', custom);
          localTrack.publishOptions!.screenShareEncoding = { maxBitrate: quality.bitrate, maxFramerate: quality.fps };
        },
        async stop() {
          if (callback !== undefined) video.cancelVideoFrameCallback(callback);
          clearInterval(interval); view?.stop(); remoteTrack?.detach(video); video.remove();
          await Promise.all([publisher.disconnect(), receiver.disconnect()]);
          stream.getTracks().forEach((track) => track.stop());
        },
      };
      await receiver.connect(url, receiverToken, options);
      await publisher.connect(url, publisherToken, options);
      const quality = screenShareQuality('highFrameRate');
      await publisher.localParticipant.publishTrack(localTrack, {
        source: sdk.Track.Source.ScreenShare, videoCodec: 'h264', simulcast: true,
        screenShareEncoding: { maxBitrate: quality.bitrate, maxFramerate: quality.fps, priority: 'medium' },
        screenShareSimulcastLayers: [screenShareThumbnailPreset()], degradationPreference: 'maintain-framerate',
      });
    }, { url: server.livekitUrl, options: server.connectOptions, publisherToken: server.publisherToken, receiverToken: server.receiverToken });
    const sample = () => page.evaluate(() => (window as unknown as ScenarioWindow).viewing.sample());
    const active = async () => (await sample()).encodings.map((encoding) => encoding.active);
    await expect.poll(sample, { timeout: 30_000 }).toMatchObject({ width: 640, height: 360 });
    await expect.poll(active).toEqual([true, false]);
    const low = await sample();
    await page.evaluate(() => (window as unknown as ScenarioWindow).viewing.high());
    await expect.poll(sample, { timeout: 30_000 }).toMatchObject({ width: 1920, height: 1080 });
    // 观看主层时，SFU 可能保留低层用于带宽降级；不强行覆盖 SDK 的层调度。
    await expect.poll(async () => (await sample()).encodings[1]?.active).toBe(true);
    const high = await sample();
    await page.evaluate(() => (window as unknown as ScenarioWindow).viewing.hide());
    await expect.poll(async () => (await sample()).enabled).toBe(false);
    await expect.poll(active, { timeout: 30_000 }).toEqual([false, false]);
    const hidden = await sample();
    const progress = await page.evaluate(() => (window as unknown as ScenarioWindow).viewing.show());
    await expect.poll(async () => (await sample()).encodings[1]?.active).toBe(true);
    await expect.poll(async () => (await sample()).decoded).toBeGreaterThan(hidden.decoded);
    // 主层重新启用不等于远端已经恢复主层画面。
    await expect.poll(sample, { timeout: 30_000 }).toMatchObject({ width: 1920, height: 1080, enabled: true });
    const resumed = await sample();
    await page.evaluate(() => (window as unknown as ScenarioWindow).viewing.configure());
    const changed = await sample();
    expect(changed.encodings.map(({ maxFramerate, maxBitrate }) => ({ maxFramerate, maxBitrate }))).toEqual([
      { maxFramerate: 15, maxBitrate: 500_000 }, { maxFramerate: 30, maxBitrate: 8_000_000 },
    ]);
    const reportPath = testInfo.outputPath('viewing-flow.json');
    writeFileSync(reportPath, JSON.stringify({ room: server.room, low, high, hidden, resumed, progress, changed }, null, 2));
    await testInfo.attach('viewing-flow.json', { path: reportPath, contentType: 'application/json' });
    // 连续运动的回环实验以 500 ms 空档为回归警戒线，包含最后一帧至窗口结束的空档。
    expect(progress.maxGapMs).toBeLessThanOrEqual(500);
  } finally {
    try {
      const page = application?.windows()[0];
      if (page) await page.evaluate(() => (window as unknown as ScenarioWindow).viewing?.stop());
    } finally {
      try { await application?.close(); } finally { await server.close(); }
    }
  }
});
