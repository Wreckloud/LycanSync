import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { computed, effectScope, nextTick, onScopeDispose, reactive, ref, watch } from 'vue';
import { Track, VideoQuality } from 'livekit-client';
import { screenAnnotationsKey } from '../rtc/screenAnnotations';
import { motionDurationMs } from '../styles/motion';
import { expect, it, vi } from 'vitest';

const script = parse(readFileSync(new URL('./CallViewingPanel.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const source = ts.createSourceFile('CallViewingPanel.ts', script, ts.ScriptTarget.Latest, true);
const callbacks = source.statements.filter(statement => !ts.isImportDeclaration(statement))
  .map(statement => statement.getText(source)).join('\n');
const compiled = ts.transpile(callbacks + '\nglobalThis.api = { panel, toggleExpanded, toggleMembers, escape, elapsed, now, select, qualityForShare, sizing, tileStyle };', { target: ts.ScriptTarget.ES2022 });

function fixture(width = 600, height = 300) {
  const page = { exitFullscreen: vi.fn(), documentElement: { requestFullscreen: vi.fn() },
    defaultView: { lycanViewerWindow: { toggleFullscreen: vi.fn() }, requestAnimationFrame: (callback: () => void) => callback() } };
  const element = { ownerDocument: page, isConnected: true };
  const emit = vi.fn();
  const view = reactive({ shares: [], displayed: [] as { key: number }[], mode: 'grid', focused: 1, expanded: false, membersVisible: true, height: 240, collapse: vi.fn(), grid: vi.fn(), select: vi.fn(() => true) });
  const context = { withDefaults: (props: object, defaults: object) => ({ ...defaults, ...props }), defineProps: () => ({ view }), defineEmits: () => emit, defineExpose: vi.fn(),
    useViewingSize: () => ({ width: ref(width), height: ref(height), maximumHeight: ref(420), resizing: ref(false) }),
    computed, ref, watch, nextTick, onScopeDispose, inject: () => undefined, screenAnnotationsKey,
    setInterval, clearInterval, setTimeout, clearTimeout, onMounted: () => {}, Track, VideoQuality, performance, motionDurationMs,
    api: null as unknown as { panel: { value: unknown }; toggleExpanded(): void; toggleMembers(): void;
      qualityForShare(share: { key: number; participant: { getTrackPublication(): unknown } }): VideoQuality;
      sizing: { value: { columns: number } };
      tileStyle(index: number): { width: string; height: string; gridColumnStart?: number };
      select(share: { participant: { identity: string } }): void; escape(event: KeyboardEvent): void; elapsed(share: { observedAt: number }): string; now: { value: number } } };
  const scope = effectScope();
  scope.run(() => runInNewContext(compiled, context));
  context.api.panel.value = element;
  return { ...context.api, scope, view, page, element, emit };
}

it('点击画面直接放大聚焦，重复点击保留布局', () => {
  const f = fixture();
  const share = { participant: { identity: 'A' } };
  f.select(share);
  expect(f.view.select).toHaveBeenCalledWith('A');
  f.view.mode = 'focus';
  f.select(share);
  expect(f.view.grid).not.toHaveBeenCalled();
  expect(f.view.membersVisible).toBe(false);
  expect(f.view.height).toBe('max');
  f.view.mode = 'grid';
  f.select(share);
  expect(f.view.select).toHaveBeenCalledTimes(2);
  f.scope.stop();
});

it.each([[800, 300, VideoQuality.LOW], [2000, 700, VideoQuality.MEDIUM]])(
  '网格按可展示尺寸订阅，聚焦后请求最高层（%i × %i）', (width, height, gridQuality) => {
    const f = fixture(width, height);
    try {
      f.view.displayed = [{ key: 1 }, { key: 2 }];
      const withMiddleLayer = { getTrackPublication: () => ({ trackInfo: { layers: [
        { quality: VideoQuality.LOW }, { quality: VideoQuality.MEDIUM }, { quality: VideoQuality.HIGH },
      ] } }) };
      const withTwoLayers = { getTrackPublication: () => ({ trackInfo: { layers: [
        { quality: VideoQuality.LOW }, { quality: VideoQuality.MEDIUM },
      ] } }) };
      expect(f.qualityForShare({ key: 1, participant: withMiddleLayer })).toBe(VideoQuality.MEDIUM);
      expect(f.qualityForShare({ key: 1, participant: withTwoLayers })).toBe(gridQuality);
      expect(f.qualityForShare({ key: 1, participant: { getTrackPublication: () => undefined } })).toBe(gridQuality);
      expect(f.qualityForShare({ key: 2, participant: withMiddleLayer })).toBe(VideoQuality.MEDIUM);
      f.view.mode = 'focus';
      expect(f.qualityForShare({ key: 1, participant: withMiddleLayer })).toBe(VideoQuality.HIGH);
      expect(f.qualityForShare({ key: 1, participant: withTwoLayers })).toBe(VideoQuality.HIGH);
    } finally { f.scope.stop(); }
  });

it('网格等宽等高且末行居中，单路占满后使用整个舞台', () => {
  const f = fixture(1200, 600);
  try {
    for (const count of [1, 3, 4, 5]) {
      f.view.displayed = Array.from({ length: count }, (_, key) => ({ key }));
      const { columns } = f.sizing.value;
      const rows = Math.ceil(count / columns);
      const sizes = f.view.displayed.map((_, index) => f.tileStyle(index));
      const contentWidth = Number.parseFloat(sizes[0]!.width) * columns + (columns - 1) * 8;
      expect(contentWidth).toBeLessThanOrEqual(1200.01);
      expect(Number.parseFloat(sizes[0]!.height) * rows + (rows - 1) * 8).toBeLessThanOrEqual(600.01);
      expect(sizes.every(size => size.width === sizes[0]!.width && size.height === sizes[0]!.height)).toBe(true);
      if (count === 3) expect(sizes[2]!.gridColumnStart).toBe(2);
    }
    f.view.displayed = [{ key: 0 }];
    f.view.expanded = true;
    expect(f.tileStyle(0)).toEqual({ width: '1200px', height: '600px' });
  } finally { f.scope.stop(); }
});

it('占满窗口只切换布局，不调用系统全屏，不改变聚焦、折叠记忆或原高度', () => {
  const f = fixture();
  f.toggleExpanded();
  expect(f.view.expanded).toBe(true);
  expect(f.view.mode).toBe('grid');
  expect(f.view.membersVisible).toBe(true);
  expect(f.view.height).toBe(240);
  f.toggleExpanded();
  expect(f.view.expanded).toBe(false);
  expect(f.page.documentElement.requestFullscreen).not.toHaveBeenCalled();
  expect(f.page.exitFullscreen).not.toHaveBeenCalled();
  expect(f.page.defaultView.lycanViewerWindow.toggleFullscreen).not.toHaveBeenCalled();
  expect(f.emit).not.toHaveBeenCalled();
  f.scope.stop();
});

it('Esc 先恢复布局，再退出观看；展开成员恢复普通布局并显示成员', () => {
  const f = fixture();
  const event = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
  f.toggleExpanded();
  f.escape(event);
  expect(f.view.expanded).toBe(false);
  expect(f.view.collapse).not.toHaveBeenCalled();
  f.escape(event);
  expect(f.view.collapse).toHaveBeenCalledOnce();
  f.view.membersVisible = false;
  f.toggleExpanded();
  f.toggleMembers();
  expect(f.view.expanded).toBe(false);
  expect(f.view.membersVisible).toBe(true);
  f.toggleMembers();
  expect(f.view.membersVisible).toBe(false);
  f.scope.stop();
});

it('共享观察时长不足小时不显示小时，按实际间隔更新并防止负数', () => {
  const f = fixture();
  f.now.value = 59000;
  expect(f.elapsed({ observedAt: 0 })).toBe('00:59');
  f.now.value = 3661000;
  expect(f.elapsed({ observedAt: 0 })).toBe('1:01:01');
  expect(f.elapsed({ observedAt: 4000000 })).toBe('00:00');
  f.scope.stop();
});
