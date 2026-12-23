import { effectScope } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAudioPreferences } from './useAudioPreferences';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
  };
}

afterEach(() => vi.useRealTimers());

describe('useAudioPreferences', () => {
  it('加载旧设置时保留设备和音量，下次保存时移除废弃字段', () => {
    const storage = memoryStorage();
    const key = 'lycansync.audio-preferences.v1.local-user';
    storage.values.set(key, JSON.stringify({ lowLatency: false, inputDeviceId: 'mic', outputVolume: 0.8 }));
    const scope = effectScope();
    const preferences = scope.run(() => useAudioPreferences('local-user', storage))!;
    expect(storage.setItem).not.toHaveBeenCalled();
    preferences.setInputGain(1.4);
    scope.stop();
    const saved = JSON.parse(storage.values.get(key)!);
    expect(saved).toMatchObject({ inputDeviceId: 'mic', outputVolume: 0.8, inputGain: 1.4 });
    expect(saved).not.toHaveProperty('lowLatency');
  });

  it('保存失败保留当前音量并显示错误，重试保存最新状态后清除错误且不再重复写入', () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const scope = effectScope();
    const preferences = scope.run(() => useAudioPreferences('local-user', storage))!;
    storage.setItem.mockImplementationOnce(() => { throw new Error('disk unavailable'); });
    preferences.setInputGain(1.4);
    vi.advanceTimersByTime(150);
    expect(preferences.inputGain.value).toBe(1.4);
    expect(preferences.persistenceError.value).toBe('声音设置已生效，但未能保存。');
    expect(storage.values.size).toBe(0);
    preferences.setOutputVolume(0.6);
    preferences.retrySave();
    expect(preferences.persistenceError.value).toBe('');
    expect(JSON.parse([...storage.values.values()][0])).toMatchObject({ inputGain: 1.4, outputVolume: 0.6 });
    vi.advanceTimersByTime(1000);
    scope.stop();
    expect(storage.setItem).toHaveBeenCalledTimes(2);
  });

  it('回声消除和智能声音处理独立保存，不改变输入音量和成员平衡', () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const scope = effectScope();
    const preferences = scope.run(() => useAudioPreferences('local-user', storage))!;
    preferences.setInputGain(1.4);
    preferences.setEchoCancellation(false);
    expect(preferences.processingEnabled.value).toBe(true);
    expect(preferences.processingPartial.value).toBe(false);
    expect(preferences.inputGain.value).toBe(1.4);
    expect(preferences.voiceVolumeBalance.value).toBe(true);
    vi.advanceTimersByTime(150);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    scope.stop();
    const next = effectScope();
    const restored = next.run(() => useAudioPreferences('local-user', storage))!;
    expect(restored.processing).toEqual({ echoCancellation: false, noiseSuppression: true,
      autoGainControl: true, voiceEnhancement: true });
    restored.setSmartProcessing(false);
    expect(restored.processing.echoCancellation).toBe(false);
    restored.setEchoCancellation(true);
    expect(restored.processingEnabled.value).toBe(false);
    expect(restored.processingPartial.value).toBe(false);
    next.stop();
    expect(JSON.parse([...storage.values.values()][0])).toMatchObject({
      echoCancellation: true, noiseSuppression: false, autoGainControl: false, voiceEnhancement: false,
      inputGain: 1.4, voiceVolumeBalance: true,
    });
  });

  it('人声平衡默认开启，独立保存关闭选择且不改动成员静音和麦克风处理', () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const scope = effectScope();
    const preferences = scope.run(() => useAudioPreferences('local-user', storage))!;
    expect(preferences.voiceVolumeBalance.value).toBe(true);
    preferences.setParticipantVolume('friend', 0);
    preferences.setVoiceVolumeBalance(false);
    expect(preferences.processing.autoGainControl).toBe(true);
    expect(preferences.participantVolume('friend')).toBe(0);
    scope.stop();
    const next = effectScope();
    expect(next.run(() => useAudioPreferences('local-user', storage))!.voiceVolumeBalance.value).toBe(false);
    expect(next.run(() => useAudioPreferences('other-user', storage))!.voiceVolumeBalance.value).toBe(true);
    next.stop();
  });

  it('合并连续音量修改，并在作用域释放前保存最后状态', () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const scope = effectScope();
    const preferences = scope.run(() => useAudioPreferences('local-user', storage))!;

    preferences.setInputGain(1.2);
    preferences.setInputGain(1.4);
    preferences.setParticipantVolume('user-remote', 0);
    expect(storage.setItem).not.toHaveBeenCalled();

    vi.advanceTimersByTime(149);
    expect(storage.setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(JSON.parse([...storage.values.values()][0])).toMatchObject({
      inputGain: 1.4,
      participantVolumes: { 'user-remote': 0 },
    });

    preferences.setOutputVolume(1.5);
    scope.stop();
    expect(storage.setItem).toHaveBeenCalledTimes(2);
  });

  it('恢复成员静音前最后一次可听音量', () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const scope = effectScope();
    const preferences = scope.run(() => useAudioPreferences('local-user', storage))!;

    preferences.setParticipantVolume('user-remote', 1.4);
    expect(preferences.toggleParticipantVolume('user-remote')).toEqual({ previous: 1.4, current: 0 });
    expect(preferences.toggleParticipantVolume('user-remote')).toEqual({ previous: 0, current: 1.4 });
    scope.stop();
  });

  it('拆分后静音共享再重开，不再把静音复制给伴奏', () => {
    const storage = memoryStorage();
    const scope = effectScope();
    const preferences = scope.run(() => useAudioPreferences('listener', storage))!;
    preferences.setMediaVolume('background', 0);
    preferences.toggleParticipantMediaVolume('friend', 'share');
    scope.stop();
    const next = effectScope();
    const restored = next.run(() => useAudioPreferences('listener', storage))!;
    expect(restored.musicVolume.value).toBe(0.6);
    expect(restored.participantMediaVolume('friend', 'music')).toBe(1);
    expect(restored.participantMediaVolume('friend', 'share')).toBe(0);
    next.stop();
  });

  it('重开后按账号和成员分别恢复伴奏、共享和人声音量与静音状态', () => {
    vi.useFakeTimers();
    const storage = memoryStorage();
    const scope = effectScope();
    const preferences = scope.run(() => useAudioPreferences('listener', storage))!;
    preferences.setParticipantVolume('user-a', 1.4);
    preferences.setParticipantMediaVolume('user-a', 'share', 0.425);
    preferences.setParticipantMediaVolume('user-b', 'share', 0.725);
    preferences.toggleParticipantMediaVolume('user-a', 'share');
    expect(preferences.participantMediaVolume('user-a', 'music')).toBe(1);
    preferences.setMediaVolume('music', 0.63);
    preferences.setParticipantMediaVolume('user-a', 'music', 0.8);
    preferences.toggleParticipantMediaVolume('user-a', 'music');
    scope.stop();

    const next = effectScope();
    const restored = next.run(() => useAudioPreferences('listener', storage))!;
    const otherAccount = next.run(() => useAudioPreferences('other', storage))!;
    expect(restored.participantMediaVolume('user-a', 'share')).toBe(0);
    expect(restored.participantMediaVolume('user-b', 'share')).toBe(0.725);
    expect(otherAccount.participantMediaVolume('user-a', 'share')).toBe(1);
    restored.toggleParticipantMediaVolume('user-a', 'share');
    expect(restored.participantMediaVolume('user-a', 'share')).toBe(0.425);
    expect(restored.musicVolume.value).toBe(0.63);
    expect(restored.participantMediaVolume('user-a', 'music')).toBe(0);
    expect(otherAccount.participantMediaVolume('user-a', 'music')).toBe(1);
    restored.toggleParticipantMediaVolume('user-a', 'music');
    expect(restored.participantMediaVolume('user-a', 'music')).toBe(0.8);
    expect(restored.participantVolume('user-a')).toBe(1.4);
    next.stop();
  });
});
