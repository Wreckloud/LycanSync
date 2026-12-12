import { watch, type Ref } from 'vue';

const PRELOAD_DISTANCE_PX = 300;

// 首批未填满、追加完成或窗口变高时，即使没有滚动事件也要检查一次。
export function useListEnd(viewport: Ref<HTMLElement | null | undefined>, canLoad: () => boolean, loadMore: () => void) {
  watch([viewport, canLoad], ([element, ready], _, onCleanup) => {
    if (!element || !ready) return;
    function check() {
      if (!element?.clientHeight || !canLoad()) return;
      if (element.scrollHeight - element.scrollTop - element.clientHeight < PRELOAD_DISTANCE_PX) loadMore();
    }
    const observer = new ResizeObserver(check);
    observer.observe(element);
    element.addEventListener('scroll', check, { passive: true });
    onCleanup(() => {
      observer.disconnect();
      element.removeEventListener('scroll', check);
    });
  }, { flush: 'post' });
}
