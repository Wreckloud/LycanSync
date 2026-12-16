import { effectScope, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { useCallSounds } from './useCallSounds';
import { useCallSoundPreferences } from '../settings/useCallSoundPreferences';

afterEach(() => vi.unstubAllGlobals());
function fixture() {
  const nodes: Array<{ stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const context = { state: 'running', currentTime: 0, destination: {}, resume: vi.fn(async () => {}), close: vi.fn(async () => {}),
    decodeAudioData: vi.fn(async (_bytes: ArrayBuffer) => ({ duration: 1, numberOfChannels: 1,
      getChannelData: () => new Float32Array([0, 0.2, -0.1, 0.1]) })),
    createGain: vi.fn(() => ({ gain: { value: 0, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect() { return this; }, disconnect: vi.fn() })),
    createBufferSource: vi.fn(() => node()) };
  function node() {
    const source = { frequency: { setValueAtTime: vi.fn() }, type: '', buffer: null, onended: null,
      connect() { return context.createGain(); }, start: vi.fn(), stop: vi.fn(), disconnect: vi.fn() };
    nodes.push(source);
    return source;
  }
  const constructor = vi.fn(function () { return context; });
  vi.stubGlobal('AudioContext', constructor);
  const fetchAudio = vi.fn(async (_url: string, _options?: RequestInit) => ({ ok: true, status: 200,
    arrayBuffer: async () => new ArrayBuffer(8) }));
  vi.stubGlobal('fetch', fetchAudio);
  const scope = effectScope();
  const output = ref(1);
  const preferences = useCallSoundPreferences('self', { getItem: () => null, setItem: vi.fn() });
  const sounds = scope.run(() => useCallSounds(output, preferences))!;
  return { scope, output, preferences, sounds, context, nodes, constructor, fetchAudio };
}

it('消息音从实际播放起间隔三秒，关闭或试听不占间隔，离房不撤销消息音', async () => {
  const f = fixture();
  const now = vi.spyOn(performance, 'now').mockReturnValue(100);
  try {
    f.preferences.setEnabled('messageReceived', false);
    expect(await f.sounds.messageReceived()).toBe(false);
    expect(f.constructor).not.toHaveBeenCalled();
    expect(await f.sounds.preview('messageReceived')).toBe(true);
    expect(f.fetchAudio.mock.calls[0][0]).toBe('/sounds/material/notification_simple-01.ogg');
    f.preferences.setEnabled('messageReceived', true);
    const message = f.sounds.messageReceived();
    await f.sounds.left();
    expect(await message).toBe(true);
    now.mockReturnValue(3099);
    expect(await f.sounds.messageReceived()).toBe(false);
    expect(await f.sounds.preview('messageReceived')).toBe(true);
    now.mockReturnValue(3100);
    expect(await Promise.all([f.sounds.messageReceived(), f.sounds.messageReceived()])).toEqual([false, true]);
    expect(f.nodes).toHaveLength(5);
  } finally { now.mockRestore(); f.scope.stop(); }
});

it('通话与试听立即跟随方案，成员不播放自定义入场时使用当前搭配', async () => {
  const f = fixture();
  try {
    f.preferences.createPreset('自选', true);
    f.preferences.setSound('participantJoined', 'material/navigation_hover-tap.ogg');
    f.preferences.setSound('microphoneOff', 'material/navigation-cancel.ogg');
    f.preferences.setCustomEntrances(false);
    await f.sounds.participantEntranceSound('friend', new Uint8Array([1]));
    await f.sounds.microphoneChanged(false);
    await f.sounds.preview('microphoneOff');
    f.preferences.setSound('microphoneOff', 'material/navigation_backward-selection.ogg');
    await f.sounds.microphoneChanged(false);
    f.preferences.selectPreset('default');
    await f.sounds.microphoneChanged(false);
    expect(f.fetchAudio.mock.calls.map(([url]) => url)).toEqual([
      '/sounds/material/navigation_hover-tap.ogg', '/sounds/material/navigation-cancel.ogg',
      '/sounds/material/navigation_backward-selection.ogg', '/sounds/material/navigation_backward-selection-minimal.ogg',
    ]);
  } finally { f.scope.stop(); }
});

it('单项试听不受开关限制，切换配置撤销旧的试听与尚未播放的通话提示', async () => {
  const f = fixture();
  try {
    f.preferences.setEnabled('joined', false);
    expect(await f.sounds.preview('joined')).toBe(true);
    expect(f.sounds.previewing.value).toBe('joined');
    let resume!: () => void;
    f.context.state = 'suspended';
    f.context.resume.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    const pending = f.sounds.screenShareStarted();
    f.preferences.createPreset('自选', true);
    resume();
    expect(await pending).toBe(false);
    expect(f.nodes[0].stop).toHaveBeenCalledOnce();
    expect(f.sounds.previewing.value).toBeNull();
    expect(f.nodes).toHaveLength(1);
  } finally { f.scope.stop(); }
});

it('关闭事件和总提示音静音时不创建播放器，不改变总输出音量', async () => {
  const f = fixture();
  f.preferences.setEnabled('microphoneOff', false);
  await f.sounds.microphoneChanged(false);
  expect(f.constructor).not.toHaveBeenCalled();
  f.preferences.setVolume(0);
  await f.sounds.joined();
  expect(f.constructor).not.toHaveBeenCalled();
  expect(f.output.value).toBe(1);
  f.scope.stop();
});

it('关闭自定义入场使用默认提示；关闭成员加入后不解码或播放', async () => {
  const f = fixture();
  f.preferences.setCustomEntrances(false);
  await f.sounds.participantEntranceSound('friend', new Uint8Array([1]));
  expect(f.fetchAudio).toHaveBeenCalledWith('/sounds/material/navigation_forward-selection.ogg', expect.anything());
  expect(f.context.decodeAudioData).toHaveBeenCalledOnce();
  expect(f.context.createBufferSource).toHaveBeenCalledOnce();
  f.preferences.setEnabled('participantJoined', false);
  await f.sounds.participantEntranceSound('other', new Uint8Array([1]));
  expect(f.context.createBufferSource).toHaveBeenCalledOnce();
  f.scope.stop();
  expect(f.context.close).toHaveBeenCalledOnce();
});

it('关闭试听会停止所有试听节点，迟到的恢复不能在退出栏目后播放', async () => {
  const f = fixture();
  await f.sounds.preview('joined');
  f.sounds.stopPreview();
  expect(f.nodes.every(node => node.stop.mock.calls.length === 1 && node.disconnect.mock.calls.length >= 1)).toBe(true);
  f.context.state = 'suspended';
  let resume!: () => void;
  f.context.resume.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
  const playing = f.sounds.preview('microphoneOn');
  f.sounds.stopPreview();
  resume();
  expect(await playing).toBe(false);
  expect(f.nodes).toHaveLength(1);
  f.scope.stop();
});

it('默认音效复用解码，停止共享播放原结束录制音', async () => {
  const f = fixture();
  try {
    await f.sounds.joined();
    await f.sounds.participantEntranceSound('friend', new Uint8Array([1]));
    // 自定义音效不占用默认素材缓存。
    f.preferences.setCustomEntrances(false);
    await f.sounds.participantEntranceSound('other', new Uint8Array([1]));
    expect(f.fetchAudio).toHaveBeenCalledOnce();
    await f.sounds.screenShareStarted(); await f.sounds.screenShareStopped();
    expect(f.fetchAudio.mock.calls.map(([url]) => url)).toEqual([
      '/sounds/material/navigation_forward-selection.ogg',
      '/sounds/material/navigation_selection-complete-celebration.ogg',
      '/sounds/material/navigation-cancel.ogg',
    ]);
  } finally { f.scope.stop(); }
});

it('首次加载的开麦音晚于静音操作返回时，不补播旧状态', async () => {
  const f = fixture();
  let complete!: (value: Awaited<ReturnType<typeof f.fetchAudio>>) => void;
  f.fetchAudio.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  try {
    const starting = f.sounds.microphoneChanged(true);
    await vi.waitFor(() => expect(f.fetchAudio).toHaveBeenCalledOnce());
    expect(await f.sounds.microphoneChanged(false)).toBe(true);
    complete({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) });
    expect(await starting).toBe(false);
    expect(f.nodes).toHaveLength(1);
  } finally { f.scope.stop(); }
});

it('默认音效加载失败返回失败，后续试听能够重新加载', async () => {
  const f = fixture();
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    f.fetchAudio.mockResolvedValueOnce({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) });
    expect(await f.sounds.preview('screenShareStarted')).toBe(false);
    expect(f.nodes).toHaveLength(0);
    expect(await f.sounds.preview('screenShareStarted')).toBe(true);
    expect(f.fetchAudio).toHaveBeenCalledTimes(2);
  } finally { warning.mockRestore(); f.scope.stop(); }
});

it('收听按确认后的素材播放，关闭事件后不加载，试听仍可播放', async () => {
  const f = fixture();
  try {
    f.preferences.setEnabled('listeningOff', false);
    expect(await f.sounds.listeningChanged(false)).toBe(false);
    expect(f.fetchAudio).not.toHaveBeenCalled();
    expect(await f.sounds.preview('listeningOff')).toBe(true);
    expect(await f.sounds.listeningChanged(true)).toBe(true);
    expect(f.fetchAudio.mock.calls.map(([url]) => url)).toEqual([
      '/sounds/material/navigation_hover-tap.ogg',
      '/sounds/material/navigation_forward-selection-minimal-short.wav',
    ]);
  } finally { f.scope.stop(); }
});

it('收听切换取消还在加载的麦克风提示，避免联动时补播旧声音', async () => {
  const f = fixture();
  let complete!: (value: Awaited<ReturnType<typeof f.fetchAudio>>) => void;
  f.fetchAudio.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  try {
    const starting = f.sounds.microphoneChanged(true);
    await vi.waitFor(() => expect(f.fetchAudio).toHaveBeenCalledOnce());
    expect(await f.sounds.listeningChanged(false)).toBe(true);
    complete({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) });
    expect(await starting).toBe(false);
    expect(f.nodes).toHaveLength(1);
  } finally { f.scope.stop(); }
});

it('销毁会话取消素材读取，迟到数据不能创建播放节点', async () => {
  const f = fixture();
  let complete!: (value: Awaited<ReturnType<typeof f.fetchAudio>>) => void;
  f.fetchAudio.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const playing = f.sounds.preview('joined');
  await vi.waitFor(() => expect(f.fetchAudio).toHaveBeenCalledOnce());
  const signal = f.fetchAudio.mock.calls[0][1]!.signal!;
  f.scope.stop();
  expect(signal.aborted).toBe(true);
  complete({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) });
  expect(await playing).toBe(false);
  expect(f.context.decodeAudioData).not.toHaveBeenCalled();
  expect(f.nodes).toHaveLength(0);
});

it('离房撤销尚未触发的成员加入提示，不在退出后加载旧提示音', async () => {
  vi.useFakeTimers();
  const f = fixture();
  try {
    f.sounds.participantJoined('friend');
    expect(await f.sounds.left()).toBe(true);
    await vi.advanceTimersByTimeAsync(700);
    expect(f.fetchAudio.mock.calls.map(([url]) => url)).toEqual(['/sounds/material/navigation_backward-selection.ogg']);
    expect(f.nodes).toHaveLength(1);
  } finally { f.scope.stop(); vi.useRealTimers(); }
});

it.each(['microphoneOn', 'listeningOn', 'screenShareStarted'] as const)('离房取消迟到的 %s，继续播放离房音和设置试听', async event => {
  const f = fixture();
  let complete!: (value: Awaited<ReturnType<typeof f.fetchAudio>>) => void;
  f.fetchAudio.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  try {
    const roomSound = event === 'microphoneOn' ? f.sounds.microphoneChanged(true)
      : event === 'listeningOn' ? f.sounds.listeningChanged(true) : f.sounds.screenShareStarted();
    await vi.waitFor(() => expect(f.fetchAudio).toHaveBeenCalledOnce());
    const preview = f.sounds.preview(event);
    expect(await f.sounds.left()).toBe(true);
    expect(f.nodes).toHaveLength(1);
    complete({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) });
    expect(await roomSound).toBe(false);
    expect(await preview).toBe(true);
    expect(f.nodes).toHaveLength(2);
    expect(f.fetchAudio).toHaveBeenCalledTimes(2);
    expect(await f.sounds.joined()).toBe(true);
  } finally { f.scope.stop(); }
});

it.each(['participantLeft', 'left'] as const)('%s 取消仍在解码的自定义入场，不补播旧声音或默认加入提示', async event => {
  const f = fixture();
  let decoded!: (value: Awaited<ReturnType<typeof f.context.decodeAudioData>>) => void;
  f.context.decodeAudioData.mockImplementationOnce(() => new Promise(resolve => { decoded = resolve; }));
  try {
    const entrance = f.sounds.participantEntranceSound('friend', new Uint8Array([1]));
    await vi.waitFor(() => expect(decoded).toBeDefined());
    if (event === 'left') await f.sounds.left();
    else f.sounds.participantLeft('friend');
    await vi.waitFor(() => expect(f.nodes).toHaveLength(1));
    decoded({ duration: 1, numberOfChannels: 1, getChannelData: () => new Float32Array([0.2]) });
    await entrance;
    expect(f.nodes).toHaveLength(1);
    expect(f.fetchAudio).toHaveBeenCalledOnce();
  } finally { f.scope.stop(); }
});
