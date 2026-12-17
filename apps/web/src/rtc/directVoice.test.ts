import { describe, expect, it } from 'vitest';
import { VoiceHealth } from './directVoice';

function audio(packetsReceived: number, concealedSamples = 0, silentConcealedSamples = 0) {
  return { packetsReceived, concealedSamples, silentConcealedSamples } as RTCInboundRtpStreamStats;
}

describe('语音直连的收听路线', () => {
  it('等收到音频包才切换，安静时停发和短抖动不触发回退', () => {
    const health = new VoiceHealth();
    expect(health.sample(100, audio(2), true, true)).toBe(false);
    expect(health.sample(200, audio(6), true, true)).toBe(true);
    expect(health.sample(340, audio(6), true, true)).toBe(true);
    expect(health.sample(3000, audio(6, 48000, 48000), false, true)).toBe(true);
  });

  it('发声时断流切到转发，恢复中再次中断会重新计时', () => {
    const health = new VoiceHealth();
    expect(health.sample(100, audio(5), true, true)).toBe(true);
    expect(health.sample(400, audio(5), true, true)).toBe(false);
    expect(health.sample(600, audio(9), true, true)).toBe(false);
    expect(health.sample(15500, audio(700), true, true)).toBe(false);
    expect(health.sample(15600, audio(705), true, false)).toBe(false);
    expect(health.sample(15700, audio(710), true, true)).toBe(false);
    expect(health.sample(30700, audio(1440), true, true)).toBe(true);
  });

  it('连续两段音频需要大量补偿才退回转发', () => {
    const health = new VoiceHealth();
    expect(health.sample(100, audio(5), true, true)).toBe(true);
    expect(health.sample(600, audio(24, 4800), true, true)).toBe(true);
    expect(health.sample(1100, audio(43, 9600), true, true)).toBe(false);
  });
});
