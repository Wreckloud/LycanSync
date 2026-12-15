export interface Marker {
  id: number;
  sent: number;
  drawn?: number;
  audioStart?: number;
  localAudio?: number;
  remoteAudio?: number;
  localVideo?: number;
  remoteVideo?: number;
}

export interface ContinuitySample {
  at: number;
  drawn: number;
  displayed: number;
  decoded?: number;
  received?: number;
  width?: number;
  height?: number;
  codec?: string;
  decoder?: string;
  audioPackets?: number;
  energy?: number;
  concealed?: number;
  videoTargetMs?: number | null;
  audioTargetMs?: number | null;
  freeze?: number;
  encoded?: number;
  encodeSeconds?: number;
  limit?: string;
}

function distribution(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    count: sorted.length,
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted[sorted.length - 1],
  };
}

export function summarizeContinuity(markers: Marker[], samples: ContinuitySample[]) {
  const command: number[] = [];
  const response: number[] = [];
  const video: number[] = [];
  const audio: number[] = [];
  const offsets: number[] = [];
  const firstMinute: number[] = [];
  const lastMinute: number[] = [];
  const first = samples[0];
  const last = samples[samples.length - 1];
  const durationMs = last.at - first.at;
  for (const [index, m] of markers.entries()) {
    if (m.drawn === undefined || m.drawn < m.sent) continue;
    command.push(m.drawn - m.sent);
    if (m.remoteVideo === undefined || m.remoteVideo < m.drawn) continue;
    response.push(m.remoteVideo - m.sent);
    video.push(m.remoteVideo - m.drawn);
    if (m.localVideo === undefined || m.localVideo < m.drawn || m.localAudio === undefined || m.remoteAudio === undefined) continue;
    // 音频采样时钟与浏览器时钟起点不同。各自先减去本地参考，再比较两条链路增加的时间。
    const sound = m.remoteAudio - m.localAudio;
    audio.push(sound);
    const offset = sound - (m.remoteVideo - m.localVideo);
    offsets.push(offset);
    // 每两秒发一组，按发送序号切窗，缺测时不从下一分钟借样本。
    if (index < 30) firstMinute.push(offset);
    if (index >= markers.length - 30) lastMinute.push(offset);
  }
  const delta = (key: 'drawn' | 'decoded' | 'displayed' | 'encoded' | 'encodeSeconds' | 'freeze') => {
    const start = first[key];
    if (start === undefined) return null;
    let previous = start;
    for (const sample of samples) {
      const value = sample[key];
      if (value === undefined || !Number.isFinite(value) || value < previous) return null;
      previous = value;
    }
    return previous - start;
  };
  const fps = (key: 'drawn' | 'decoded' | 'displayed' | 'encoded') => {
    const frames = delta(key);
    return frames !== null && durationMs > 0 ? frames * 1000 / durationMs : null;
  };
  const encoded = delta('encoded'), encodeSeconds = delta('encodeSeconds');
  return {
    durationMs, sent: markers.length, complete: offsets.length,
    commandMs: distribution(command), responseMs: distribution(response), drawToDisplayMs: distribution(video),
    addedAudioMs: distribution(audio), offsetMs: distribution(offsets), absoluteOffsetMs: distribution(offsets.map(Math.abs)),
    firstMinuteOffsetMs: markers.length >= 60 ? distribution(firstMinute) : null,
    lastMinuteOffsetMs: markers.length >= 60 ? distribution(lastMinute) : null,
    drawnFps: fps('drawn'), encodedFps: fps('encoded'), decodedFps: fps('decoded'), callbackFps: fps('displayed'),
    encodeMs: encoded && encodeSeconds !== null ? 1000 * encodeSeconds / encoded : null,
    freezeSeconds: delta('freeze'),
  };
}
