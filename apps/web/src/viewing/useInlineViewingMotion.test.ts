import { effectScope, nextTick, ref, shallowRef } from 'vue';
import { expect, it, vi } from 'vitest';
import { useInlineViewingMotion } from './useInlineViewingMotion';

function fixture(duration = '210ms', trackFrames = false) {
  let height = 132;
  let top = 80;
  const animations: { cancel: ReturnType<typeof vi.fn>; finish(): void }[] = [];
  const preference = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const conversation = { style: { setProperty: vi.fn(), removeProperty: vi.fn() }, getBoundingClientRect: () => ({ top: 80 }) };
  const observers: { update(): void; disconnect: ReturnType<typeof vi.fn> }[] = [];
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  const animate = vi.fn(() => {
    let finish!: () => void;
    let reject!: (reason: Error) => void;
    const finished = new Promise<void>((resolve, fail) => { finish = resolve; reject = fail; });
    const animation = { cancel: vi.fn(() => reject(new Error('cancelled'))), finished, finish };
    animations.push(animation);
    return animation;
  });
  const element = {
    isConnected: true, getClientRects: () => [{}], getBoundingClientRect: vi.fn(() => ({ height, top, bottom: top + height })), animate,
    childElementCount: 0, classList: { add: vi.fn(), remove: vi.fn() },
    closest: () => ({ querySelector: () => conversation }),
    ownerDocument: { defaultView: {
      devicePixelRatio: 1,
      ResizeObserver: class {
        disconnect = vi.fn();
        constructor(update: () => void) { observers.push({ update, disconnect: this.disconnect }); }
        observe() {}
      },
      matchMedia: () => preference,
      ...(trackFrames ? {
        requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; },
        cancelAnimationFrame: (id: number) => { frames.delete(id); },
      } : {}),
      getComputedStyle: () => ({ getPropertyValue: (name: string) =>
        name === '--motion-layout-duration' ? duration : 'cubic-bezier(.2, 0, 0, 1)' }),
    } },
  };
  const target = shallowRef<HTMLElement | null>(element as unknown as HTMLElement);
  const expanded = ref(false);
  const scope = effectScope();
  const motion = scope.run(() => useInlineViewingMotion(target, () => expanded.value))!;

  async function change(open: boolean, from: number, to: number) {
    height = from;
    top = open ? 80 : 0;
    expanded.value = open;
    await nextTick();
    height = to;
    top = open ? 0 : 80;
    await nextTick();
  }
  return { scope, target, expanded, element, animate, animations, preference, change, conversation, observers, motion,
    setHeight(value: number) { height = value; }, setTop(value: number) { top = value; },
    nextFrame() {
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(0);
    },
  };
}

it('退场时同帧只读写一次占位，相同高度不重写，只改变位置仍更新', () => {
  const f = fixture('210ms', true);
  try {
    f.motion.leave(f.element as unknown as Element, vi.fn());
    f.setHeight(100);
    f.conversation.style.setProperty.mockClear();
    f.element.getBoundingClientRect.mockClear();

    f.nextFrame();
    f.observers.at(-1)!.update();

    expect(f.conversation.style.setProperty).toHaveBeenCalledExactlyOnceWith('--voice-overlay-height', '100px');
    expect(f.element.getBoundingClientRect).toHaveBeenCalledOnce();
    f.nextFrame();
    expect(f.conversation.style.setProperty).toHaveBeenCalledTimes(1);

    f.setTop(58);
    f.nextFrame();
    expect(f.conversation.style.setProperty).toHaveBeenCalledTimes(2);
    expect(f.conversation.style.setProperty).toHaveBeenLastCalledWith('--voice-overlay-height', '78px');
  } finally { f.scope.stop(); }
});

it('缩放 125% 时占位以设备像素为单位，同一像素内不反复调整聊天', () => {
  const f = fixture('210ms', true);
  try {
    f.element.ownerDocument.defaultView.devicePixelRatio = 1.25;
    f.motion.leave(f.element as unknown as Element, vi.fn());
    f.conversation.style.setProperty.mockClear();
    for (const height of [100.32, 100.15, 100.04, 99.61, 99.52]) {
      f.setHeight(height);
      f.nextFrame();
    }
    expect(f.conversation.style.setProperty.mock.calls).toEqual([
      ['--voice-overlay-height', '100px'], ['--voice-overlay-height', '99.2px'],
    ]);
  } finally { f.scope.stop(); }
});

it('观看切换只衔接覆盖层顶边，内部高度独立变化，不缩放视频元素', async () => {
  const f = fixture();
  await f.change(true, 132, 430);
  expect(f.animate).toHaveBeenCalledExactlyOnceWith([{ top: '80px' }, { top: '0px' }], {
    duration: 210, easing: 'cubic-bezier(.2, 0, 0, 1)',
  });
  f.animations[0]!.finish();
  await nextTick();
  f.scope.stop();
  expect(f.animations[0]!.cancel).not.toHaveBeenCalled();
});

it('快速反向操作取消旧过渡，从当前可见高度衔接，不排队等待', async () => {
  const f = fixture();
  await f.change(true, 132, 430);
  await f.change(false, 260, 132);
  expect(f.conversation.style.removeProperty).not.toHaveBeenCalled();
  expect(f.animations[0]!.cancel).toHaveBeenCalledOnce();
  expect(f.animate.mock.calls).toHaveLength(2);
  expect(f.animate.mock.calls.at(-1)).toEqual([[{ top: '-80px' }, { top: '0px' }], {
    duration: 210, easing: 'cubic-bezier(.2, 0, 0, 1)',
  }]);
  f.scope.stop();
  expect(f.animations[1]!.cancel).toHaveBeenCalledOnce();
});

it('减少动态效果跳过过渡，运行中开启立即取消，并清理偏好监听', async () => {
  const f = fixture();
  f.preference.matches = true;
  await f.change(true, 132, 430);
  expect(f.animate).not.toHaveBeenCalled();
  f.preference.matches = false;
  await f.change(false, 430, 132);
  f.preference.matches = true;
  const listener = f.preference.addEventListener.mock.calls[0]![1] as () => void;
  listener();
  expect(f.animations[0]!.cancel).toHaveBeenCalledOnce();
  f.scope.stop();
  expect(f.preference.removeEventListener).toHaveBeenCalledWith('change', listener);
});

it('等待布局期间销毁或切换目标，迟到任务不能启动动画', async () => {
  const f = fixture();
  f.expanded.value = true;
  await nextTick();
  f.scope.stop();
  await nextTick();
  expect(f.animate).not.toHaveBeenCalled();
});

it('只给右栏让出覆盖高度，移除覆盖层后清除占位，迟到观察不恢复旧尺寸', async () => {
  const f = fixture();
  await f.change(true, 132, 430);
  expect(f.conversation.style.setProperty).toHaveBeenLastCalledWith('--voice-overlay-height', '350px');
  f.target.value = null;
  await nextTick();
  expect(f.observers[0]!.disconnect).toHaveBeenCalledOnce();
  expect(f.conversation.style.removeProperty).toHaveBeenLastCalledWith('--voice-overlay-height');
  f.conversation.style.setProperty.mockClear();
  f.observers[0]!.update();
  expect(f.conversation.style.setProperty).not.toHaveBeenCalled();
  f.scope.stop();
});

it('等待 Teleport 填入成员后从零展开，内容先清理仍能按可见高度收起', async () => {
  const f = fixture();
  f.target.value = null;
  await nextTick();
  f.setHeight(0);
  f.target.value = f.element as unknown as HTMLElement;
  await nextTick();
  await nextTick();
  expect(f.animate).not.toHaveBeenCalled();
  f.setHeight(132);
  f.observers.at(-1)!.update();
  expect(f.animate.mock.calls.at(-1)).toEqual([[{ height: '0px', clipPath: 'inset(0)', opacity: 0 }, { height: '132px', clipPath: 'inset(0)', opacity: 1 }], {
    duration: 210, easing: 'cubic-bezier(.2, 0, 0, 1)',
  }]);
  f.animations[0]!.finish();
  await nextTick();
  f.setHeight(0);
  const removed = vi.fn();
  f.motion.leave(f.element as unknown as Element, removed);
  expect(f.animate).toHaveBeenLastCalledWith([
    { height: '132px', clipPath: 'inset(0)', maxHeight: '132px' }, { height: '0px', clipPath: 'inset(0)', maxHeight: '132px' },
  ], {
    duration: 210, easing: 'cubic-bezier(.2, 0, 0, 1)',
  });
  f.target.value = null;
  await nextTick();
  expect(removed).not.toHaveBeenCalled();
  f.setHeight(66);
  f.observers.at(-1)!.update();
  expect(f.conversation.style.setProperty).toHaveBeenLastCalledWith('--voice-overlay-height', '66px');
  f.animations.at(-1)!.finish();
  await nextTick();
  expect(removed).toHaveBeenCalledOnce();
  expect(f.conversation.style.removeProperty).toHaveBeenLastCalledWith('--voice-overlay-height');
  f.scope.stop();
});

it('展开中途离开从当前可见高度收起，不跳回上一份较大的尺寸', async () => {
  const f = fixture();
  await f.change(true, 132, 430);
  f.setHeight(70);
  f.motion.leave(f.element as unknown as Element, vi.fn());
  expect(f.animate).toHaveBeenLastCalledWith([
    { height: '70px', clipPath: 'inset(0)', maxHeight: '70px' }, { height: '0px', clipPath: 'inset(0)', maxHeight: '70px' },
  ], {
    duration: 210, easing: 'cubic-bezier(.2, 0, 0, 1)',
  });
  f.scope.stop();
});

it('快速切回时复用退场中的高度并保留聊天区占位', async () => {
  const f = fixture();
  const outgoing = f.element as unknown as HTMLElement;
  const incoming = { ...f.element, getBoundingClientRect: () => ({ height: 132, top: 100, bottom: 232 }) } as unknown as HTMLElement;
  f.setHeight(60);
  const removed = vi.fn();
  f.motion.leave(outgoing, removed);
  f.target.value = null;
  await nextTick();
  f.setHeight(40);
  f.target.value = incoming;
  await nextTick();
  await nextTick();
  expect(f.animate).toHaveBeenLastCalledWith([
    { height: '40px', clipPath: 'inset(0)', top: '-20px' }, { height: '132px', clipPath: 'inset(0)', top: '0px' },
  ], { duration: 210, easing: 'cubic-bezier(.2, 0, 0, 1)' });
  expect(removed).toHaveBeenCalledOnce();
  expect(f.conversation.style.removeProperty).not.toHaveBeenCalled();
  f.scope.stop();
});

it('生产样式使用秒作为单位时，观看空间仍按 210ms 衔接', async () => {
  const f = fixture('.21s');
  try {
    await f.change(true, 132, 430);
    expect(f.animate).toHaveBeenLastCalledWith([{ top: '80px' }, { top: '0px' }], {
      duration: 210, easing: 'cubic-bezier(.2, 0, 0, 1)',
    });
  } finally { f.scope.stop(); }
});
