import { onScopeDispose, ref, watch } from 'vue';
import { AudioPresets, Track, TrackEvent, createLocalAudioTrack, type LocalAudioTrack } from 'livekit-client';
import { normalizeAudioVolume, unappliedCaptureProcessing } from './audioPreferences';
import { MicrophoneAudioProcessor } from './microphoneAudioProcessor';
import { MicrophoneLoopback } from './microphoneLoopback';
import { NativeMicrophoneAudioSession, type NativeMicrophoneDesktopBridge } from './nativeMicrophoneAudio';
import type { useAudioPreferences } from './useAudioPreferences';
import { createVoiceLevelMeter, normalizeVoiceLevel } from './voiceLevel';
import type { AudioOutputBinding, AudioOutputRouting } from './useAudioOutput';

interface MicrophoneTestOptions {
  preferences: ReturnType<typeof useAudioPreferences>;
  desktop?: NativeMicrophoneDesktopBridge;
  publishedTrack: () => MediaStreamTrack | undefined;
  canStart: () => boolean;
  output?: AudioOutputRouting;
}

interface TestSession {
  context: AudioContext;
  loopback: MicrophoneLoopback;
  borrowed: boolean;
  sourceTrack?: MediaStreamTrack;
  native?: NativeMicrophoneAudioSession;
  browserTrack?: LocalAudioTrack;
  processor?: MicrophoneAudioProcessor;
  removeEndedListener?: () => void;
  meter?: ReturnType<typeof createVoiceLevelMeter>;
  meterTimer?: ReturnType<typeof setInterval>;
  starting?: Promise<void>;
  outputBinding?: AudioOutputBinding;
}

const SETTINGS_NOTICE = '停止并重新试听后，部分声音处理设置才会生效。';
const CLEANUP_NOTICE = '停止麦克风试听时发生问题，请重启应用后再试。';
const STOP_PENDING = '麦克风试听仍在关闭，请稍后重试。';
class MicrophoneTestStopPending extends Error {}

export function microphoneTestStopMessage(error: unknown) {
  return error instanceof MicrophoneTestStopPending ? STOP_PENDING : CLEANUP_NOTICE;
}

function captureMessage(error: unknown, desktop: boolean) {
  if (error instanceof Error) {
    if (error.name === 'NotAllowedError') return '麦克风未获授权，请允许后重试。';
    if (error.name === 'NotFoundError' || error.message === 'microphoneDeviceUnavailable') {
      return '所选麦克风不可用，请检查设备连接和录音权限。';
    }
    if (error.name === 'NotReadableError') return '无法使用麦克风，请检查录音权限或是否被其他程序占用。';
    if (error.message === 'microphoneProcessingFailed') return '麦克风声音处理失败，请重新试听。';
    if (/(?:^|: )microphoneCaptureAlreadyRunning$/.test(error.message)) return '麦克风仍被占用，请稍后重新试听。';
    if (error.message === 'platformUnsupported') return '当前系统不支持此麦克风采集方式。';
  }
  return desktop ? '无法开始试听，请检查所选麦克风和 Windows 录音权限。'
    : '无法开始试听，请检查麦克风和浏览器权限。';
}

/** 本机试听独立于房间；借用已发布音轨，否则持有只供本机使用的临时采集。 */
export function useMicrophoneTest(options: MicrophoneTestOptions) {
  const state = ref<'idle' | 'starting' | 'listening' | 'stopping'>('idle');
  const notice = ref('');
  const inputLevelPercent = ref(0);
  let session: TestSession | undefined;
  let cleanup: Promise<void> = Promise.resolve();
  let cleanupFailed = false;
  let confirmStop: (() => Promise<boolean>) | undefined;
  const preferences = options.preferences;

  async function checkPreviousStop() {
    if (confirmStop && !await confirmStop()) return false;
    confirmStop = undefined;
    return true;
  }

  function stop(): Promise<void> {
    const previous = session;
    if (!previous && (!confirmStop || cleanupFailed || state.value !== 'idle')) return cleanup;
    // 先撤销启动资格，迟到的采集结果只释放，不能重新开始播放。
    session = undefined;
    state.value = 'stopping';
    inputLevelPercent.value = 0;
    const task = previous ? releaseSession(previous) : checkPreviousStop();
    cleanup = task.catch(error => {
      cleanupFailed = true;
      notice.value = CLEANUP_NOTICE;
      console.error('麦克风试听清理未完成', error);
      throw error;
    }).then(() => {
      // 只有页面资源已释放且原生宿主还在退出时，才允许下次操作单独复核。
      if (confirmStop) {
        notice.value = STOP_PENDING;
        throw new MicrophoneTestStopPending(STOP_PENDING);
      }
      if (notice.value === STOP_PENDING) notice.value = '';
    }).finally(() => { state.value = 'idle'; });
    // 切栏和销毁不等待 UI；入房及开麦调用方仍等待同一个清理结果。
    void cleanup.catch(() => {});
    return cleanup;
  }

  async function releaseSession(previous: TestSession) {
    if (previous.meterTimer !== undefined) clearInterval(previous.meterTimer);
    // 先请求停止，不能等设备启动完成。迟到的浏览器采集由下面的分支释放。
    const stopping = Promise.allSettled([
      Promise.resolve().then(() => previous.loopback.stop()),
      Promise.resolve().then(() => previous.native?.stop('test')),
    ]);
    for (const release of [previous.outputBinding?.release, previous.removeEndedListener, previous.meter?.disconnect]) {
      try { release?.(); }
      catch (error) { console.warn('麦克风试听监听或电平计清理失败', error); }
    }
    await previous.starting;
    const local = await Promise.allSettled([
      Promise.resolve().then(async () => {
        // 处理器不拥有浏览器原始采集；两者都释放，不停止借来的通话音轨。
        try { await previous.processor?.destroy(); }
        finally { previous.browserTrack?.stop(); }
      }),
      Promise.resolve().then(() => previous.context.state !== 'closed' ? previous.context.close() : undefined),
    ]);
    const errors = [...await stopping, ...local].filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, CLEANUP_NOTICE);
  }

  async function start() {
    if (state.value !== 'idle') return;
    if (cleanupFailed) { notice.value = CLEANUP_NOTICE; return; }
    if (!options.canStart()) { notice.value = '请等待麦克风或语音连接操作完成后再试听。'; return; }
    notice.value = '';
    const borrowedTrack = options.publishedTrack();
    let current: TestSession;
    try {
      // 点击时创建输出上下文，临时采集等待权限期间也保留用户的播放授权。
      const context = new AudioContext({ sampleRate: 48_000 });
      current = {
        context,
        borrowed: Boolean(borrowedTrack),
        sourceTrack: borrowedTrack,
        loopback: new MicrophoneLoopback({
          createContext: () => context,
          onError: (error) => { if (session === current) notice.value = error.message; },
          onStopped: () => { if (session === current) void stop(); },
        }),
      };
    } catch {
      notice.value = '无法播放试听声音，请检查播放设备。';
      return;
    }
    session = current;
    state.value = 'starting';
    current.starting = startSession(current);
    await current.starting;
  }

  async function startSession(current: TestSession) {
    let captured = current.borrowed;
    try {
      current.outputBinding = options.output?.bindContext(current.context);
      if (current.outputBinding) await Promise.all([current.outputBinding.ready, current.context.resume()]);
      else await current.context.resume();
      if (session !== current) return;
      if (confirmStop) {
        const confirmed = await checkPreviousStop();
        if (session !== current) return;
        if (!confirmed) { void stop(); return; }
      }
      if (!current.borrowed) {
        if (options.desktop) {
          current.native = new NativeMicrophoneAudioSession(options.desktop, {
            deviceId: preferences.inputDeviceId.value,
            onStopPending: confirm => { confirmStop = confirm; },
            onError: (code) => {
              if (session !== current) return;
              notice.value = captureMessage(new Error(code), true);
              void stop();
            },
          });
          const track = await current.native.start(crypto.randomUUID(), {
            inputGain: preferences.inputGain.value,
            noiseSuppression: preferences.processing.noiseSuppression,
            autoGainControl: preferences.processing.autoGainControl,
            voiceEnhancement: preferences.processing.voiceEnhancement, echoCancellation: preferences.processing.echoCancellation,
          });
          current.sourceTrack = track.mediaStreamTrack;
        } else {
          current.browserTrack = await createLocalAudioTrack({
            deviceId: preferences.inputDeviceId.value === 'default' ? undefined : { exact: preferences.inputDeviceId.value },
            echoCancellation: preferences.processing.echoCancellation,
            noiseSuppression: preferences.processing.noiseSuppression,
            autoGainControl: preferences.processing.autoGainControl,
          });
          if (session !== current) return;
          const track = current.browserTrack;
          const ended = () => {
            if (session !== current) return;
            notice.value = '麦克风已断开，请检查设备后重新试听。';
            void stop();
          };
          track.on(TrackEvent.Ended, ended);
          current.removeEndedListener = () => { track.off(TrackEvent.Ended, ended); };
          current.processor = new MicrophoneAudioProcessor(preferences.inputGain.value,
            preferences.processing.voiceEnhancement);
          // 测试直接持有处理器，避免交给 SDK 后重复清理；算法与通话一致。
          await current.processor.init({ kind: Track.Kind.Audio, track: track.mediaStreamTrack,
            audioContext: current.context });
          current.sourceTrack = current.processor.processedTrack;
        }
        if (session !== current) return;
        captured = true;
        await configure(current);
      }
      if (session !== current) return;
      if (!current.sourceTrack || current.sourceTrack.readyState !== 'live') throw new Error('麦克风音轨已停止。');
      startMeter(current);
      await current.loopback.start(current.sourceTrack, preferences.outputVolume.value, AudioPresets.music.maxBitrate, true);
      if (session === current) state.value = 'listening';
    } catch (error) {
      if (session !== current) return;
      notice.value = captured && error instanceof Error ? error.message : captureMessage(error, Boolean(options.desktop));
      void stop();
    }
  }

  function startMeter(current: TestSession) {
    const meter = current.meter = createVoiceLevelMeter(current.context, current.sourceTrack!);
    current.meterTimer = setInterval(() => {
      if (session !== current) return;
      inputLevelPercent.value = Math.round(normalizeVoiceLevel(meter.read()) * 100);
    }, 120);
  }

  async function configure(current: TestSession) {
    if (session !== current || current.borrowed) return;
    const settings = { ...preferences.processing };
    try {
      if (current.native) {
        await current.native.configure({ inputGain: preferences.inputGain.value,
          noiseSuppression: settings.noiseSuppression, autoGainControl: settings.autoGainControl,
          voiceEnhancement: settings.voiceEnhancement, echoCancellation: settings.echoCancellation });
      } else if (current.browserTrack) {
        current.processor?.setInputGain(preferences.inputGain.value);
        current.processor?.setVoiceEnhancement(settings.voiceEnhancement);
        await current.browserTrack.applyConstraints({
          echoCancellation: settings.echoCancellation,
          noiseSuppression: settings.noiseSuppression,
          autoGainControl: settings.autoGainControl,
        });
        if (session === current && unappliedCaptureProcessing(settings, current.browserTrack.getSourceTrackSettings()).length) {
          notice.value = SETTINGS_NOTICE;
          return;
        }
      }
      if (session === current && notice.value === SETTINGS_NOTICE) notice.value = '';
    } catch {
      if (session === current) notice.value = '试听麦克风设置未能应用，请停止并重新试听。';
    }
  }

  watch(() => [preferences.inputGain.value, { ...preferences.processing }] as const, () => {
    if (session?.sourceTrack) void configure(session);
  });
  watch(preferences.outputVolume, (volume) => session?.loopback.setVolume(normalizeAudioVolume(volume)));
  watch(preferences.inputDeviceId, () => { void stop(); }, { flush: 'sync' });
  watch(() => options.output?.available.value ?? true, (available) => { if (!available) void stop(); }, { flush: 'sync' });
  watch(options.publishedTrack, (track) => {
    if (session?.borrowed && session.sourceTrack !== track) void stop();
  }, { flush: 'sync' });
  onScopeDispose(() => { void stop(); });

  return { state, notice, inputLevelPercent, start, stop };
}
