import { effectScope } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { useChatScroll } from './useChatScroll';

const scopes: ReturnType<typeof effectScope>[] = [];
afterEach(() => { scopes.splice(0).forEach(scope => scope.stop()); vi.unstubAllGlobals(); });

function setup() {
  const scope = effectScope(); scopes.push(scope);
  const preference = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  let resize!: () => void;
  const disconnect = vi.fn();
  const metrics = { height: 600, width: 700, padding: 0, overlayBottom: 100, roundingError: 0 };
  const owner = { matchMedia: () => preference, getComputedStyle: () => ({ paddingTop: String(metrics.padding) }),
    ResizeObserver: class { constructor(callback: () => void) { resize = callback; } observe() {} disconnect = disconnect; } };
  vi.stubGlobal('window', owner); vi.stubGlobal('document', { visibilityState: 'visible' });
  let scrollTop = 100;
  const list = { get scrollTop() { return scrollTop; },
    set scrollTop(value: number) { scrollTop = Math.min(value, this.scrollHeight - metrics.height - metrics.roundingError); },
    scrollHeight: 3000, get clientHeight() { return metrics.height; }, get clientWidth() { return metrics.width; },
    getBoundingClientRect: () => ({ top: 100, bottom: 100 + metrics.height, width: metrics.width }),
    closest: () => ({ getBoundingClientRect: () => ({ top: 100 }) }),
    parentElement: { getBoundingClientRect: () => ({ top: 100, width: metrics.width }),
      closest: () => ({ querySelector: () => ({ getBoundingClientRect: () => ({ bottom: metrics.overlayBottom }) }) }) },
    ownerDocument: { defaultView: owner }, style: { setProperty: vi.fn() }, querySelectorAll: () => [] as unknown[],
    scrollTo: vi.fn() };
  const loadOlder = vi.fn();
  const scroll = scope.run(() => useChatScroll(loadOlder))!;
  scroll.list.value = list as unknown as HTMLElement;
  scroll.atBottom.value = false;
  return { scope, scroll, list, metrics, preference, disconnect, loadOlder, resize: () => resize() };
}

it('切群位移不改变语音覆盖区的布局补偿', () => {
  const f = setup();
  f.scroll.start();
  f.list.getBoundingClientRect = () => ({ top: 108, bottom: 708, width: 700 });
  f.resize();
  expect(f.list.style.setProperty).toHaveBeenCalledExactlyOnceWith('--chat-list-offset', '0px');
});

it('语音栏和输入框改变可用高度时，正在阅读的消息随输入框一起移动', () => {
  const f = setup();
  f.scroll.start();
  f.metrics.height = 520; f.resize();
  expect(f.list.scrollTop).toBe(180);
  f.metrics.padding = 200; f.list.scrollHeight += 200; f.resize();
  expect(f.list.scrollTop).toBe(380);
  f.metrics.height = 600; f.resize();
  expect(f.list.scrollTop).toBe(300);
  expect(f.loadOlder).not.toHaveBeenCalled();
});

it('右侧栏收放导致消息换行时，贴底的列表仍显示最新消息', () => {
  const f = setup();
  f.list.scrollTop = 2400;
  f.scroll.atBottom.value = true;
  f.scroll.start();
  f.metrics.width += 240;
  f.list.scrollHeight = 2600;
  f.resize();
  expect(f.list.scrollTop).toBe(2000);
  f.metrics.width -= 240;
  f.list.scrollHeight = 3000;
  f.resize();
  expect(f.list.scrollTop).toBe(2400);
  expect(f.scroll.atBottom.value).toBe(true);
  expect(f.loadOlder).not.toHaveBeenCalled();
});

it('观看区缩小时触顶，拖回原高度恢复阅读位置', () => {
  const f = setup();
  f.metrics.padding = 110;
  f.list.scrollTop = 25;
  f.scroll.start();
  f.metrics.padding = 0;
  f.resize();
  expect(f.list.scrollTop).toBe(0);
  f.scroll.onScrollEnd();
  f.metrics.padding = 110;
  f.resize();
  expect(f.list.scrollTop).toBe(25);
  expect(f.loadOlder).not.toHaveBeenCalled();
});

it('翻历史停下后窗口变宽，前面消息换行仍保留同一条消息到输入框的距离', () => {
  const f = setup();
  let contentTop = 160;
  const message = { getBoundingClientRect() {
    const top = 100 + contentTop - f.list.scrollTop;
    return { top, bottom: top + 40, height: 40 };
  } };
  f.list.querySelectorAll = vi.fn(() => [message]);
  Object.assign(f.list, { contains: (node: unknown) => node === message });
  f.scroll.start();
  f.scroll.onScrollEnd();
  f.metrics.width += 240;
  f.metrics.height += 20;
  contentTop -= 40;
  f.resize();
  expect(f.list.scrollTop).toBe(40);
  f.scroll.onScrollEnd();
  f.metrics.width -= 240;
  f.metrics.height -= 20;
  contentTop += 40;
  f.resize();
  expect(f.list.scrollTop).toBe(100);
  expect(f.list.querySelectorAll).toHaveBeenCalledOnce();
  expect(f.list.style.setProperty).toHaveBeenCalledOnce();
});

it('实际滚动上限比取整差值少一像素时，继续贴底跟随下一次换行', () => {
  const f = setup();
  f.metrics.roundingError = 1;
  f.list.scrollTop = 2399;
  f.scroll.atBottom.value = true;
  f.scroll.start();
  f.metrics.width += 240;
  f.resize();
  expect(f.scroll.atBottom.value).toBe(true);
  f.metrics.width -= 240;
  f.list.scrollHeight += 600;
  f.resize();
  expect(f.list.scrollTop).toBe(2999);
});

it('触顶后主动滚动，后续观看区调整以新位置为准', () => {
  const f = setup();
  f.metrics.padding = 110;
  f.list.scrollTop = 25;
  f.scroll.start();
  f.metrics.padding = 0;
  f.resize();
  f.scroll.onWheel({ deltaY: 25 } as WheelEvent);
  f.metrics.padding = 110;
  f.resize();
  expect(f.list.scrollTop).toBe(110);
});

it('历史插入以语音覆盖下方真正可见的消息为锚点', () => {
  const f = setup();
  f.metrics.overlayBottom = 400;
  let coveredTop = 150, visibleTop = 450;
  f.list.querySelectorAll = () => [
    { getBoundingClientRect: () => ({ top: coveredTop, bottom: coveredTop + 80 }) },
    { getBoundingClientRect: () => ({ top: visibleTop, bottom: visibleTop + 80 }) },
  ];
  const restore = f.scroll.preserveHistoryPosition();
  coveredTop += 140; visibleTop += 80;
  restore();
  expect(f.list.scrollTop).toBe(180);
});

it('销毁释放尺寸观察和动态偏好监听，排队中的滚动不能再操作旧列表', async () => {
  const f = setup();
  f.scroll.start();
  const scrolling = f.scroll.scrollToBottom('smooth', true);
  const restore = f.scroll.preserveHistoryPosition();
  f.scope.stop();
  await scrolling;
  f.metrics.height = 300; f.resize(); restore();
  expect(f.list.scrollTop).toBe(100);
  expect(f.list.scrollTo).not.toHaveBeenCalled();
  expect(f.disconnect).toHaveBeenCalledOnce();
  expect(f.preference.removeEventListener).toHaveBeenCalledWith('change', f.scroll.stopAnimatedScroll);
});

it('只按未读 ID 定位消息，不遍历历史节点或误读其他列表', () => {
  const { list, scroll } = setup();
  const lookup = vi.fn(() => ({ getBoundingClientRect: () => ({ top: 1300, bottom: 1360 }) }));
  const scan = vi.fn(() => Array.from({ length: 1000 }, (_, i) => ({ dataset: { messageId: String(i) } })));
  Object.assign(list.ownerDocument, { getElementById: lookup });
  Object.assign(list, { contains: () => true, querySelectorAll: scan });
  scroll.unreadMessageIds.value = ['offscreen'];
  for (let i = 0; i < 10; i++) scroll.updateReadMessages();
  expect(scroll.unreadMessageIds.value).toEqual(['offscreen']);
  expect(scan).not.toHaveBeenCalled();
  expect(lookup).toHaveBeenCalledTimes(10);
  expect(lookup).toHaveBeenCalledWith('chat-message-offscreen');
  Object.assign(list, { contains: () => false });
  lookup.mockReturnValue({ getBoundingClientRect: () => ({ top: 120, bottom: 180 }) });
  scroll.updateReadMessages();
  expect(scroll.unreadMessageIds.value).toEqual(['offscreen']);
});
