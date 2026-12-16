import { effectScope, nextTick, shallowRef } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { setNativeScreenRecordingDemand } from '../rtc/nativeScreenVideo';
import { useRecording } from './useRecording';

vi.mock('../rtc/nativeScreenVideo', () => ({ setNativeScreenRecordingDemand: vi.fn(async () => {}) }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

async function fixture(initial: Partial<DesktopRecordingStatus> = {}) {
  let id = 0;
  let status: DesktopRecordingStatus = { holdingResources: false, phase: 'idle', recordingId: null, startedAt: null, bytes: 0,
    error: null, saved: false, continuing: false, applicationAudio: false, ...initial };
  let listener: (state: DesktopRecordingStatus) => void = () => {};
  const settings: RecordingSettings = { directory: 'C:/app/data/recordings', autoRecord: false, applicationAudio: false, microphone: false, friends: false,
    videoHeight: 1080, videoFps: 60 };
  const desktop = {
    getRecordingSettings: vi.fn(async () => ({ ...settings })),
    getRecordingStatus: vi.fn(async () => status),
    onRecordingState: (callback: typeof listener) => { listener = callback; return () => {}; },
    startRecording: vi.fn(async () => {
      status = { ...status, holdingResources: true, phase: 'recording', recordingId: `file-${++id}`, startedAt: Date.now(), saved: false };
      listener(status); return status;
    }),
    stopRecording: vi.fn(async () => { status = { ...status, holdingResources: false, phase: 'saved', saved: true }; listener(status); return status; }),
  };
  vi.stubGlobal('window', { lycanDesktop: desktop });
  const track = shallowRef<MediaStreamTrack | undefined>({ id: 'original' } as MediaStreamTrack);
  const canStart = shallowRef(true);
  const scope = effectScope();
  const recording = scope.run(() => useRecording({ track: () => track.value, canStart: () => canStart.value, voices: () => [] }))!;
  await vi.waitFor(() => expect(recording.busy.value).toBe(false));
  return { recording, desktop, scope, track, canStart, publish: (next: DesktopRecordingStatus) => { status = next; listener(next); } };
}

it('开始录制不弹提示，保存成功提示且周期快照不重复提示', async () => {
  const f = await fixture();
  try {
    expect(f.recording.successNotice.value).toBeNull();
    await f.recording.start();
    expect(f.recording.successNotice.value).toBeNull();
    const started = f.recording.successNotice.value;
    f.publish({ ...f.recording.state.value, bytes: 1024 });
    expect(f.recording.successNotice.value).toBe(started);
    await f.recording.stop();
    expect(f.recording.successNotice.value?.message).toBe('录像已保存到本地录像');
    expect(f.recording.successNotice.value?.saved).toBe(true);
    const saved = f.recording.successNotice.value;
    f.publish({ ...f.recording.state.value });
    expect(f.recording.successNotice.value).toBe(saved);
  } finally { f.scope.stop(); }
});

it.each([null, 'recordingDiskFull'])('共享窗口消失后等待录制收尾，按最终结果提示：%s', async (error) => {
  const f = await fixture({ applicationAudio: true });
  try {
    await f.recording.start();
    f.track.value = undefined;
    await nextTick();
    f.publish({ ...f.recording.state.value, phase: 'stopping' });
    expect(f.desktop.stopRecording).not.toHaveBeenCalled();
    expect(f.recording.notice.value).toBe('');
    expect(f.recording.successNotice.value).toBeNull();

    f.publish({ ...f.recording.state.value, phase: error ? 'failed' : 'saved',
      holdingResources: false, bytes: 365097, saved: !error, error });
    if (error) {
      expect(f.recording.notice.value).toBe('录像目录可用空间不足，请腾出空间或更换目录。');
      expect(f.recording.successNotice.value).toBeNull();
    } else {
      expect(f.recording.notice.value).toBe('');
      expect(f.recording.successNotice.value?.message).toBe('录像已保存到本地录像');
    }
  } finally { f.scope.stop(); }
});

it('周期快照保留故障状态但不重复弹通知，新的故障才重新提示', async () => {
  const f = await fixture();
  try {
    const failed = { ...f.recording.state.value, error: 'recordingDiskFull' };
    f.publish(failed);
    expect(f.recording.noticeTarget.value).toBe('recording');
    const event = f.recording.noticeEvent.value;
    f.publish({ ...failed });
    expect(f.recording.noticeEvent.value).toBe(event);
    f.recording.notice.value = '';
    f.publish({ ...failed });
    expect(f.recording.notice.value).toBe('');
    f.publish({ ...failed, error: null });
    f.publish(failed);
    expect(f.recording.noticeEvent.value).not.toBe(event);
  } finally { f.scope.stop(); }
});

it('来源选择取消不影响当前录像；确认后先保存再换源，换完再开始新段', async () => {
  const f = await fixture();
  try {
    await f.recording.start();
    await f.recording.withSourceChange(async () => false);
    expect(f.desktop.stopRecording).not.toHaveBeenCalled();
    await f.recording.withSourceChange(async before => {
      await before();
      expect(f.recording.active.value).toBe(true);
      expect(f.desktop.stopRecording).toHaveBeenCalledTimes(1);
      f.track.value = { id: 'next' } as MediaStreamTrack;
      await nextTick(); return true;
    });
    expect(f.desktop.startRecording).toHaveBeenCalledTimes(2);
    expect(f.desktop.startRecording).toHaveBeenLastCalledWith('file-1');
    expect(setNativeScreenRecordingDemand).toHaveBeenCalledWith(f.track.value, true);
  } finally { f.scope.stop(); }
});

it('换源时保留上一段已保存的录像，不因为还带有文件编号就续录', async () => {
  const f = await fixture({ phase: 'saved', recordingId: 'old', saved: true });
  try {
    await f.recording.withSourceChange(async before => { await before(); return true; });
    expect(f.desktop.stopRecording).not.toHaveBeenCalled();
    expect(f.desktop.startRecording).not.toHaveBeenCalled();
  } finally { f.scope.stop(); }
});

it('录制开始回复迟于保存事件时保留已保存状态', async () => {
  const f = await fixture();
  let complete!: (value: DesktopRecordingStatus) => void;
  f.desktop.startRecording.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  try {
    const starting = f.recording.start();
    await vi.waitFor(() => expect(f.desktop.startRecording).toHaveBeenCalledOnce());
    const started = { ...f.recording.state.value, phase: 'recording' as const, recordingId: 'late', holdingResources: true };
    f.publish(started);
    f.publish({ ...started, phase: 'saved', holdingResources: false, saved: true });
    complete(started); await starting;
    expect(f.recording.state.value.phase).toBe('saved');
    expect(f.recording.active.value).toBe(false);
  } finally { f.scope.stop(); }
});

it('旧轨道恢复需求的迟到失败，不停止已经替换的新轨道输出', async () => {
  const f = await fixture();
  try {
    await f.recording.start();
    let fail!: (reason: Error) => void;
    vi.mocked(setNativeScreenRecordingDemand).mockImplementationOnce(async () => {});
    vi.mocked(setNativeScreenRecordingDemand).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    f.track.value = { id: 'old-replacement' } as MediaStreamTrack; await nextTick();
    f.track.value = { id: 'current-replacement' } as MediaStreamTrack; await nextTick();
    fail(new Error('old native unavailable')); await nextTick();
    expect(f.desktop.stopRecording).not.toHaveBeenCalled();
    expect(f.recording.active.value).toBe(true);
  } finally { f.scope.stop(); }
});

it('换源间隙主动停止，迟到的新画面不能擅自恢复录制', async () => {
  const f = await fixture();
  try {
    await f.recording.start();
    await f.recording.withSourceChange(async before => { await before(); await f.recording.stop(); return true; });
    expect(f.desktop.startRecording).toHaveBeenCalledTimes(1);
    expect(f.recording.active.value).toBe(false);
  } finally { f.scope.stop(); }
});

it('保存未确认时不执行来源替换，也不叠加新的录像', async () => {
  const f = await fixture();
  try {
    await f.recording.start();
    f.desktop.stopRecording.mockRejectedValueOnce(new Error('recordingStopUnconfirmed'));
    const change = vi.fn(async (before: () => Promise<void>) => { await before(); return true; });
    await expect(f.recording.withSourceChange(change)).rejects.toThrow('recordingStopUnconfirmed');
    expect(f.desktop.startRecording).toHaveBeenCalledTimes(1);
  } finally { f.scope.stop(); }
});

it('长时间录像显示小时，系统时间调整不改变时长，停止后移除计时器', async () => {
  const f = await fixture();
  try {
    vi.useFakeTimers();
    let monotonic = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => monotonic);
    await f.recording.start(); await nextTick();
    expect(f.recording.elapsed.value).toBe('00:00');
    vi.setSystemTime(Date.now() + 86_400_000);
    monotonic = 3_661_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.recording.elapsed.value).toBe('1:01:01');
    monotonic = 90_061_000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.recording.elapsed.value).toBe('25:01:01');
    await f.recording.stop(); await nextTick();
    expect(vi.getTimerCount()).toBe(0);
  } finally { f.scope.stop(); }
});

it('慢磁盘读取未返回时不叠加查询，结束后停止轮询', async () => {
  const f = await fixture();
  try {
    vi.useFakeTimers();
    await f.recording.start(); await nextTick();
    let resolve!: () => void;
    const saved = f.recording.state.value;
    f.desktop.getRecordingStatus.mockImplementationOnce(() => new Promise(done => { resolve = () => done(saved); }));
    const before = f.desktop.getRecordingStatus.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.desktop.getRecordingStatus.mock.calls.length).toBe(before + 1);
    await f.recording.stop(); resolve(); await nextTick();
    expect(f.recording.state.value.phase).toBe('saved');
  } finally { f.scope.stop(); }
});

it('录像准备期间主动停止，迟到准备结果不能重新启动输出', async () => {
  const f = await fixture();
  try {
    let complete!: () => void;
    vi.mocked(setNativeScreenRecordingDemand).mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
    const starting = f.recording.start();
    await vi.waitFor(() => expect(complete).toBeDefined());
    await f.recording.stop();
    complete(); await starting;
    expect(f.desktop.startRecording).not.toHaveBeenCalled();
    expect(f.recording.active.value).toBe(false);
    expect(setNativeScreenRecordingDemand).toHaveBeenLastCalledWith(f.track.value, false);
  } finally { f.scope.stop(); }
});

it('录像启动确认迟于停止请求，收尾迟到的输出且不恢复旧状态', async () => {
  const f = await fixture();
  try {
    const initial = f.recording.state.value;
    let complete!: (value: DesktopRecordingStatus) => void;
    f.desktop.startRecording.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    f.desktop.stopRecording.mockResolvedValueOnce(initial);
    const starting = f.recording.start();
    await vi.waitFor(() => expect(complete).toBeDefined());
    await f.recording.stop();
    complete({ ...initial, recordingId: 'late', holdingResources: true, phase: 'recording' });
    await starting;
    expect(f.desktop.stopRecording).toHaveBeenCalledExactlyOnceWith('late');
    expect(f.recording.active.value).toBe(false);
  } finally { f.scope.stop(); }
});
