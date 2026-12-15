import { expect, test, type ElectronApplication } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { summarizeContinuity, type ContinuitySample, type Marker } from './fixtures/continuityMetrics';
import { launchBenchmarkClient, startEncodingBenchmarkServer } from './fixtures/encodingBenchmarkServer';

test.skip(process.env.LYCANSYNC_RUN_CONTINUITY !== '1', '仅在隔离回环环境运行音画连续性测试');

test('共享指令到画面响应及音画偏差', async ({}, testInfo) => {
  const seconds = Number(process.env.LYCANSYNC_CONTINUITY_SECONDS ?? 30);
  if (seconds % 2 !== 0 || seconds < 10 || seconds > 3600) throw new Error('测试时长须为 10–3600 之间的偶数秒');
  test.setTimeout((seconds + 90) * 1000);
  const server = await startEncodingBenchmarkServer(true);
  let application: ElectronApplication | undefined;
  try {
    const directory = testInfo.outputPath('continuity');
    application = await launchBenchmarkClient(directory, server, true);
    const page = await application.firstWindow();
    page.on('console', message => {
      if (message.text().startsWith('continuity:')) console.info(message.text());
    });
    await page.waitForFunction(() => 'livekit' in window);
    const result = await page.evaluate(async ({ url, publisherToken, receiverToken, options, seconds, lowLatency }) => {
      const sdk = (window as unknown as { livekit: typeof import('livekit-client') }).livekit;
      const { startLowLatency } = await import('/lowLatency.js' as string) as typeof import('../../src/rtc/lowLatency');
      const { observeScreenShareView } = await import('/screenShareViewing.js' as string) as typeof import('../../src/rtc/screenShareViewing');
      const { screenShareQuality, screenShareThumbnailPreset } = await import('/screenShareQuality.js' as string) as typeof import('../../src/rtc/screenShareQuality');
      const quality = screenShareQuality('highFrameRate');
      const publisher = new sdk.Room({ adaptiveStream: false, dynacast: true });
      const receiver = new sdk.Room({ adaptiveStream: false });
      const restore = lowLatency ? startLowLatency(receiver) : undefined;
      const canvas = document.createElement('canvas');
      canvas.width = quality.width;
      canvas.height = quality.height;
      const paint = canvas.getContext('2d')!;
      const stream = canvas.captureStream(0);
      const source = stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack;
      source.contentHint = 'motion';
      const track = new sdk.LocalVideoTrack(source, undefined, true);
      const audio = new AudioContext({ sampleRate: 48000 });
      const sound = audio.createMediaStreamDestination();
      const oscillator = audio.createOscillator();
      const volume = audio.createGain();
      volume.gain.value = 0;
      oscillator.connect(volume).connect(sound);
      oscillator.start();
      const markers: Marker[] = [];
      const wait = (ms: number) => new Promise(resolveWait => setTimeout(resolveWait, ms));
      let current = 0;
      let drawn = 0;
      let displayed = 0;
      let remoteTrack: import('livekit-client').RemoteTrack | undefined;
      let remoteSound: import('livekit-client').RemoteTrack | undefined;
      const sink = document.createElement('audio');
      sink.muted = sink.autoplay = true;
      let view: ReturnType<typeof observeScreenShareView> | undefined;
      const draw = () => {
        paint.fillStyle = '#13202a';
        paint.fillRect(0, 0, canvas.width, canvas.height);
        for (let i = 0; i < 24; i++) {
          paint.fillStyle = 'hsl(' + i * 15 + ',65%,60%)';
          paint.fillRect((drawn * (i + 3)) % canvas.width, 120 + i * 40, 240, 35);
        }
        // 编号保留到下一次指令，丢失第一张闪帧时仍能分辨旧画面。
        for (let i = 0; i < 12; i++) {
          paint.fillStyle = current & (1 << i) ? 'white' : 'black';
          paint.fillRect(i * 160, 0, 160, 100);
        }
        drawn++;
        source.requestFrame();
      };
      const timer = setInterval(draw, 1000 / quality.fps);
      function monitorVideo(field: 'localVideo' | 'remoteVideo') {
        const video = document.createElement('video');
        video.autoplay = video.muted = true;
        video.width = 320;
        document.body.append(video);
        const stripe = document.createElement('canvas');
        stripe.width = 12;
        stripe.height = 1;
        const ctx = stripe.getContext('2d', { willReadFrequently: true })!;
        const frame: VideoFrameRequestCallback = (_, metadata) => {
          if (field === 'remoteVideo') displayed++;
          const marker = markers[current - 1];
          if (marker?.drawn !== undefined && marker[field] === undefined) {
            ctx.drawImage(video, 0, 0, video.videoWidth, video.videoHeight / 12, 0, 0, 12, 1);
            const pixels = ctx.getImageData(0, 0, 12, 1).data;
            let id = 0;
            for (let i = 0; i < 12; i++) if (pixels[i * 4] > 128) id |= 1 << i;
            if (id === marker.id && metadata.expectedDisplayTime >= marker.drawn) marker[field] = metadata.expectedDisplayTime;
          }
          handle = video.requestVideoFrameCallback(frame);
        };
        let handle = video.requestVideoFrameCallback(frame);
        return { video, stop() { video.cancelVideoFrameCallback(handle); video.srcObject = null; video.remove(); } };
      }
      const local = monitorVideo('localVideo');
      const remote = monitorVideo('remoteVideo');
      local.video.srcObject = stream;
      // 两路在同一音频时钟检测脉冲。节点只测输入，输出始终静音，不经过扬声器。
      const worklet = URL.createObjectURL(new Blob([`
        registerProcessor('pulse', class extends AudioWorkletProcessor {
          next = 0;
          process(inputs) {
            const samples = inputs[0][0];
            if (samples && currentFrame >= this.next) {
              const i = samples.findIndex(sample => Math.abs(sample) > 0.1);
              if (i >= 0) {
                this.port.postMessage((currentFrame + i) * 1000 / sampleRate);
                this.next = currentFrame + sampleRate / 2;
              }
            }
            return true;
          }
        });
      `], { type: 'text/javascript' }));
      function monitorAudio(input: MediaStream, field: 'localAudio' | 'remoteAudio') {
        const pulse = new AudioWorkletNode(audio, 'pulse');
        pulse.port.onmessage = ({ data }) => {
          const marker = markers[current - 1];
          if (marker?.audioStart !== undefined && data >= marker.audioStart && data < marker.audioStart + 1000
            && marker[field] === undefined) marker[field] = data;
        };
        audio.createMediaStreamSource(input).connect(pulse).connect(audio.destination);
      }
      const samples: ContinuitySample[] = [];
      async function sample() {
        const [stats, soundStats, outbound] = await Promise.all([
          remoteTrack?.getRTCStatsReport(), remoteSound?.getRTCStatsReport(), track.sender?.getStats(),
        ]);
        const row: ContinuitySample = { at: performance.now(), drawn, displayed,
          videoTargetMs: remoteTrack?.receiver?.jitterBufferTarget, audioTargetMs: remoteSound?.receiver?.jitterBufferTarget };
        stats?.forEach(stat => {
          if (stat.type === 'inbound-rtp' && stat.kind === 'video') Object.assign(row, {
            decoded: stat.framesDecoded, received: stat.framesReceived, width: stat.frameWidth, height: stat.frameHeight,
            freeze: stat.totalFreezesDuration, decoder: stat.decoderImplementation, codec: stats.get(stat.codecId)?.mimeType,
          });
        });
        soundStats?.forEach(stat => {
          if (stat.type === 'inbound-rtp' && stat.kind === 'audio') Object.assign(row, {
            audioPackets: stat.packetsReceived, energy: stat.totalAudioEnergy, concealed: stat.concealedSamples,
          });
        });
        outbound?.forEach(stat => {
          if (stat.type === 'outbound-rtp' && stat.frameWidth === quality.width) Object.assign(row, {
            encoded: stat.framesEncoded, encodeSeconds: stat.totalEncodeTime, limit: stat.qualityLimitationReason,
          });
        });
        samples.push(row);
        if (markers.length && markers.length % 30 === 0) {
          console.info('continuity: ' + markers.length + ' markers, ' + markers.filter(m => m.remoteAudio && m.remoteVideo).length + ' received');
        }
      }
      try {
        await audio.audioWorklet.addModule(worklet);
        await audio.resume();
        monitorAudio(sound.stream, 'localAudio');
        receiver.on(sdk.RoomEvent.TrackSubscribed, (received, publication) => {
          if (received.kind === 'audio') {
            remoteSound = received;
            received.attach(sink);
            monitorAudio(new MediaStream([received.mediaStreamTrack]), 'remoteAudio');
          } else if (received.kind === 'video') {
            remoteTrack = received;
            received.attach(remote.video);
            view = observeScreenShareView(publication, remote.video, sdk.VideoQuality.HIGH);
          }
        });
        publisher.on(sdk.RoomEvent.DataReceived, (payload, _sender, _kind, topic) => {
          if (topic !== 'test-marker') return;
          const id = payload[0] * 256 + payload[1];
          const marker = markers[id - 1];
          if (!marker || id <= current) return;
          current = id;
          marker.drawn = performance.now();
          draw();
          const now = audio.currentTime;
          marker.audioStart = now * 1000;
          volume.gain.setValueAtTime(0.5, now);
          volume.gain.setValueAtTime(0, now + 0.08);
        });
        await receiver.connect(url, receiverToken, options);
        await publisher.connect(url, publisherToken, options);
        await publisher.localParticipant.publishTrack(track, {
          source: sdk.Track.Source.ScreenShare, videoCodec: 'h264', simulcast: true,
          screenShareEncoding: { maxBitrate: quality.bitrate, maxFramerate: quality.fps, priority: 'high' },
          screenShareSimulcastLayers: [screenShareThumbnailPreset()], degradationPreference: 'maintain-framerate',
        });
        await publisher.localParticipant.publishTrack(sound.stream.getAudioTracks()[0], { source: sdk.Track.Source.ScreenShareAudio });
        await wait(4000);
        await sample();
        const start = performance.now();
        for (let i = 1; i <= seconds / 2; i++) {
          markers.push({ id: i, sent: performance.now() });
          await receiver.localParticipant.publishData(Uint8Array.of(i >> 8, i & 255), {
            reliable: true, topic: 'test-marker', destinationIdentities: [publisher.localParticipant.identity],
          });
          await wait(Math.max(0, start + i * 2000 - performance.now()));
          await sample();
        }
        return { lowLatency, timeOrigin: performance.timeOrigin, markers, samples };
      } finally {
        clearInterval(timer);
        view?.stop();
        restore?.();
        remoteTrack?.detach(remote.video);
        remoteSound?.detach(sink);
        local.stop();
        remote.stop();
        oscillator.stop();
        URL.revokeObjectURL(worklet);
        await Promise.all([publisher.disconnect(), receiver.disconnect(), audio.close()]);
        for (const t of [...stream.getTracks(), ...sound.stream.getTracks()]) t.stop();
      }
    }, { url: server.livekitUrl, options: server.connectOptions, publisherToken: server.publisherToken, receiverToken: server.receiverToken,
      seconds, lowLatency: process.env.LYCANSYNC_BENCHMARK_LOW_LATENCY !== '0' });
    const report = testInfo.outputPath('continuity.json');
    const summary = summarizeContinuity(result.markers, result.samples);
    writeFileSync(report, JSON.stringify({ ...result, summary }, null, 2));
    await testInfo.attach('continuity', { path: report, contentType: 'application/json' });
    expect(result.samples.some(s => s.width === 1920 && s.height === 1080 && s.codec === 'video/H264')).toBe(true);
    expect(summary.complete).toBeGreaterThanOrEqual(result.markers.length * 0.9);
    expect(summary.callbackFps).toBeGreaterThan(1);
  } finally {
    try { await application?.close(); } finally { await server.close(); }
  }
});
