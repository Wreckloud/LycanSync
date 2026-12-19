import { describe, expect, it } from 'vitest';
import { loadAudioPreferences, normalizeAudioVolume, saveAudioPreferences,
  unappliedCaptureProcessing } from './audioPreferences';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

describe('audioPreferences', () => {
  it('把音量限制到 0% 至 200%，并以 5% 为步长', () => {
    expect(normalizeAudioVolume(-1)).toBe(0);
    expect(normalizeAudioVolume(1.024)).toBe(1);
    expect(normalizeAudioVolume(1.026)).toBe(1.05);
    expect(normalizeAudioVolume(3)).toBe(2);
    expect(normalizeAudioVolume(Number.NaN)).toBe(1);
  });

  it('按当前账号保存总音量、处理开关和成员音量', () => {
    const storage = memoryStorage();
    expect(saveAudioPreferences('local-user', {
      inputDeviceId: 'default',
      outputDeviceId: 'default',
      inputGain: 1.25,
      outputVolume: 0.8,
      musicVolume: 0.62, backgroundMediaVolume: 0.13, focusedShareVolume: 0.65, focusedMediaBackground: 'keep',
      voiceVolumeBalance: true,
      lowLatency: false,
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
      voiceEnhancement: false,
      participantVolumes: { 'user-remote': 0 },
      participantLastAudibleVolumes: { 'user-remote': 1.4 },
      participantMusicVolumes: { 'user-remote': 0 },
      participantLastAudibleMusicVolumes: { 'user-remote': 0.75 },
      participantShareVolumes: { 'user-remote': 0.25 },
      participantLastAudibleShareVolumes: { 'user-remote': 0.25 },
    }, storage)).toBe(true);

    expect(loadAudioPreferences('local-user', storage)).toEqual({
      inputDeviceId: 'default',
      outputDeviceId: 'default',
      inputGain: 1.25,
      outputVolume: 0.8,
      musicVolume: 0.62, backgroundMediaVolume: 0.13, focusedShareVolume: 0.65, focusedMediaBackground: 'keep',
      voiceVolumeBalance: true,
      lowLatency: false,
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
      voiceEnhancement: false,
      participantVolumes: { 'user-remote': 0 },
      participantLastAudibleVolumes: { 'user-remote': 1.4 },
      participantMusicVolumes: { 'user-remote': 0 },
      participantLastAudibleMusicVolumes: { 'user-remote': 0.75 },
      participantShareVolumes: { 'user-remote': 0.25 },
      participantLastAudibleShareVolumes: { 'user-remote': 0.25 },
    });
    expect(loadAudioPreferences('other-user', storage).outputVolume).toBe(1);
    expect(loadAudioPreferences('other-user', storage).lowLatency).toBe(true);
  });

  it('损坏的本地设置回退到安全默认值', () => {
    const storage = { getItem: () => '{broken' };
    expect(loadAudioPreferences('local-user', storage)).toMatchObject({
      inputGain: 1,
      outputVolume: 1,
      echoCancellation: true,
      noiseSuppression: true,
    });
  });

  it('旧配置中超过 100% 的共享音量按新上限播放，保留总输出增益', () => {
    const storage = { getItem: () => JSON.stringify({ outputVolume: 1.5, screenShareVolume: 1.8 }) };
    expect(loadAudioPreferences('local-user', storage)).toMatchObject({ outputVolume: 1.5, backgroundMediaVolume: 0.29, focusedShareVolume: 0.57 });
  });

  it.each([[0, 0, 0], [0.05, 0.01, 0.03], [0.35, 0.1, 0.2], [0.6, 0.17, 0.34]])('迁移旧共享音量 %s 并保留成员设置', (screenShareVolume, backgroundMediaVolume, focusedShareVolume) => {
    const storage = { getItem: () => JSON.stringify({ screenShareVolume, participantShareVolumes: { A: 0, B: 0.4 } }) };
    const loaded = loadAudioPreferences('old-user', storage);
    expect(loaded.participantMusicVolumes).toEqual({ A: 0 });
    expect(loaded).toMatchObject({
      musicVolume: screenShareVolume === 0 ? 0 : 0.5,
      backgroundMediaVolume, focusedShareVolume, focusedMediaBackground: 'reduce', participantShareVolumes: { A: 0, B: 0.4 },
    });
  });

  it('新账号默认背景 25%、聚焦 50%，已保存的旧值或静音不变', () => {
    const storage = memoryStorage();
    expect(loadAudioPreferences('new-user', storage)).toMatchObject({
      musicVolume: 0.5, backgroundMediaVolume: 0.25, focusedShareVolume: 0.50, focusedMediaBackground: 'reduce',
    });
    for (const [backgroundMediaVolume, focusedShareVolume] of [[0.10, 0.20], [0, 0]]) {
      const saved = { backgroundMediaVolume, focusedShareVolume };
      storage.setItem('lycansync.audio-preferences.v1.old-user', JSON.stringify(saved));
      expect(loadAudioPreferences('old-user', storage)).toMatchObject({ ...saved, musicVolume: backgroundMediaVolume === 0 ? 0 : 0.5 });
    }
  });

  it('保留旧版偏好并为缺少的媒体音量和处理开关补充默认值', () => {
    const storage = { getItem: () => JSON.stringify({ inputGain: 0.8, outputVolume: 1.2 }) };
    expect(loadAudioPreferences('local-user', storage)).toMatchObject({
      inputGain: 0.8,
      outputVolume: 1.2,
      musicVolume: 0.5, backgroundMediaVolume: 0.25, focusedShareVolume: 0.50, focusedMediaBackground: 'reduce',
      voiceVolumeBalance: true,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      voiceEnhancement: true,
      participantShareVolumes: {},
      participantLastAudibleShareVolumes: {},
    });
  });

  it('只把浏览器明确报告且未采用的采集约束视为未生效', () => {
    const requested = {
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
      voiceEnhancement: true,
    };
    expect(unappliedCaptureProcessing(requested, {
      echoCancellation: true,
      noiseSuppression: true,
    })).toEqual(['noiseSuppression']);
    expect(unappliedCaptureProcessing(requested, {})).toEqual([]);
  });

  it('新账号与旧偏好默认开启平衡，保留明确保存的关闭状态', () => {
    const storage = memoryStorage();
    expect(loadAudioPreferences('new-user', storage).voiceVolumeBalance).toBe(true);
    storage.setItem('lycansync.audio-preferences.v1.old-user', JSON.stringify({ outputVolume: 0.8 }));
    expect(loadAudioPreferences('old-user', storage).voiceVolumeBalance).toBe(true);
    const preferences = loadAudioPreferences('old-user', storage);
    expect(saveAudioPreferences('old-user', { ...preferences, voiceVolumeBalance: false }, storage)).toBe(true);
    expect(loadAudioPreferences('old-user', storage).voiceVolumeBalance).toBe(false);
    expect(loadAudioPreferences('old-user', storage).outputVolume).toBe(0.8);
  });
});
