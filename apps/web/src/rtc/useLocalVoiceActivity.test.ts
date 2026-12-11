import { effectScope, shallowRef } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLocalVoiceActivity } from './useLocalVoiceActivity';

class TestTrack extends EventTarget {
  readyState = 'live';
  enabled = true;
  muted = false;
  rms = 0;
}

function setup() {
  vi.stubGlobal('MediaStream', class {
    constructor(readonly tracks: TestTrack[]) {}
  });
  const disconnect = vi.fn();
  const createSource = vi.fn();
  const makeContext = () => {
    let sourceTrack: TestTrack;
    return {
      state: 'running',
      createMediaStreamSource: (stream: { tracks: TestTrack[] }) => {
        sourceTrack = stream.tracks[0]!;
        createSource(sourceTrack);
        return { connect: vi.fn(), disconnect };
      },
      createAnalyser: () => ({ fftSize: 0, getFloatTimeDomainData: (buffer: Float32Array) => buffer.fill(sourceTrack.rms) }),
    } as unknown as AudioContext;
  };
  const track = shallowRef<TestTrack>();
  const context = shallowRef<AudioContext | null>(makeContext());
  const transmitting = shallowRef(false);
  const scope = effectScope();
  const activity = scope.run(() => useLocalVoiceActivity({
    track: () => track.value as MediaStreamTrack | undefined, context: () => context.value,
    transmitting: () => transmitting.value,
  }))!;
  return { track, context, transmitting, scope, activity, disconnect, createSource };
}

beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('本机语音反馈', () => {
  it('首次有声采样即亮，句间留短暂发言提示，停止发送同步归零', () => {
    const meter = setup();
    const input = new TestTrack();
    meter.track.value = input;
    meter.transmitting.value = true;
    try {
      input.rms = 0.1;
      vi.advanceTimersByTime(40);
      expect(meter.activity.level.value).toBeCloseTo(0.1);
      expect(meter.activity.speaking.value).toBe(true);

      input.rms = 0.001;
      vi.advanceTimersByTime(40);
      expect(meter.activity.level.value).toBe(0);
      expect(meter.activity.speaking.value).toBe(true);
      vi.advanceTimersByTime(80);
      expect(meter.activity.speaking.value).toBe(false);

      input.rms = 0.2;
      vi.advanceTimersByTime(40);
      meter.transmitting.value = false;
      expect(meter.activity.level.value).toBe(0);
      expect(meter.activity.speaking.value).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      meter.transmitting.value = true;
      expect(meter.activity.speaking.value).toBe(false);
      vi.advanceTimersByTime(40);
      expect(meter.activity.speaking.value).toBe(true);
      expect(meter.createSource).toHaveBeenCalledTimes(1);
    } finally { meter.scope.stop(); }
  });

  it('音轨静音、切换和断开时只读取当前音轨，释放分析分支', () => {
    const meter = setup();
    const previous = new TestTrack();
    previous.rms = 0.2;
    meter.track.value = previous;
    meter.transmitting.value = true;
    try {
      vi.advanceTimersByTime(40);
      expect(meter.activity.speaking.value).toBe(true);
      previous.muted = true;
      previous.dispatchEvent(new Event('mute'));
      expect(meter.activity.speaking.value).toBe(false);
      previous.muted = false;
      vi.advanceTimersByTime(40);
      expect(meter.activity.speaking.value).toBe(true);
      expect(meter.createSource).toHaveBeenCalledOnce();

      const next = new TestTrack();
      meter.track.value = next;
      expect(meter.disconnect).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(40);
      expect(meter.activity.level.value).toBe(0);
      next.rms = 0.3;
      vi.advanceTimersByTime(40);
      expect(meter.activity.level.value).toBeCloseTo(0.3);

      meter.context.value = null;
      expect(meter.activity.level.value).toBe(0);
      expect(meter.activity.speaking.value).toBe(false);
      expect(meter.disconnect).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally { meter.scope.stop(); }
  });

  it.each(['结束事件', '仅状态变化'])('音轨结束（%s）后释放定时器与分析分支，换轨能恢复', mode => {
    const meter = setup();
    const previous = new TestTrack();
    previous.rms = 0.2;
    meter.track.value = previous;
    meter.transmitting.value = true;
    try {
      vi.advanceTimersByTime(40);
      expect(meter.activity.speaking.value).toBe(true);

      previous.readyState = 'ended';
      if (mode === '结束事件') previous.dispatchEvent(new Event('ended'));
      else vi.advanceTimersByTime(40);
      expect(meter.activity.level.value).toBe(0);
      expect(meter.activity.speaking.value).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(meter.disconnect).toHaveBeenCalledOnce();

      meter.transmitting.value = false;
      meter.transmitting.value = true;
      expect(vi.getTimerCount()).toBe(0);
      expect(meter.createSource).toHaveBeenCalledOnce();

      const next = new TestTrack();
      next.rms = 0.3;
      meter.track.value = next;
      vi.advanceTimersByTime(40);
      expect(meter.activity.level.value).toBeCloseTo(0.3);
      expect(meter.disconnect).toHaveBeenCalledOnce();
    } finally { meter.scope.stop(); }
    expect(meter.disconnect).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
