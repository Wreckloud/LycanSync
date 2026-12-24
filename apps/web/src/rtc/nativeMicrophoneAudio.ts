import { LocalAudioTrack } from 'livekit-client';
import processorUrl from './nativeMicrophoneAudio.worklet.js?url&no-inline';
import type { AudioProcessingSettings } from './audioPreferences';

export type MicrophoneStopSource =
  | 'microphoneButton' | 'microphoneCard' | 'microphoneShortcut' | 'listeningButton' | 'listeningCard' | 'listeningShortcut'
  | 'deviceChange' | 'deviceLost' | 'trackMuted' | 'reconnect' | 'disconnect' | 'leave' | 'switchRoom' | 'accountExit' | 'shutdown'
  | 'test' | 'workletFailure' | 'captureFailure' | 'startFailure' | 'publishFailure' | 'cleanup' | 'mediaRequest';

export interface NativeMicrophoneSettings extends AudioProcessingSettings {
  inputGain: number;
}

export interface NativeMicrophoneDesktopBridge {
  startNativeMicrophone(sessionId: string, settings: NativeMicrophoneSettings, deviceId: string, pushToTalk: boolean): Promise<{
    sampleRate: 48000; channels: 1; bitsPerSample: 32; nominalChunkMs: 10;
  }>;
  configureNativeMicrophone(sessionId: string, settings: NativeMicrophoneSettings): Promise<{ changed: boolean }>;
  stopNativeMicrophone(sessionId: string, source: MicrophoneStopSource): Promise<{ changed: boolean }>;
  setNativeMicrophoneTransmission(sessionId: string, pushToTalk: boolean, held: boolean, epoch: number): void;
  onNativeMicrophoneError(callback: (failure: { sessionId: string; code: string }) => void): () => void;
}

interface NativeMicrophoneOptions {
  deviceId?: string;
  pushToTalk?: boolean;
  onError?: (code: string) => void;
  onStopPending?: (confirm: () => Promise<boolean>) => void;
  createContext?: (sampleRate: number) => AudioContext;
  createWorkletNode?: (context: AudioContext) => AudioWorkletNode;
  createLocalTrack?: (track: MediaStreamTrack, context: AudioContext) => LocalAudioTrack;
}

/** 将 OBS 处理后的单声道 PCM 接为麦克风音轨，持有页面侧资源；是否发布由调用方决定。 */
export class NativeMicrophoneAudioSession {
  track?: LocalAudioTrack;

  private context?: AudioContext;
  private node?: AudioWorkletNode;
  private pendingPort?: MessagePort;
  private sessionId?: string;
  private startCommand?: Promise<void>;
  private removeErrorListener?: () => void;
  private stopPromise?: Promise<void>;
  private nativeStartCommand?: ReturnType<NativeMicrophoneDesktopBridge['startNativeMicrophone']>;
  private stopped = false;
  private started = false;
  private readonly onError?: (code: string) => void;
  private readonly onStopPending?: NativeMicrophoneOptions['onStopPending'];
  private readonly inputDeviceId: string;
  private pushToTalk: boolean;
  private transmissionHeld = false;
  private transmissionEpoch = 0;
  private readonly createContext: (sampleRate: number) => AudioContext;
  private readonly createWorkletNode: (context: AudioContext) => AudioWorkletNode;
  private readonly createLocalTrack: (track: MediaStreamTrack, context: AudioContext) => LocalAudioTrack;

  constructor(private readonly desktop: NativeMicrophoneDesktopBridge, options: NativeMicrophoneOptions = {}) {
    this.inputDeviceId = options.deviceId ?? 'default';
    this.pushToTalk = options.pushToTalk ?? false;
    this.onError = options.onError;
    this.onStopPending = options.onStopPending;
    this.createContext = options.createContext ?? ((sampleRate) => new AudioContext({ sampleRate }));
    this.createWorkletNode = options.createWorkletNode ?? ((context) => new AudioWorkletNode(context,
      'lycan-native-microphone', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] }));
    this.createLocalTrack = options.createLocalTrack ?? ((track) => new LocalAudioTrack(track, {}, true));
  }

  start(sessionId: string, settings: NativeMicrophoneSettings): Promise<LocalAudioTrack> {
    if (this.stopped) return Promise.reject(new Error('microphoneSessionStopped'));
    if (!this.startCommand) this.startCommand = this.startGraphAndCapture(sessionId, settings);
    return this.startCommand.then(() => {
      if (this.stopped || !this.track) throw new Error('microphoneSessionStopped');
      return this.track;
    });
  }

  configure(settings: NativeMicrophoneSettings) {
    if (this.stopped || !this.sessionId || !this.startCommand) {
      return Promise.reject(new Error('microphoneSessionStopped'));
    }
    const sessionId = this.sessionId;
    return this.startCommand.then(() => {
      if (this.stopped || !this.started) throw new Error('microphoneSessionStopped');
      return this.desktop.configureNativeMicrophone(sessionId, settings);
    });
  }

  setTransmission(pushToTalk: boolean, held: boolean) {
    if (this.stopped) return;
    const previous = this.pushToTalk;
    const nextHeld = pushToTalk && held;
    if (previous !== pushToTalk || this.transmissionHeld !== nextHeld) this.transmissionEpoch++;
    this.pushToTalk = pushToTalk;
    this.transmissionHeld = nextHeld;
    if (this.node && (previous || pushToTalk || this.transmissionEpoch !== 0)) {
      this.node.port.postMessage({ type: 'gate', pushToTalk, held: nextHeld, epoch: this.transmissionEpoch });
    }
    if (this.started && this.sessionId) {
      this.desktop.setNativeMicrophoneTransmission(this.sessionId, pushToTalk, held, this.transmissionEpoch);
    }
  }

  private async prepareGraph() {
    const context = this.createContext(48_000);
    this.context = context;
    await Promise.all([context.audioWorklet.addModule(processorUrl), context.resume()]);
    if (this.stopped) throw new Error('microphoneSessionStopped');
    this.node = this.createWorkletNode(context);
    this.setTransmission(this.pushToTalk, false);
    const destination = context.createMediaStreamDestination();
    destination.channelCount = 1;
    destination.channelCountMode = 'explicit';
    this.node.connect(destination);
    this.node.onprocessorerror = () => this.fail('microphoneWorkletFailed');
    this.track = this.createLocalTrack(destination.stream.getAudioTracks()[0], context);
    this.connectAudioPort();
  }

  private async startGraphAndCapture(sessionId: string, settings: NativeMicrophoneSettings) {
    this.sessionId = sessionId;
    this.removeErrorListener = this.desktop.onNativeMicrophoneError((failure) => {
      if (failure?.sessionId === this.sessionId) this.fail(failure.code);
    });
    try {
      // 交付进程可与页面音频线程同时准备。主进程收到 worklet 的 ready 才启动实际采集。
      window.addEventListener('message', this.attachAudioPort);
      this.nativeStartCommand = this.desktop.startNativeMicrophone(sessionId, settings, this.inputDeviceId, this.pushToTalk);
      await Promise.all([this.nativeStartCommand, this.prepareGraph()]);
      if (this.stopped) throw new Error('microphoneSessionStopped');
      this.started = true;
      this.setTransmission(this.pushToTalk, false);
    } catch (error) {
      if (captureAlreadyRunning(error)) this.nativeStartCommand = undefined;
      try {
        await this.stop('startFailure');
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], '麦克风启动失败，请重启应用后再试。');
      }
      throw error;
    }
  }

  stop(source: MicrophoneStopSource = 'cleanup'): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    this.stopPromise = Promise.resolve().then(async () => {
      const context = this.context;
      const node = this.node;
      window.removeEventListener('message', this.attachAudioPort);
      const pendingPort = this.pendingPort;
      this.pendingPort = undefined;
      if (node) node.onprocessorerror = null;
      const removeErrors = this.removeErrorListener;
      this.context = undefined;
      this.node = undefined;
      this.removeErrorListener = undefined;
      // 先请求宿主停止，再关闭音频线程。两边并行释放，不等待设备启动或进程退出。
      const nativeStop = this.nativeStartCommand && this.sessionId
        ? stopCapture(this.desktop, this.sessionId, source, this.nativeStartCommand, this.onStopPending) : undefined;
      this.started = false;
      // stopped 已使迟到回调失效。能否重开取决于采集、轨道和音频上下文是否都已停止。
      for (const release of [removeErrors, () => pendingPort?.close(), () => node?.port.close(), () => node?.disconnect()]) {
        try { release?.(); }
        catch (error) { console.warn('麦克风监听或节点清理失败', error); }
      }
      const cleanups = [
        Promise.resolve().then(() => this.track?.stop()),
        Promise.resolve().then(() => context && context.state !== 'closed' ? context.close() : undefined),
        nativeStop,
      ];
      const results = await Promise.allSettled(cleanups);
      const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map((result) => result.reason);
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, '原生麦克风清理未完成。');
    });
    return this.stopPromise;
  }

  private readonly attachAudioPort = (event: MessageEvent) => {
    if (event.source !== window || event.data?.type !== 'lycan-native-microphone-port'
        || event.data.sessionId !== this.sessionId || event.ports.length !== 1 || this.stopped) return;
    window.removeEventListener('message', this.attachAudioPort);
    this.pendingPort = event.ports[0];
    this.connectAudioPort();
  };

  private connectAudioPort() {
    if (!this.node || !this.pendingPort || this.stopped) return;
    const port = this.pendingPort;
    this.pendingPort = undefined;
    try {
      this.node.port.postMessage({ type: 'connect', sessionId: this.sessionId }, [port]);
    } catch {
      port.close();
      this.fail('microphoneWorkletFailed');
    }
  }

  private fail(code: string) {
    if (this.stopped) return;
    const safeCode = /^[a-z][A-Za-z0-9]{0,63}$/.test(code) ? code : 'microphoneCaptureFailed';
    // 通知房间前先确定故障来源，回调中的同步关麦会复用同一个停止请求。
    void this.stop(safeCode === 'microphoneWorkletFailed' ? 'workletFailure' : 'captureFailure')
      .catch((error) => console.error('原生麦克风异常后的清理失败', error));
    this.onError?.(safeCode);
  }
}

function captureAlreadyRunning(error: unknown) {
  return error instanceof Error && /(?:^|: )microphoneCaptureAlreadyRunning$/.test(error.message);
}

async function stopCapture(desktop: NativeMicrophoneDesktopBridge, sessionId: string, source: MicrophoneStopSource,
  startCommand: Promise<unknown>, onStopPending: NativeMicrophoneOptions['onStopPending']) {
  async function confirm() {
    try {
      await desktop.stopNativeMicrophone(sessionId, source);
      return true;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (/(?:^|: )microphoneCaptureSessionMismatch$/.test(error.message)) {
        // 取消可能早于启动回复。确认本次申请被拒后，就没有本次采集需要释放。
        const refused = await startCommand.then(() => false, captureAlreadyRunning);
        if (refused) return true;
      }
      if (onStopPending && /(?:^|: )microphoneCaptureStopFailed$/.test(error.message)) return false;
      throw error;
    }
  }
  if (!await confirm()) onStopPending?.(confirm);
}
