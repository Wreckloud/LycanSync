import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

function fixture() {
  let Constructor!: new () => { port: { onmessage: (event: { data: unknown; ports?: unknown[] }) => void };
    process: (inputs: unknown[], outputs: Float32Array[][]) => boolean };
  const accepted: number[] = [];
  let recovered = 0;
  let underrun: { events: number; samples: number; longest: number } | undefined;
  runInNewContext(readFileSync(new URL('./nativeMicrophoneAudio.worklet.js', import.meta.url), 'utf8'), {
    ArrayBuffer, Float32Array, sampleRate: 48000,
    AudioWorkletProcessor: class { port = { postMessage: (message: { sequence: number }) => accepted.push(message.sequence) }; },
    registerProcessor: (_name: string, value: typeof Constructor) => { Constructor = value; },
  });
  const processor = new Constructor();
  const audio = {
    onmessage: (_event: { data: unknown }) => {},
    postMessage(message: { type: string; sequence: number; recoveredSamples: number;
      underrunEvents: number; underrunSamples: number; maxUnderrunSamples: number }) {
      if (message.type === 'accepted') {
        accepted.push(message.sequence);
        recovered = message.recoveredSamples;
        underrun = { events: message.underrunEvents, samples: message.underrunSamples, longest: message.maxUnderrunSamples };
      }
    },
  };
  processor.port.onmessage({ data: { type: 'connect', sessionId: 'session' }, ports: [audio] });
  let sequence = 0, epoch = 0;
  return {
    accepted,
    recovered: () => recovered,
    underrun: () => underrun,
    sendSamples: (pcm: Float32Array) => audio.onmessage({ data: { sequence: ++sequence, transmissionEpoch: epoch, pcm: pcm.buffer } }),
    gate: (pushToTalk: boolean, held: boolean) => processor.port.onmessage({ data: { type: 'gate', pushToTalk, held, epoch: ++epoch } }),
    send: (value: number, transmissionEpoch = epoch, frames = 480) => audio.onmessage({ data: { transmissionEpoch,
      sequence: ++sequence, pcm: new Float32Array(frames).fill(value).buffer } }),
    render: (length = 480) => { const samples = new Float32Array(length); processor.process([], [[samples]]); return [...samples]; },
  };
}

it('只统计首块后的空队列补零，跨回调合并，恢复后再断供另计', () => {
  const f = fixture();
  f.render(1920);
  f.send(0);
  f.render();
  f.send(0.25);
  expect(f.underrun()).toEqual({ events: 0, samples: 0, longest: 0 });
  // 480 帧在第 4 次回调中耗尽，随后共补 32 + 14 × 128 + 96 帧。
  for (let i = 0; i < 18; i++) f.render(128);
  f.render(96);
  f.send(0);
  expect(f.underrun()).toEqual({ events: 1, samples: 1920, longest: 1920 });
  f.render(960);
  f.send(0.5);
  expect(f.underrun()).toEqual({ events: 2, samples: 2400, longest: 1920 });
  expect(f.accepted).toEqual([1, 2, 3, 4]);
});

it('松键和重新按下等待首块不计断供，跨越发言到期点时只统计授权内的部分', () => {
  const f = fixture();
  f.gate(true, true);
  f.send(0.25);
  f.render();
  f.gate(true, false);
  f.render();
  f.send(0);
  f.render(960);
  f.gate(true, true);
  f.render(480);
  f.send(0.25);
  expect(f.underrun()).toEqual({ events: 0, samples: 0, longest: 0 });
  f.render(350 * 48);
  f.render();
  f.send(0);
  expect(f.underrun()).toEqual({ events: 1, samples: 330 * 48, longest: 330 * 48 });
});

it.each([0, 155, 223, 440])('100 ms 停顿后逐步追赶静音或 %i Hz 周期音，2 秒内余量不超过 30 ms', hz => {
  const f = fixture();
  let next = 0;
  const waveform = (i: number) => 0.25 * Math.sin(hz * i * Math.PI / 24000);
  for (let t = 0; t < 48000 * 3; t += 128) {
    if (t < 48000 || t >= 52800) {
      while (next <= t) {
        f.sendSamples(Float32Array.from({ length: 480 }, (_, i) => waveform(next + i)));
        next += 480;
      }
    }
    const output = f.render(128);
    if (t === 48000) expect(f.recovered()).toBe(0);
    if (t > 53000 && hz) expect(Math.max(...output.map(Math.abs))).toBeGreaterThan(0.1);
  }
  expect(f.recovered() / 48).toBeGreaterThanOrEqual(70);
  expect(f.recovered() / 48).toBeLessThanOrEqual(100);
  f.gate(true, false);
  expect(f.accepted).toHaveLength(300);
  expect(new Set(f.accepted).size).toBe(300);
});

it('短暂批量交付不加速，持续积压时保留孤立的短音', () => {
  const f = fixture();
  for (let i = 0; i < 12; i++) f.send(0);
  for (let i = 0; i < 12; i++) f.render();
  expect(f.recovered()).toBe(0);
  for (let i = 0; i < 9; i++) f.send(0);
  for (let i = 0; i < 9; i++) f.render();
  expect(f.recovered()).toBe(0);
  const pulse = new Float32Array(480);
  pulse[101] = 0.5;
  for (let i = 0; i < 3; i++) f.send(0);
  for (let i = 0; i < 10; i++) {
    if (i === 7) f.sendSamples(pulse);
    else f.send(0);
    f.render();
  }
  expect(f.render()).toEqual([...pulse]);
  expect(f.recovered()).toBe(0);
  f.send(0);
  f.render();
  f.send(0);
  f.render();
  f.send(0); // 下次确认携带已追赶时长。
  expect(f.recovered()).toBe(480);
});

it('切换按键清空追赶状态，空队列也按实际输出时间关闭发言', () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) f.send(0);
  for (let i = 0; i < 10; i++) { f.send(0); f.render(); }
  f.gate(true, true);
  for (let i = 0; i < 4; i++) f.send(0.25);
  f.render();
  expect(f.recovered()).toBe(0);
  f.render(34 * 480);
  f.send(0.25);
  expect(f.render().every(value => value === 0)).toBe(true);
});

it('两条通道交叉到达时拒绝上次按键的迟到块及错误长度，同时归还发送名额', () => {
  const f = fixture();
  f.gate(true, true);
  f.gate(true, false);
  f.gate(true, true);
  f.send(0.75, 1);
  f.send(0.75, 3, 479);
  f.send(0.25);
  expect(f.render().every(value => value === 0.25)).toBe(true);
  expect(f.accepted).toEqual([1, 2, 3]);
});

it('按键外静音，开口清掉旧缓冲，松开清掉待播声音；确认仍正常回收容量', () => {
  const f = fixture();
  f.gate(true, false);
  f.send(0.75);
  expect(f.render().every(value => value === 0)).toBe(true);
  f.send(0.5);
  f.gate(true, true);
  expect(f.render().every(value => value === 0)).toBe(true);
  f.send(0.25);
  expect(f.render().every(value => value === 0.25)).toBe(true);
  for (let index = 0; index < 8; index++) f.send(0.75);
  f.gate(true, false);
  expect(f.render().every(value => value === 0)).toBe(true);
  expect(f.accepted).toHaveLength(11);
  expect(new Set(f.accepted).size).toBe(11);
});

it('没有新授权时 350 毫秒音频后静音，切回自由发言不保留过期限制', () => {
  const f = fixture();
  f.gate(true, true);
  for (let index = 0; index < 35; index++) { f.send(0.25); expect(f.render().every(value => value === 0.25)).toBe(true); }
  f.send(0.5);
  expect(f.render().every(value => value === 0)).toBe(true);
  f.gate(false, false);
  f.send(0.5);
  expect(f.render().every(value => value === 0.5)).toBe(true);
});
