import { describe, expect, it } from 'vitest';
import { VoiceHealth } from './directVoice';

function audio(packetsReceived: number, concealedSamples = 0, silentConcealedSamples = 0) {
  return { packetsReceived, concealedSamples, silentConcealedSamples } as RTCInboundRtpStreamStats;
}

function listener() {
  const health = new VoiceHealth();
  const pair = { speaking: true, lastSignal: 0, direct: false };
  return {
    health,
    sample(now: number, stats: RTCInboundRtpStreamStats, { speaking = true, signalAgeMs = 0 } = {}) {
      pair.speaking = speaking;
      pair.lastSignal = now - signalAgeMs;
      pair.direct = health.sample(now, stats, pair);
      return pair.direct;
    },
  };
}

describe('语音直连的收听路线', () => {
  it('等收到音频包才切换，安静时停发和短抖动不触发回退', () => {
    const { sample } = listener();
    expect(sample(100, audio(2))).toBe(false);
    expect(sample(200, audio(6))).toBe(true);
    expect(sample(340, audio(6))).toBe(true);
    expect(sample(3000, audio(6, 48000, 48000), { speaking: false })).toBe(true);
  });

  it('状态延迟时不首次切入，已直连且持续收包能承受游戏卡顿，但满两秒仍回退', () => {
    const { sample, health } = listener();
    expect(sample(1000, audio(10), { signalAgeMs: 850 })).toBe(false);
    expect(sample(1100, audio(15))).toBe(true);
    expect(sample(2200, audio(70), { signalAgeMs: 1100 })).toBe(true);
    expect(sample(3099, audio(115), { signalAgeMs: 1999 })).toBe(true);
    expect(sample(3100, audio(116), { signalAgeMs: 2000 })).toBe(false);
    expect(health.reason).toBe('signal-stale');
  });

  it('旧的安静状态不能掩盖同时发生的断流', () => {
    const { sample, health } = listener();
    expect(sample(1000, audio(10), { speaking: false })).toBe(true);
    expect(sample(1600, audio(40), { speaking: false, signalAgeMs: 600 })).toBe(true);
    expect(sample(1899, audio(40), { speaking: false, signalAgeMs: 899 })).toBe(true);
    expect(sample(1900, audio(40), { speaking: false, signalAgeMs: 900 })).toBe(false);
    expect(health.reason).toBe('signal-stale');
  });

  it('发声时断流切到转发，恢复中再次中断会重新计时', () => {
    const { sample, health } = listener();
    expect(sample(100, audio(5))).toBe(true);
    expect(sample(400, audio(5))).toBe(false);
    expect(health.reason).toBe('packet-gap');
    expect(sample(600, audio(9))).toBe(false);
    expect(sample(15300, audio(700))).toBe(false);
    expect(sample(15600, audio(700))).toBe(false);
    expect(sample(15700, audio(710))).toBe(false);
    expect(sample(30699, audio(1440))).toBe(false);
    expect(sample(30700, audio(1441))).toBe(true);
  });

  it('恢复期正常收包时状态短暂晚到不重置十五秒，但必须等到下一条新状态才能切回', () => {
    const { sample } = listener();
    expect(sample(100, audio(5))).toBe(true);
    expect(sample(400, audio(5))).toBe(false);
    expect(sample(500, audio(10))).toBe(false);
    expect(sample(14150, audio(692))).toBe(false);
    expect(sample(15500, audio(760), { signalAgeMs: 1350 })).toBe(false);
    expect(sample(15600, audio(765))).toBe(true);
  });

  it.each([0, 1000])('状态已过去 %i 毫秒，连续两段音频需要大量补偿时仍退回转发', signalAgeMs => {
    const { sample, health } = listener();
    expect(sample(100, audio(5))).toBe(true);
    expect(sample(600, audio(24, 4800), { signalAgeMs: signalAgeMs / 2 })).toBe(true);
    expect(sample(1100, audio(43, 9600), { signalAgeMs })).toBe(false);
    expect(health.reason).toBe('concealment');
  });
});
