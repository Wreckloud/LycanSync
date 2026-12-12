import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { computed, effectScope, reactive, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { useScreenShareSelection } from './rtc/useScreenShareSelection';

const script = parse(readFileSync(new URL('./App.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const source = ts.createSourceFile('App.ts', script, ts.ScriptTarget.Latest, true);
const functions = ['requestNativeScreenSource', 'toggleScreenShare', 'shareCurrentGame', 'shareAndRecord', 'updateVoiceMode'];
const variables = ['currentGame', 'gameShareBusy'];
const compiled = ts.transpile(source.statements.filter(statement => ts.isFunctionDeclaration(statement)
  ? functions.includes(statement.name?.text ?? '') : ts.isVariableStatement(statement)
    && statement.declarationList.declarations.some(declaration => variables.includes(declaration.name.getText(source))))
  .map(statement => statement.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });
const capabilities = () => Promise.resolve({ screenShareAudioCapture: { available: true, reason: 'windowsApplicationLoopbackProcessTree' } });

const scopes: ReturnType<typeof effectScope>[] = [];
afterEach(() => { scopes.splice(0).forEach(scope => scope.stop()); vi.useRealTimers(); vi.unstubAllGlobals(); });

function setup(shareAudio = false) {
  vi.stubGlobal('localStorage', { getItem: (key: string) => {
    if (key === 'lycansync.screen-share') return JSON.stringify({ hideCursor: true });
    return key === 'lycansync.screen-share-audio.process' ? String(shareAudio) : null;
  }, setItem: vi.fn() });
  const game: DetectedActivity = { type: 'GAME', name: '自定义游戏名', startedAt: '2026-11-10T00:00:00Z', windowIds: ['22'] };
  const sources: NativeVideoSource[] = [
    { sourceId: 'screen', kind: 'monitor', title: '屏幕' },
    { sourceId: 'other', kind: 'window', windowId: '11', title: '自定义游戏名' },
    { sourceId: 'game', kind: 'window', windowId: '22', title: '原始窗口标题' },
  ].map(item => ({ ...item, kind: item.kind as 'window' | 'monitor', width: 640, height: 480, primary: false }));
  const state = {
    computed, desktop: { listNativeVideoSources: vi.fn(async () => ({ revision: 1, discoveryId: 'discovery', sources })),
      getCurrentActivity: vi.fn(async (): Promise<DetectedActivity | null> => game),
      getNativeVideoSourceThumbnails: vi.fn(async () => []), cancelNativeVideoSourceThumbnails: vi.fn(),
      prepareNativeVideoSource: vi.fn(async () => ({ prepared: true })), reportCapturePickerTiming: vi.fn() },
    captureRequest: ref<ReturnType<typeof useScreenShareSelection>['captureRequest']['value']>(null), currentActivity: ref<DetectedActivity | null>(game),
    captureQuality: ref('custom'), captureCustomQuality: ref({ resolution: 1440, fps: 60 }),
    viewerNotice: ref(''), appDisposed: false, connected: ref(true), screenShareLimitReached: ref(false), requestedGame: null as DetectedActivity | null,
    Track: { Source: { ScreenShare: 'screen_share' } },
    rtc: reactive({ room: {}, screenShareActive: false, busySources: [] as string[], screenShareQualityBusy: false, screenShareSourceBusy: false,
      toggleMedia: vi.fn(async () => {}) }),
    recording: { busy: ref(false), settings: ref({ autoRecord: false }), start: vi.fn(async () => {}) },
    audioShortcuts: { error: '', bindings: { pushToTalk: '' }, setVoiceMode: vi.fn() }, openSettings: vi.fn(),
  };
  const scope = effectScope(); scopes.push(scope);
  const captureSelection = scope.run(() => useScreenShareSelection({ desktop: state.desktop, notice: state.viewerNotice,
    sourcesElement: () => undefined, room: () => state.connected.value ? state.rtc.room : null,
    sharing: () => state.rtc.screenShareActive, activity: () => state.currentActivity.value }))!;
  captureSelection.captureQuality.value = 'custom';
  captureSelection.captureCustomQuality.value = { resolution: 1440, fps: 60 };
  state.captureRequest = captureSelection.captureRequest;
  const resolveGameScreenSource = (target: DetectedActivity, pending: ReturnType<typeof capabilities>) => captureSelection.requestNativeScreenSource(pending, target);
  const app = runInNewContext(`${compiled}\n({ ${functions.join(', ')}, currentGame, resolveGameScreenSource })`, Object.assign(state, { captureSelection, resolveGameScreenSource })) as {
    resolveGameScreenSource: (game: DetectedActivity, pendingCapabilities: ReturnType<typeof capabilities>) => Promise<unknown>;
    requestNativeScreenSource: (pendingCapabilities: ReturnType<typeof capabilities>) => Promise<unknown>;
    toggleScreenShare: () => Promise<void>; shareCurrentGame: () => Promise<void>; shareAndRecord: () => Promise<void>;
    updateVoiceMode: (mode: string, opener: unknown) => void;
  };
  return { app, state, sources, game, captureSelection, resolve: () => app.resolveGameScreenSource(game, capabilities()) };
}

it('直分享按窗口身份匹配，忽略名称并继承画质、光标，声音默认关闭', async () => {
  const f = setup();
  f.state.requestedGame = f.game;
  expect(await f.app.requestNativeScreenSource(capabilities())).toEqual({ sourceId: 'game', discoveryId: 'discovery', quality: 'custom', customQuality: { resolution: 1440, fps: 60 },
    captureSettings: { hideCursor: true, hideBorder: false, windowMethod: 'auto' }, shareAudio: false, pictureOnly: true });
  expect(f.state.captureRequest.value).toBeNull();
});

it.each(['multiple', 'failure'])('%s 立即结束，不猜测窗口或自动共享桌面', async scenario => {
  const f = setup();
  if (scenario === 'multiple') f.game.windowIds!.push('11');
  if (scenario === 'failure') f.state.desktop.listNativeVideoSources.mockRejectedValue(new Error('unavailable'));
  expect(await f.resolve()).toBeNull();
  expect(f.state.viewerNotice.value).not.toBe('');
});

it.each(['missing', 'differentSession', 'noActivity'])('%s 等待本次游戏窗口，15 秒内不共享其他来源', async scenario => {
  vi.useFakeTimers();
  const f = setup();
  if (scenario === 'missing') f.sources.pop();
  if (scenario === 'differentSession') f.state.desktop.getCurrentActivity.mockResolvedValue({ ...f.game, startedAt: 'another-session' });
  if (scenario === 'noActivity') f.state.desktop.getCurrentActivity.mockResolvedValue(null);
  const completed = vi.fn();
  const pending = f.resolve().then(result => { completed(result); return result; });
  await vi.advanceTimersByTimeAsync(14_999);
  expect(completed).not.toHaveBeenCalled();
  expect(f.captureSelection.quickShareWaiting.value).toBe(true);
  expect(f.state.viewerNotice.value).toBe('');
  expect(f.state.captureRequest.value).toBeNull();
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toBeNull();
  expect(f.captureSelection.quickShareWaiting.value).toBe(false);
  expect(f.state.viewerNotice.value).toContain('等待游戏窗口超时');
  const requests = f.state.desktop.listNativeVideoSources.mock.calls.length;
  await vi.advanceTimersByTimeAsync(750);
  expect(f.state.desktop.listNativeVideoSources).toHaveBeenCalledTimes(requests);
});

it('取消快速共享立即结束等待，不再枚举或启动共享', async () => {
  vi.useFakeTimers();
  const f = setup();
  f.sources.pop();
  const pending = f.resolve();
  await vi.advanceTimersByTimeAsync(750);
  expect(f.captureSelection.quickShareWaiting.value).toBe(true);
  f.captureSelection.cancelQuickShare();
  expect(await pending).toBeNull();
  expect(f.captureSelection.quickShareWaiting.value).toBe(false);
  const requests = f.state.desktop.listNativeVideoSources.mock.calls.length;
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.state.desktop.listNativeVideoSources).toHaveBeenCalledTimes(requests);
  expect(f.state.rtc.toggleMedia).not.toHaveBeenCalled();
  expect(f.state.viewerNotice.value).toBe('');
});

it.each([false, true])('快速共享仅在要求应用声音时因声音检查失败停止，开启声音为 %s', async shareAudio => {
  const f = setup(shareAudio);
  const selection = await f.app.resolveGameScreenSource(f.game, Promise.reject(new Error('capabilities')));
  if (shareAudio) expect(selection).toBeNull();
  else expect(selection).toMatchObject({ sourceId: 'game', pictureOnly: true, shareAudio: false });
});

it('快速共享迟到结果不进入新房间', async () => {
  const f = setup();
  f.state.desktop.listNativeVideoSources.mockImplementation(async () => {
    f.state.rtc.room = {};
    return { revision: 1, discoveryId: 'new', sources: f.sources };
  });
  expect(await f.resolve()).toBeNull();
  expect(f.state.viewerNotice.value).toBe('');
});

it('游戏入口借用原有共享启动流程，结束后清除直分享请求', async () => {
  const f = setup();
  f.state.rtc.toggleMedia.mockImplementation(async () => { expect(f.state.requestedGame).toEqual(f.game); });
  await f.app.shareCurrentGame();
  expect(f.state.rtc.toggleMedia).toHaveBeenCalledWith('screen_share');
  expect(f.state.requestedGame).toBeNull();
  f.state.rtc.toggleMedia.mockClear();
  f.state.rtc.screenShareActive = true;
  await f.app.shareCurrentGame();
  expect(f.state.rtc.toggleMedia).not.toHaveBeenCalled();
});

it.each(['success', 'cancel', 'leave', 'switch', 'disposed'])('共享并录制：%s 只在同一房间成功启动共享后录制', async outcome => {
  const f = setup();
  f.state.rtc.toggleMedia.mockImplementation(async () => {
    f.state.rtc.screenShareActive = outcome !== 'cancel';
    if (outcome === 'leave') f.state.connected.value = false;
    if (outcome === 'switch') f.state.rtc.room = {};
    if (outcome === 'disposed') f.state.appDisposed = true;
  });
  await f.app.shareAndRecord();
  expect(f.state.recording.start).toHaveBeenCalledTimes(outcome === 'success' ? 1 : 0);
});

it.each([false, true])('普通共享只在启用自动录制时启动录制，停止共享不会重开录制（%s）', async autoRecord => {
  const f = setup();
  f.state.recording.settings.value.autoRecord = autoRecord;
  f.state.rtc.toggleMedia.mockImplementation(async () => { f.state.rtc.screenShareActive = !f.state.rtc.screenShareActive; });

  await f.app.toggleScreenShare();
  expect(f.state.rtc.screenShareActive).toBe(true);
  expect(f.state.recording.start).toHaveBeenCalledTimes(autoRecord ? 1 : 0);
  await f.app.toggleScreenShare();
  expect(f.state.rtc.screenShareActive).toBe(false);
  expect(f.state.recording.start).toHaveBeenCalledTimes(autoRecord ? 1 : 0);
});

it('未绑定入口进入设置但不再注入重复提示，不提前开启按键发言', () => {
  const f = setup();
  const opener = {};
  f.app.updateVoiceMode('pushToTalk', opener);
  expect(f.state.openSettings).toHaveBeenCalledWith('shortcuts', opener);
  expect(f.state.audioShortcuts.error).toBe('');
  expect(f.state.audioShortcuts.setVoiceMode).not.toHaveBeenCalled();
  f.state.audioShortcuts.bindings.pushToTalk = 'F2';
  f.app.updateVoiceMode('pushToTalk', opener);
  expect(f.state.audioShortcuts.setVoiceMode).toHaveBeenCalledWith('pushToTalk');
});

it('快速共享等待最小化游戏恢复后再返回本次窗口', async () => {
  vi.useFakeTimers();
  const f = setup();
  f.sources[2]!.minimized = true;
  const completed = vi.fn();
  const pending = f.resolve().then(result => { completed(result); return result; });
  await vi.advanceTimersByTimeAsync(750);
  expect(completed).not.toHaveBeenCalled();
  expect(f.captureSelection.quickShareWaiting.value).toBe(true);
  f.sources[2]!.minimized = false;
  await vi.advanceTimersByTimeAsync(750);
  expect(await pending).toMatchObject({ sourceId: 'game', discoveryId: 'discovery' });
  expect(f.captureSelection.quickShareWaiting.value).toBe(false);
  expect(f.state.viewerNotice.value).toBe('');
});
