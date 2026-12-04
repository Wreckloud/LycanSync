const VOICE_LEVEL_FLOOR_DB = -50;
const VOICE_LEVEL_FULL_DB = -12;

export function createVoiceLevelMeter(context: AudioContext, track: MediaStreamTrack) {
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  const source = context.createMediaStreamSource(new MediaStream([track]));
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return {
    read() {
      analyser.getFloatTimeDomainData(samples);
      let squaredSum = 0;
      for (const sample of samples) squaredSum += sample * sample;
      return Math.sqrt(squaredSum / samples.length);
    },
    disconnect: () => source.disconnect(),
  };
}

export function normalizeVoiceLevel(level: number) {
  if (!Number.isFinite(level) || level <= 0) return 0;
  // 人声按对数刻度展示；满格表示较强输入，不要求声音达到削波边界。
  const decibels = 20 * Math.log10(level);
  return Math.max(0, Math.min(1,
    (decibels - VOICE_LEVEL_FLOOR_DB) / (VOICE_LEVEL_FULL_DB - VOICE_LEVEL_FLOOR_DB)));
}

export function quantizeVoiceLevel(level: number, steps: number) {
  const normalized = normalizeVoiceLevel(level);
  if (normalized === 0) return 0;
  const safeSteps = Math.max(1, Math.floor(steps));
  return Math.ceil(normalized * safeSteps) / safeSteps;
}
