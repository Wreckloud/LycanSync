// 固定 48 kHz 单声道。只在持续积压时寻找 2.5～10 ms 的相似波形，保留短促、不重复的声音。
function recoveryOffset(first, second) {
  let quiet = true;
  for (let i = 0; i < 480; i++) {
    if (Math.abs(first[i]) > 0.001 || Math.abs(second[i]) > 0.001) {
      quiet = false;
      break;
    }
  }
  if (quiet) return 480;

  // 粗选后逐样本核实，避免抽样漏掉爆破音。误差相对于信号能量，音量变化大时也不拼接。
  let best = 0, lowest = Infinity;
  for (let shift = 480; shift >= 120; shift -= 4) {
    let error = 0;
    for (let i = 0; i < 480; i += 4) {
      const delta = first[i] - (i + shift < 480 ? first[i + shift] : second[i + shift - 480]);
      error += delta * delta;
      if (error >= lowest) break;
    }
    if (error < lowest) { best = shift; lowest = error; }
  }
  let energy = 0, error = 0;
  for (let i = 0; i < 480; i++) {
    const a = first[i], b = i + best < 480 ? first[i + best] : second[i + best - 480];
    energy += a * a + b * b;
    error += (a - b) * (a - b);
  }
  return error <= energy * 0.02 ? best : 0;
}

class LycanMicrophoneProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.current = null;
    this.dropped = 0;
    this.backloggedSamples = 0;
    this.recoveredSamples = 0;
    this.underrunEvents = 0;
    this.underrunSamples = 0;
    this.maxUnderrunSamples = 0;
    this.currentUnderrunSamples = null;
    this.pendingAcknowledgements = [];
    this.pushToTalk = false;
    this.remaining = 0;
    this.epoch = 0;
    this.rejected = 0;
    this.port.onmessage = ({ data, ports }) => {
      if (data?.type === 'connect' && !this.audioPort && ports?.length === 1) {
        this.sessionId = data.sessionId;
        this.audioPort = ports[0];
        this.audioPort.onmessage = event => this.acceptChunk(event.data);
        this.audioPort.postMessage({ type: 'ready', sessionId: this.sessionId });
        return;
      }
      if (data?.type === 'gate' && typeof data.pushToTalk === 'boolean' && typeof data.held === 'boolean') {
        const wasOpen = !this.pushToTalk || this.remaining > 0;
        const changed = this.epoch !== data.epoch;
        this.epoch = data.epoch;
        this.pushToTalk = data.pushToTalk;
        this.remaining = data.held ? Math.round(sampleRate * 0.35) : 0;
        if (changed || wasOpen !== (!this.pushToTalk || this.remaining > 0)) {
          this.queue.length = 0;
          this.current = null;
          this.currentUnderrunSamples = null;
          this.backloggedSamples = 0;
          this.acknowledgeAvailableCapacity();
        }
      }
    };
  }
  acceptChunk(data) {
    if (!Number.isSafeInteger(data?.sequence)) return;
    // 控制消息与音频走不同端口，松开再按下时不能播放上次发言的迟到块。
    if (data.transmissionEpoch !== this.epoch || !(data.pcm instanceof ArrayBuffer) || data.pcm.byteLength !== 480 * 4) {
      this.rejected++;
      this.acknowledge(data.sequence);
      return;
    }
    if (this.queue.length >= 12) {
      const discarded = this.queue.shift();
      this.dropped++;
      const pendingIndex = this.pendingAcknowledgements.indexOf(discarded.sequence);
      if (pendingIndex >= 0) {
        this.pendingAcknowledgements.splice(pendingIndex, 1);
        this.acknowledge(discarded.sequence);
      }
    }
    this.queue.push({ sequence: data.sequence, samples: new Float32Array(data.pcm), offset: 0 });
    this.pendingAcknowledgements.push(data.sequence);
    this.acknowledgeAvailableCapacity();
  }
  acknowledge(sequence) {
    this.audioPort.postMessage({ type: 'accepted', sessionId: this.sessionId, sequence,
      rejectedChunks: this.rejected, droppedChunks: this.dropped, recoveredSamples: this.recoveredSamples,
      underrunEvents: this.underrunEvents, underrunSamples: this.underrunSamples, maxUnderrunSamples: this.maxUnderrunSamples });
  }
  acknowledgeAvailableCapacity() {
    // 待播队列满时延后确认，让主进程暂停发送，避免持续积压。
    if (this.queue.length >= 4) return;
    for (const sequence of this.pendingAcknowledgements) {
      this.acknowledge(sequence);
    }
    this.pendingAcknowledgements.length = 0;
  }
  nextChunk() {
    const chunk = this.queue.shift();
    // 先播满 100 ms，仍有至少两块余量才追赶。单次填满队列后自然排空不会触发。
    if (this.queue.length < 2) {
      this.backloggedSamples = 0;
      return chunk || null;
    }
    if (this.backloggedSamples >= 4800 && chunk.offset === 0) {
      const next = this.queue[0];
      const shift = recoveryOffset(chunk.samples, next.samples);
      // 不合适时隔 20 ms 再找，避免错过两句话之间的短暂停顿。
      this.backloggedSamples = shift > 0 ? 0 : 4800 - 960;
      if (shift > 0) {
        // 从前往后原地交叉淡化，后面的源样本尚未被写入，不在音频回调中分配缓冲。
        for (let i = 0; i < 480; i++) {
          const later = i + shift < 480 ? chunk.samples[i + shift] : next.samples[i + shift - 480];
          chunk.samples[i] += (later - chunk.samples[i]) * (i / 479);
        }
        if (shift === 480) this.queue.shift();
        else next.offset = shift;
        this.recoveredSamples += shift;
      }
    }
    this.backloggedSamples += chunk.samples.length - chunk.offset;
    return chunk;
  }
  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length < 1) return true;
    const samples = output[0];
    for (let index = 0; index < samples.length; index++) {
      if (!this.current || this.current.offset >= this.current.samples.length) {
        this.current = this.nextChunk();
        if (this.current) this.currentUnderrunSamples = 0;
      }
      if (!this.current) {
        samples.fill(0, index);
        // 首块前和禁发期间的静音不算断供，同一次断供可以跨多个渲染回调。
        const missing = samples.length - index;
        const allowed = this.pushToTalk ? Math.min(missing, this.remaining) : missing;
        if (this.currentUnderrunSamples !== null && allowed > 0) {
          if (this.currentUnderrunSamples === 0) this.underrunEvents++;
          this.currentUnderrunSamples += allowed;
          this.underrunSamples += allowed;
          this.maxUnderrunSamples = Math.max(this.maxUnderrunSamples, this.currentUnderrunSamples);
        }
        this.remaining = Math.max(0, this.remaining - missing);
        break;
      }
      const value = this.current.samples[this.current.offset++];
      samples[index] = !this.pushToTalk || this.remaining > 0 ? value : 0;
      if (this.remaining > 0) this.remaining--;
    }
    this.acknowledgeAvailableCapacity();
    return true;
  }
}
registerProcessor('lycan-native-microphone', LycanMicrophoneProcessor);
