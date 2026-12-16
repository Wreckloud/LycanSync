import { expect, it, vi } from 'vitest';
import { CALL_SOUND_EVENTS, useCallSoundPreferences } from './useCallSoundPreferences';
import { bundledSounds, defaultSounds, mapEvents } from './callSoundCatalog';

it.each(['mix', 'minimal', 'soft', 'arcade'])('旧配置 %s 切回原版并保留原版开关', selected => {
  const enabled = mapEvents(({ id }) => id !== 'joined');
  const stored = { volume: 0.3, customEntrances: false, enabled, selected, switches: { [selected]: mapEvents(() => true) } };
  const storage = { getItem: () => JSON.stringify(stored), setItem: vi.fn() };
  const prefs = useCallSoundPreferences('self', storage);
  expect(prefs.error.value).toBe('');
  expect(prefs.presets.value).toHaveLength(1);
  expect(prefs.current.value.id).toBe('default');
  expect(prefs.enabled.joined).toBe(false);
  expect(prefs.volume.value).toBe(0.3);
  expect(prefs.customEntrances.value).toBe(false);
  prefs.setVolume(0.4);
  const saved = JSON.parse(storage.setItem.mock.calls[0][1]);
  expect(saved.selected).toBe('default');
  expect(saved).not.toHaveProperty('switches');
});

it('升级只还原自建配置中已下架的音效，保留其他选项和后续配置', () => {
  const enabled = mapEvents(({ id }) => id !== 'left');
  const sounds = { ...defaultSounds, joined: 'local:one.wav', left: defaultSounds.listeningOff, microphoneOff: 'uisfx/soft/close.ogg' };
  const custom = [{ id: 'custom-1', name: '白天', sounds, enabled }, { id: 'custom-2', name: '夜间', sounds: defaultSounds, enabled }];
  const stored = { volume: 1, customEntrances: true, enabled, selected: 'custom-1', custom };
  const storage = { getItem: () => JSON.stringify(stored), setItem: vi.fn() };
  const prefs = useCallSoundPreferences('self', storage);
  expect(prefs.error.value).toBe('');
  expect(prefs.current.value.name).toBe('白天');
  expect(prefs.enabled.left).toBe(false);
  expect(prefs.current.value.sounds).toEqual({ ...sounds, microphoneOff: defaultSounds.microphoneOff });
  prefs.selectPreset('custom-2');
  expect(prefs.current.value.name).toBe('夜间');
  expect(storage.setItem.mock.calls[0][1]).not.toContain('uisfx/');
});

it('复制方案后开关和音色独立，音量和成员入场偏好共用，重开恢复原选择', () => {
  let stored: string | null = null;
  const storage = { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; } };
  const prefs = useCallSoundPreferences('self', storage);
  prefs.setEnabled('joined', false);
  prefs.setVolume(0.3);
  prefs.setCustomEntrances(false);
  prefs.setSound('joined', 'local:one.wav');
  prefs.createPreset('Google Material Design', true);
  expect(prefs.current.value.custom).toBe(false);
  expect(bundledSounds.size).toBe(9);
  expect(prefs.current.value.sounds.joined).toBe(defaultSounds.joined);
  prefs.createPreset('深夜', true);
  expect(prefs.enabled.joined).toBe(false);
  prefs.setEnabled('joined', true);
  prefs.setSound('joined', 'local:one.wav');
  prefs.renamePreset('夜间');
  const restored = useCallSoundPreferences('self', storage);
  expect(restored.current.value.name).toBe('夜间');
  expect(restored.current.value.sounds.joined).toBe('local:one.wav');
  expect(restored.enabled.joined).toBe(true);
  restored.createPreset('从默认开始', false);
  expect(restored.enabled.joined).toBe(false);
  expect(restored.current.value.sounds.joined).toBe(defaultSounds.joined);
  restored.deletePreset();
  expect(restored.current.value.id).toBe('default');
  expect(restored.customEntrances.value).toBe(false);
  expect(restored.volume.value).toBe(0.3);
});

it('内置配置改名后，原有同名自建配置仍按 ID 恢复', () => {
  const enabled = Object.fromEntries(CALL_SOUND_EVENTS.map(event => [event.id, true]));
  const custom = { id: 'custom-night', name: 'Google Material Design', sounds: defaultSounds, enabled };
  const stored = { volume: 1, customEntrances: true, enabled, selected: custom.id, custom: [custom] };
  const prefs = useCallSoundPreferences('self', { getItem: () => JSON.stringify(stored), setItem: vi.fn() });
  expect(prefs.error.value).toBe('');
  expect(prefs.current.value.id).toBe(custom.id);
  expect(prefs.current.value.custom).toBe(true);
});

it('旧版内置和自建配置补上消息音，保留原有开关、音量、自选文件和后续静音选择', () => {
  const events = CALL_SOUND_EVENTS.filter(event => event.id !== 'messageReceived');
  const enabled = Object.fromEntries(events.map(({ id }) => [id, id !== 'joined']));
  const sounds = Object.fromEntries(events.map(({ id }) => [id, id === 'left' ? 'local:bye.wav' : defaultSounds[id]]));
  const custom = { id: 'custom-night', name: '夜间', enabled, sounds };
  let stored = JSON.stringify({ enabled, volume: 0.2, customEntrances: false, selected: custom.id, custom: [custom] });
  const storage = { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value; } };
  const prefs = useCallSoundPreferences('self', storage);
  expect(prefs.error.value).toBe('');
  expect(prefs.volume.value).toBe(0.2);
  expect(prefs.current.value.id).toBe(custom.id);
  expect(prefs.current.value.sounds).toEqual({ ...sounds, messageReceived: defaultSounds.messageReceived });
  expect(prefs.enabled.joined).toBe(false);
  expect(prefs.enabled.messageReceived).toBe(true);
  prefs.setEnabled('messageReceived', false);
  expect(useCallSoundPreferences('self', storage).enabled.messageReceived).toBe(false);
  prefs.selectPreset('default');
  expect(prefs.enabled.messageReceived).toBe(true);
});

it('默认开启全部提示，只有一个音量，开关不修改其他事件', () => {
  const storage = { getItem: () => null, setItem: vi.fn() };
  const preferences = useCallSoundPreferences('self', storage);
  expect(CALL_SOUND_EVENTS).toHaveLength(11);
  expect(preferences.volume.value).toBe(1);
  preferences.setEnabled('microphoneOff', false);
  preferences.setVolume(0.4);
  const saved = JSON.parse(storage.setItem.mock.calls.at(-1)![1]);
  expect(saved.volume).toBe(0.4);
  expect(saved.enabled.microphoneOff).toBe(false);
  expect(saved.enabled.participantJoined).toBe(true);
  const restored = useCallSoundPreferences('self', { getItem: () => JSON.stringify(saved), setItem: vi.fn() });
  expect(restored.enabled.microphoneOff).toBe(false);
});

it('错误设置和写入失败明确反馈，当前操作仍可使用', () => {
  const preferences = useCallSoundPreferences('self', { getItem: () => '{bad', setItem: () => { throw new Error('denied'); } });
  expect(preferences.error.value).toContain('无法读取');
  preferences.setCustomEntrances(false);
  expect(preferences.customEntrances.value).toBe(false);
  expect(preferences.error.value).toContain('未能保存');
});

it('升级保留原音量和事件开关，只默认开启缺少的收听提示', () => {
  const oldEvents = Object.fromEntries(CALL_SOUND_EVENTS.filter(event => !event.id.startsWith('listening')).map(event => [event.id, false]));
  const saved = { volume: 0.3, customEntrances: false, enabled: { ...oldEvents, recordingStarted: false, recordingStopped: true } };
  const storage = { getItem: () => JSON.stringify(saved), setItem: vi.fn() };
  const preferences = useCallSoundPreferences('self', storage);
  expect(preferences.error.value).toBe('');
  expect(preferences.volume.value).toBe(0.3);
  expect(preferences.customEntrances.value).toBe(false);
  expect(preferences.enabled.joined).toBe(false);
  expect(preferences.enabled.listeningOn).toBe(true);
  expect(preferences.enabled.listeningOff).toBe(true);
  preferences.setEnabled('listeningOff', false);
  const next = JSON.parse(storage.setItem.mock.calls.at(-1)![1]);
  expect(next.enabled.listeningOff).toBe(false);
  const restored = useCallSoundPreferences('self', { getItem: () => JSON.stringify(next), setItem: vi.fn() });
  expect(restored.enabled.listeningOff).toBe(false);
  expect(next.enabled).not.toHaveProperty('recordingStarted');
  expect(next.enabled).not.toHaveProperty('recordingStopped');
});
