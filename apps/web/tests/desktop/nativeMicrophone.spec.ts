import { test, expect, _electron as electron } from '@playwright/test';
import { mkdirSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { desktopTestEnvironment } from './fixtures/desktopTestEnvironment';

test.skip(process.platform !== 'win32' || process.env.LYCANSYNC_RUN_DEVICE_TESTS !== '1',
  '需在 Windows 明确启用真实默认麦克风采集测试');

test('桌面真实麦克风连续三次启动、交付和停止，无残留错误', async () => {
  const worklet = readdirSync(resolve('dist/assets'))
    .find((file) => file.startsWith('nativeMicrophoneAudio.worklet-') && file.endsWith('.js'));
  expect(worklet).toBeTruthy();
  const profile = test.info().outputPath('native-microphone-profile');
  mkdirSync(profile, { recursive: true });
  // 无需账号或入房；此用例会实际采集默认麦克风，必须单独启用。
  const application = await electron.launch({ args: [
    resolve('electron/main.cjs'), `--user-data-dir=${profile}`,
  ], env: desktopTestEnvironment(profile, 'http://127.0.0.1:1') });
  try {
    const page = await application.firstWindow();
    const result = await page.evaluate(async (workletUrl) => {
      const desktop = window.lycanDesktop!;
      const results = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const sessionId = crypto.randomUUID();
        const context = new AudioContext({ sampleRate: 48000 });
        let node: AudioWorkletNode | undefined;
        let started = false;
        let captureError: string | undefined;
        function attach(event: MessageEvent) {
          if (event.source === window && event.data?.type === 'lycan-native-microphone-port' && event.data.sessionId === sessionId) {
            node!.port.postMessage({ type: 'connect', sessionId }, [event.ports[0]]);
          }
        }
        const removeErrors = desktop.onNativeMicrophoneError((event) => {
          if (event.sessionId === sessionId) captureError = event.code;
        });
        try {
          await context.audioWorklet.addModule(workletUrl);
          node = new AudioWorkletNode(context, 'lycan-native-microphone', {
            numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
          });
          node.connect(context.createMediaStreamDestination());
          window.addEventListener('message', attach);
          await context.resume();
          const format = await desktop.startNativeMicrophone(sessionId, {
            inputGain: 1, noiseSuppression: true, autoGainControl: true, voiceEnhancement: true, echoCancellation: false,
          }, 'default', false);
          started = true;
          await new Promise((resolveSample) => setTimeout(resolveSample, 3000));
          const delivery = (await desktop.getNativeMediaDiagnostics()).microphoneDelivery;
          results.push({ format, delivery, captureError });
        } finally {
          if (started) await desktop.stopNativeMicrophone(sessionId, 'test');
          window.removeEventListener('message', attach);
          removeErrors();
          node?.port.close();
          node?.disconnect();
          await context.close();
        }
      }
      return results;
    }, `/assets/${worklet}`);
    expect(result).toHaveLength(3);
    for (const attempt of result) {
      expect(attempt.format).toMatchObject({ sampleRate: 48000, channels: 1, bitsPerSample: 32, nominalChunkMs: 10 });
      expect(attempt.delivery?.acknowledgedChunks).toBeGreaterThan(0);
      expect(attempt.delivery?.rendererDroppedChunks).toBe(0);
      expect(attempt.captureError).toBeUndefined();
    }
  } finally {
    await application.close();
  }
});
