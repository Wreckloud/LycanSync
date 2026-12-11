import { effectScope } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { useRecordingClipExport } from './useRecordingClipExport';

afterEach(() => { vi.unstubAllGlobals(); });

it('只在收到当前任务的登记通知后停止取消，保留最终保存结果', async () => {
  type ProgressCallback = Parameters<NonNullable<Window['lycanDesktop']>['onRecordingClipProgress']>[0];
  let progress!: ProgressCallback;
  let finish!: (entry: { id: string }) => void;
  const saved = new Promise<{ id: string }>(resolve => { finish = resolve; });
  const desktop = {
    onRecordingClipProgress: (callback: ProgressCallback) => { progress = callback; return () => {}; },
    exportRecordingClip: vi.fn((_requestId: string) => saved),
    cancelRecordingClip: vi.fn(async () => {}),
  };
  vi.stubGlobal('window', { lycanDesktop: desktop });
  const scope = effectScope();
  const notify = vi.fn();
  const clip = scope.run(() => useRecordingClipExport(notify))!;
  try {
    expect(clip.start('source', 100, 600, { kind: 'all', loadedCount: 1, scrollTop: 0 })).toBe(true);
    const requestId = desktop.exportRecordingClip.mock.calls[0][0];
    progress({ requestId, percent: 100 });
    progress({ requestId: 'old', percent: 100, registering: true });
    expect(clip.task.value).toMatchObject({ percent: 100, registering: false });

    progress({ requestId, percent: 100, registering: true });
    progress({ requestId, percent: 90 });
    await clip.cancel();
    expect(clip.task.value).toMatchObject({ percent: 100, registering: true });
    expect(desktop.cancelRecordingClip).not.toHaveBeenCalled();

    finish({ id: 'saved-clip' });
    await vi.waitFor(() => expect(clip.task.value).toBeNull());
    expect(clip.lastSavedId.value).toBe('saved-clip');
    expect(notify).toHaveBeenCalledExactlyOnceWith('剪辑片段已保存', 'success');
  } finally { scope.stop(); }
});
