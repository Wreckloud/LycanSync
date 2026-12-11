import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { effectScope, nextTick, onScopeDispose, reactive, ref, watch } from 'vue';
import { expect, it, vi } from 'vitest';

const script = parse(readFileSync(new URL('./HorizontalScroll.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const parsed = ts.createSourceFile('HorizontalScroll.ts', script, ts.ScriptTarget.Latest, true);
const compiled = ts.transpile(parsed.statements.filter(statement => !ts.isImportDeclaration(statement))
  .map(statement => statement.getText(parsed)).join('\n'), { target: ts.ScriptTarget.ES2022 });

function fixture() {
  const scope = effectScope();
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  let mount!: () => void;
  let resize!: () => void;
  const props = reactive({ centerKey: 'first' as string | undefined });
  const element = { clientWidth: 0, clientLeft: 0, scrollLeft: 0, scrollWidth: 1200, firstElementChild: null,
    getBoundingClientRect: () => ({ left: 0 }), querySelectorAll: vi.fn(() => [
      { dataset: { scrollKey: 'first' }, getBoundingClientRect: () => ({ left: 500 - element.scrollLeft, width: 200 }) },
      { dataset: { scrollKey: 'latest' }, getBoundingClientRect: () => ({ left: 700 - element.scrollLeft, width: 200 }) },
    ]), ownerDocument: { defaultView: {
      matchMedia: () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
      ResizeObserver: class {
        constructor(callback: () => void) { resize = callback; }
        observe() {}
        disconnect() {}
      },
      requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; },
      cancelAnimationFrame: (id: number) => { frames.delete(id); },
    } },
  };
  const { viewport, scroll } = scope.run(() => runInNewContext(compiled + '\n({ viewport, scroll })', {
    ref, watch, nextTick, onScopeDispose, defineProps: () => props, onUpdated: vi.fn(),
    onMounted: (callback: () => void) => { mount = callback; },
  })) as { viewport: { value: typeof element }; scroll: (direction: number) => void };
  viewport.value = element;
  mount();
  return { element, props, scope, scroll, resize(width: number) {
    element.clientWidth = width;
    resize();
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback(0);
  } };
}

it('不可测量时保留最新聚焦，恢复宽度只居中一次', async () => {
  const f = fixture();
  try {
    f.props.centerKey = 'latest';
    await nextTick();
    expect(f.element.querySelectorAll).not.toHaveBeenCalled();
    f.resize(400);
    expect(f.element.scrollLeft).toBe(600);
    expect(f.element.querySelectorAll).toHaveBeenCalledOnce();

    f.element.scrollLeft = 125;
    f.resize(440);
    expect(f.element.scrollLeft).toBe(125);
    expect(f.element.querySelectorAll).toHaveBeenCalledOnce();
  } finally { f.scope.stop(); }
});

it('在首次测量前取消聚焦或用键盘滚动，会放弃待处理的居中', async () => {
  for (const action of ['dismiss', 'scroll']) {
    const f = fixture();
    try {
      await nextTick();
      if (action === 'dismiss') {
        f.props.centerKey = undefined;
        await nextTick();
      } else {
        f.element.clientWidth = 400;
        f.scroll(1);
      }
      f.resize(400);
      expect(f.element.scrollLeft).toBe(action === 'dismiss' ? 0 : 300);
      expect(f.element.querySelectorAll).not.toHaveBeenCalled();
    } finally { f.scope.stop(); }
  }
});
