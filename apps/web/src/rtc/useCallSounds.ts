import { onScopeDispose, ref, watch, type Ref } from 'vue';
import type { AudioOutputBinding, AudioOutputRouting } from './useAudioOutput';
import { ENTRANCE_SOUND_MAX_DURATION_SECONDS } from './entranceSound';
import { normalizeAudioVolume } from './audioPreferences';
import type { useCallSoundPreferences } from '../settings/useCallSoundPreferences';
import { bundledSounds, channels, type CallSoundEvent } from '../settings/callSoundCatalog';
import { localSoundBytes } from '../settings/localCallSounds';

const DEFAULT_ENTRANCE_DELAY_MS = 700;
const PREVIEW_REQUEST = Symbol('preview');
type PreviewClip = CallSoundEvent | { file: string };

/** 提示音随应用离线交付，按需解码并在当前会话复用，沿用所选的本机输出设备。 */
export function useCallSounds(outputVolume: Ref<number>, preferences: ReturnType<typeof useCallSoundPreferences>, output?: AudioOutputRouting) {
  const pendingEntrances = new Map<string, ReturnType<typeof setTimeout>>();
  const activeSounds = new Map<AudioScheduledSourceNode, { gain: GainNode; preview: boolean }>();
  const buffers = new Map<string, Promise<{ buffer: AudioBuffer; gain: number }>>();
  const requests = new Map<string | typeof PREVIEW_REQUEST, symbol>();
  const loading = new AbortController();
  const previewing = ref<PreviewClip | null>(null);
  const previewError = ref('');
  let previewVersion = 0;
  let context: AudioContext | null = null;
  let outputBinding: AudioOutputBinding | undefined;
  let disposed = false;

  function volume() { return normalizeAudioVolume(outputVolume.value) * preferences.volume.value; }
  function canPlay(event: CallSoundEvent | null) {
    return !disposed && (output?.available.value ?? true) && volume() > 0 && (event === null || preferences.enabled[event]);
  }
  function track(source: AudioScheduledSourceNode, gain: GainNode, preview: boolean, ended?: () => void) {
    activeSounds.set(source, { gain, preview });
    source.onended = () => { source.disconnect(); gain.disconnect(); if (activeSounds.delete(source)) ended?.(); };
  }
  function stopPreview() {
    previewVersion++;
    previewing.value = null;
    previewError.value = '';
    requests.delete(PREVIEW_REQUEST);
    for (const [source, sound] of activeSounds) {
      if (!sound.preview) continue;
      source.stop(); source.disconnect(); sound.gain.disconnect(); activeSounds.delete(source);
    }
  }

  async function audioContext() {
    if (!context) {
      context = new AudioContext();
      outputBinding = output?.bindContext(context);
    }
    const current = context;
    const resumed = current.state === 'suspended' ? current.resume() : undefined;
    if (outputBinding) await Promise.all([outputBinding.ready, resumed]);
    else if (resumed) await resumed;
    return current;
  }

  async function soundBytes(file: string) {
    if (file.startsWith('local:')) return localSoundBytes(preferences.userId, file.slice(6));
    if (!bundledSounds.has(file)) throw new Error('unknownSound');
    const response = await fetch(`${import.meta.env.BASE_URL}sounds/${file}`, { signal: loading.signal });
    if (!response.ok) throw new Error(`soundAssetUnavailable:${response.status}`);
    return response.arrayBuffer();
  }

  function soundBuffer(file: string, currentContext: AudioContext) {
    const cached = buffers.get(file);
    if (cached) return cached;
    const decoded = (async () => {
      const bytes = await soundBytes(file);
      if (disposed) throw new Error('soundPlaybackDisposed');
      const buffer = await currentContext.decodeAudioData(bytes);
      let peak = 0;
      let energy = 0;
      let samples = 0;
      for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        for (const value of buffer.getChannelData(channel)) peak = Math.max(peak, Math.abs(value));
      }
      if (peak < 0.000001) throw new Error('soundAssetSilent');
      for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        for (const value of buffer.getChannelData(channel)) {
          if (Math.abs(value) <= peak * 0.01) continue;
          energy += value * value; samples++;
        }
      }
      // 与试听页相同的有效声音均方根增益；保留音色与尾音，并限制最大峰值。
      const gain = Math.min(4, 10 ** (-24 / 20) / Math.sqrt(energy / samples), 0.5 / peak);
      return { buffer, gain };
    })().catch(error => { buffers.delete(file); throw error; });
    // 本机文件可能被删除后同名重导，只有随包素材跨次复用。
    if (bundledSounds.has(file)) buffers.set(file, decoded);
    return decoded;
  }

  function playEvent(event: CallSoundEvent, identity = '') {
    return playClip(preferences.current.value.sounds[event], event, identity);
  }

  // 试听可以听已关闭的单项，实际通话始终检查该事件的开关。
  async function playClip(file: string, event: CallSoundEvent | null, identity: string, ended?: () => void) {
    const key = event === null ? PREVIEW_REQUEST : `${channels[event]}:${identity}`;
    const request = Symbol();
    requests.set(key, request);
    try {
      if (!canPlay(event)) return false;
      const currentContext = await audioContext();
      if (!canPlay(event) || requests.get(key) !== request) return false;
      const prepared = await soundBuffer(file, currentContext);
      if (!canPlay(event) || requests.get(key) !== request) return false;
      const source = currentContext.createBufferSource();
      const gain = currentContext.createGain();
      source.buffer = prepared.buffer;
      gain.gain.value = prepared.gain * volume();
      source.connect(gain).connect(currentContext.destination);
      track(source, gain, event === null, ended);
      source.start();
      return true;
    } catch (error) {
      // 提示音失败不打断通话；设置页试听仍明确返回失败，资源问题留诊断线索。
      if (!disposed) console.warn('[call-sounds] playback failed', event, error);
      return false;
    } finally {
      if (requests.get(key) === request) requests.delete(key);
    }
  }

  function preview(events: PreviewClip | CallSoundEvent[]) {
    stopPreview();
    const version = previewVersion;
    const queue: PreviewClip[] = Array.isArray(events) ? events.filter(event => preferences.enabled[event]) : [events];
    if (!queue.length) {
      previewError.value = '当前方案的提示音已全部关闭。';
      return Promise.resolve(false);
    }
    async function playNext(): Promise<boolean> {
      if (version !== previewVersion) return false;
      const event = queue.shift();
      previewing.value = event ?? null;
      if (!event) return true;
      const file = typeof event === 'string' ? preferences.current.value.sounds[event] : event.file;
      const started = await playClip(file, null, '', playNext);
      if (!started && version === previewVersion) {
        previewing.value = null;
        previewError.value = '无法试听，请检查声音输出、音量和音频文件。';
      }
      return started;
    }
    return playNext();
  }

  async function playCustomEntrance(bytes: Uint8Array, key: string, request: symbol) {
    if (!canPlay('participantJoined') || !preferences.customEntrances.value) return false;
    try {
      const currentContext = await audioContext();
      if (!canPlay('participantJoined') || !preferences.customEntrances.value || requests.get(key) !== request) return false;
      const audioBuffer = await currentContext.decodeAudioData(bytes.slice().buffer);
      if (!canPlay('participantJoined') || !preferences.customEntrances.value || requests.get(key) !== request) return false;
      if (audioBuffer.duration > ENTRANCE_SOUND_MAX_DURATION_SECONDS + 0.05) return false;
      const source = currentContext.createBufferSource();
      const gain = currentContext.createGain();
      source.buffer = audioBuffer;
      gain.gain.value = 0.5 * volume();
      source.connect(gain).connect(currentContext.destination);
      source.start();
      track(source, gain, false);
      return true;
    } catch {
      return false;
    }
  }

  function clearPendingEntrance(identity: string) {
    const timer = pendingEntrances.get(identity);
    if (timer !== undefined) clearTimeout(timer);
    pendingEntrances.delete(identity);
  }

  function participantJoined(identity: string) {
    clearPendingEntrance(identity);
    pendingEntrances.set(identity, setTimeout(() => {
      pendingEntrances.delete(identity);
      void playEvent('participantJoined', identity);
    }, DEFAULT_ENTRANCE_DELAY_MS));
  }

  function participantEntrancePending(identity: string) {
    clearPendingEntrance(identity);
  }

  function participantEntranceFailed(identity: string) {
    participantJoined(identity);
  }

  function participantLeft(identity: string) {
    clearPendingEntrance(identity);
    void playEvent('participantLeft', identity);
  }

  async function participantEntranceSound(identity: string, bytes: Uint8Array) {
    clearPendingEntrance(identity);
    const key = `participant:${identity}`;
    const request = Symbol();
    requests.set(key, request);
    try {
      if (!await playCustomEntrance(bytes, key, request) && requests.get(key) === request) {
        await playEvent('participantJoined', identity);
      }
    } finally { if (requests.get(key) === request) requests.delete(key); }
  }

  function left() {
    pendingEntrances.forEach(clearTimeout);
    pendingEntrances.clear();
    // 离房撤销旧房间提示音的播放资格，设置页试听可继续使用正在加载的素材。
    for (const key of requests.keys()) if (key !== PREVIEW_REQUEST) requests.delete(key);
    return playEvent('left');
  }

  watch(() => preferences.current.value.sounds, () => {
    stopPreview();
    requests.clear();
  }, { deep: true, flush: 'sync' });
  watch(() => preferences.current.value.enabled, stopPreview, { deep: true, flush: 'sync' });

  watch(() => (output?.available.value ?? true) && volume() > 0, (available) => {
    if (available) return;
    stopPreview();
    requests.clear();
    for (const [source, sound] of activeSounds) { source.stop(); source.disconnect(); sound.gain.disconnect(); }
    activeSounds.clear();
  }, { flush: 'sync' });

  onScopeDispose(() => {
    disposed = true;
    stopPreview();
    loading.abort(); buffers.clear(); requests.clear();
    pendingEntrances.forEach(clearTimeout);
    pendingEntrances.clear();
    for (const [source, sound] of activeSounds) { source.stop(); source.disconnect(); sound.gain.disconnect(); }
    activeSounds.clear();
    outputBinding?.release();
    if (context) void context.close();
    context = null;
  });

  return {
    joined: () => playEvent('joined'),
    left,
    screenShareStarted: () => playEvent('screenShareStarted'),
    screenShareStopped: () => playEvent('screenShareStopped'),
    microphoneChanged: (enabled: boolean) => playEvent(enabled ? 'microphoneOn' : 'microphoneOff'),
    listeningChanged: (enabled: boolean) => playEvent(enabled ? 'listeningOn' : 'listeningOff'),
    preview, previewing, previewError,
    stopPreview,
    participantJoined,
    participantLeft,
    participantEntrancePending,
    participantEntranceFailed,
    participantEntranceSound,
  };
}
