import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { ref } from 'vue';
import { expect, it, vi } from 'vitest';

const script = parse(readFileSync(new URL('./App.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const source = ts.createSourceFile('App.ts', script, ts.ScriptTarget.Latest, true);
const callbacks = source.statements.filter(statement => ts.isFunctionDeclaration(statement)
  && ['toggleScreenShare', 'toggleRecording', 'refreshRecordingAvailability', 'openSavedRecordings'].includes(statement.name?.text ?? ''));
const compiled = ts.transpile(callbacks.map(statement => statement.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });
function fixture() {
  const state = { desktop: { getRecordingLibrary: vi.fn() }, hasRecordings: ref<boolean | null>(null), recordingLibraryRevision: 0,
    appDisposed: false, appNotice: ref({ id: 1 }), console: { warn: vi.fn() }, settingsOpen: ref(false), settingsSection: ref('account'),
    settingsView: ref({ interactionBlocked: false, leaving: false }), recordingLibraryContext: ref<{ groupId?: string } | null>(null),
    openSettings: vi.fn(async () => { state.settingsOpen.value = true; state.settingsSection.value = 'recording'; }), dismissAppNotice: vi.fn(),
    rtc: { room: {}, screenShareActive: false, toggleMedia: vi.fn(async () => {}) }, connected: ref(true),
    recording: { settings: ref({ autoRecord: false }), active: ref(false), busy: ref(false), start: vi.fn(async () => {}), stop: vi.fn(async () => {}) },
    Track: { Source: { ScreenShare: 'screen' } } };
  const actions = runInNewContext(`${compiled}\n({toggleScreenShare,toggleRecording,refreshRecordingAvailability,openSavedRecordings})`, state) as {
    toggleScreenShare(recordAfterStart?: boolean): Promise<void>;
    toggleRecording(): Promise<void>;
    refreshRecordingAvailability(): Promise<void>; openSavedRecordings(event: unknown): Promise<void>;
  };
  return { state, ...actions };
}
it('录制切换先开始再停止，启动或保存期间的再次按键不重复触发', async () => {
  const f = fixture();
  const { recording } = f.state;
  recording.start.mockImplementationOnce(async () => { recording.active.value = true; });
  await f.toggleRecording();
  expect(recording.start).toHaveBeenCalledOnce();
  recording.busy.value = true;
  await f.toggleRecording();
  expect(recording.stop).not.toHaveBeenCalled();
  recording.busy.value = false;
  await f.toggleRecording();
  expect(recording.stop).toHaveBeenCalledOnce();
  expect(f.state.rtc.toggleMedia).not.toHaveBeenCalled();
});
it('仅在新共享成功后录制，默认关闭且手动共享并录制仍可用', async () => {
  const f = fixture();
  const { rtc, recording } = f.state;
  rtc.toggleMedia.mockImplementation(async () => { rtc.screenShareActive = !rtc.screenShareActive; });
  await f.toggleScreenShare();
  expect(recording.start).not.toHaveBeenCalled();
  recording.settings.value.autoRecord = true;
  await f.toggleScreenShare();
  expect(recording.start).not.toHaveBeenCalled();
  await f.toggleScreenShare();
  expect(recording.start).toHaveBeenCalledOnce();
  await f.toggleScreenShare();
  recording.settings.value.autoRecord = false;
  await f.toggleScreenShare(true);
  expect(recording.start).toHaveBeenCalledTimes(2);
});

it('取消共享或发布期间切换房间时不启动自动录制', async () => {
  const f = fixture();
  f.state.recording.settings.value.autoRecord = true;
  await f.toggleScreenShare();
  f.state.rtc.toggleMedia.mockImplementationOnce(async () => {
    f.state.rtc.room = {};
    f.state.rtc.screenShareActive = true;
  });
  await f.toggleScreenShare();
  expect(f.state.recording.start).not.toHaveBeenCalled();
});
it('只显示存在可读视频的入口，失效和活动条目不算，继续检查后续页', async () => {
  const f = fixture();
  f.state.desktop.getRecordingLibrary.mockResolvedValueOnce({ items: [
    { availability: 'missing', state: 'saved', bytes: 100 }, { availability: 'available', state: 'recording', bytes: 100 },
  ], hasMore: true }).mockResolvedValueOnce({ items: [{ availability: 'available', state: 'saved', bytes: 100 }], hasMore: false });
  await f.refreshRecordingAvailability();
  expect(f.state.hasRecordings.value).toBe(true);
  expect(f.state.desktop.getRecordingLibrary).toHaveBeenLastCalledWith(2);
  f.state.desktop.getRecordingLibrary.mockResolvedValue({ items: [], hasMore: false });
  await f.refreshRecordingAvailability();
  expect(f.state.hasRecordings.value).toBe(false);
});

it('打开设置期间出现的新通知不会被旧录像通知的跳转清掉', async () => {
  const f = fixture();
  f.state.openSettings.mockImplementationOnce(async () => {
    f.state.settingsOpen.value = true;
    f.state.settingsSection.value = 'recording';
    f.state.appNotice.value = { id: 2 };
  });
  await f.openSavedRecordings({});
  expect(f.state.recordingLibraryContext.value).toEqual({});
  expect(f.state.dismissAppNotice).not.toHaveBeenCalled();
});
it('旧列表响应不能覆盖新保存结果，读取失败不假报有录像', async () => {
  const f = fixture();
  let resolve!: (value: unknown) => void;
  f.state.desktop.getRecordingLibrary.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const reading = f.refreshRecordingAvailability();
  f.state.recordingLibraryRevision++;
  f.state.hasRecordings.value = true;
  resolve({ items: [], hasMore: false });
  await reading;
  expect(f.state.hasRecordings.value).toBe(true);
  f.state.desktop.getRecordingLibrary.mockRejectedValueOnce(new Error('unavailable'));
  await f.refreshRecordingAvailability();
  expect(f.state.hasRecordings.value).toBeNull();
  expect(f.state.console.warn).toHaveBeenCalledOnce();
});
it('成功通知先进入录制设置再打开管理器，被设置编辑阻止时不叠加窗口', async () => {
  const f = fixture();
  const event = {};
  await f.openSavedRecordings(event);
  expect(f.state.openSettings).toHaveBeenCalledWith('recording', event);
  expect(f.state.recordingLibraryContext.value).toEqual({});
  expect(f.state.settingsOpen.value).toBe(true);
  f.state.recordingLibraryContext.value = null;
  f.state.settingsView.value.interactionBlocked = true;
  await f.openSavedRecordings(event);
  expect(f.state.recordingLibraryContext.value).toBeNull();
  expect(f.state.dismissAppNotice).toHaveBeenCalledTimes(1);
});
