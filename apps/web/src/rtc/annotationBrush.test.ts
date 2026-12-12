import { effectScope, nextTick } from 'vue';
import { expect, it, vi } from 'vitest';
import { useAnnotationBrush } from './annotationBrush';

it('重开时只恢复颜色和有效粗细，工具和模式回到画笔和淡出', async () => {
  const settings = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: settings.get.bind(settings), setItem: settings.set.bind(settings) });
  const scope = effectScope();
  try {
    const brush = scope.run(useAnnotationBrush)!;
    brush.select('#77bcff');
    brush.width.value = 12;
    brush.tool.value = 'eraser';
    brush.mode.value = 'keep';
    await nextTick();
    const reopened = scope.run(useAnnotationBrush)!;
    expect(reopened.current.value).toBe('#77bcff');
    expect(reopened.width.value).toBe(12);
    expect(reopened.tool.value).toBe('brush');
    expect(reopened.mode.value).toBe('fade');
    settings.set('lycansync.annotation-width', '99');
    expect(scope.run(useAnnotationBrush)!.width.value).toBe(5);
  } finally {
    scope.stop();
    vi.unstubAllGlobals();
  }
});
