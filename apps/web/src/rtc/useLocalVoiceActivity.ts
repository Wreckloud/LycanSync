import { ref, watch } from 'vue';
import { createVoiceLevelMeter, normalizeVoiceLevel } from './voiceLevel';

const SAMPLE_INTERVAL_MS = 40;
const SPEAKING_RELEASE_MS = 120;

export function useLocalVoiceActivity(options: {
  context: () => AudioContext | null;
  track: () => MediaStreamTrack | undefined;
  transmitting: () => boolean;
}) {
  const level = ref(0);
  const speaking = ref(false);

  watch([options.context, options.track], ([context, track], _, onCleanup) => {
    if (!context || !track || track.readyState !== 'live') return;
    let meter: ReturnType<typeof createVoiceLevelMeter>;
    try {
      // 只读取已经发布的处理后音轨，分析分支不接扬声器。
      meter = createVoiceLevelMeter(context, track);
    } catch (error) {
      console.warn('无法读取通话麦克风电平', error);
      return;
    }

    const stopSampling = watch(options.transmitting, (transmitting, _, onStop) => {
      if (!transmitting) return;
      let lastAudibleAt = -Infinity;
      function clearLevel() {
        lastAudibleAt = -Infinity;
        level.value = 0;
        speaking.value = false;
      }

      const timer = setInterval(() => {
        if (track.readyState === 'ended') {
          disposeAnalysis();
          return;
        }
        if (context.state !== 'running' || !track.enabled || track.muted) {
          clearLevel();
          return;
        }
        const rms = meter.read();
        const now = performance.now();
        const audible = normalizeVoiceLevel(rms) > 0;
        level.value = audible ? rms : 0;
        if (audible) lastAudibleAt = now;
        speaking.value = now - lastAudibleAt < SPEAKING_RELEASE_MS;
      }, SAMPLE_INTERVAL_MS);
      track.addEventListener('mute', clearLevel);
      onStop(() => {
        clearInterval(timer);
        track.removeEventListener('mute', clearLevel);
        clearLevel();
      });
    }, { immediate: true, flush: 'sync' });

    let disposed = false;
    const disposeAnalysis = () => {
      if (disposed) return;
      disposed = true;
      track.removeEventListener('ended', disposeAnalysis);
      stopSampling();
      meter.disconnect();
    };
    track.addEventListener('ended', disposeAnalysis);
    onCleanup(disposeAnalysis);
  }, { immediate: true, flush: 'sync' });

  return { level, speaking };
}
