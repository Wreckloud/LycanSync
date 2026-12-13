import { onMounted, ref, watch, type Ref } from 'vue';
import { motionDurationMs } from '../styles/motion';

const storageKey = 'lycansync.watching-opacity.v1';

export function useWatchingWindowOpacity(view: Window, notice: Ref<string>) {
  const opacity = ref(100);
  const hovered = ref(false);
  const preview = ref(false);

  function saveOpacity() {
    preview.value = false;
    try {
      localStorage.setItem(storageKey, String(opacity.value));
    } catch {
      notice.value = '不透明度仅对本次观看生效。';
    }
  }

  onMounted(() => {
    const bridge = view.lycanViewerWindow;
    if (!bridge) return;
    try {
      const saved = Number(localStorage.getItem(storageKey));
      if (Number.isInteger(saved) && saved >= 40 && saved <= 100) opacity.value = saved;
    } catch {
      notice.value = '无法读取上次设置的不透明度。';
    }
    const root = view.document.documentElement;
    hovered.value = root.matches(':hover');
    const reducedMotion = view.matchMedia('(prefers-reduced-motion: reduce)');
    let current = 100;
    // 拖动滑条时直接预览，进出窗口时从上一次实际发送的值继续渐变。
    watch(() => hovered.value && !preview.value ? 100 : opacity.value, (target, previous, cleanup) => {
      if (current === target) return;
      const duration = previous === undefined || preview.value || reducedMotion.matches ? 0
        : motionDurationMs(view.getComputedStyle(root).getPropertyValue('--motion-surface-duration'));
      const start = view.performance.now();
      const from = current;
      let frame = 0;
      let cancelled = false;
      cleanup(() => {
        cancelled = true;
        view.cancelAnimationFrame(frame);
      });
      async function update() {
        const progress = duration ? Math.min(1, (view.performance.now() - start) / duration) : 1;
        const next = Math.round(from + (target - from) * progress * (2 - progress));
        if (next !== current) {
          current = next;
          try {
            await bridge!.setOpacity(next);
          } catch {
            if (!cancelled && !view.closed) notice.value = '未能调整窗口不透明度。';
            return;
          }
        }
        if (!cancelled && current !== target) frame = view.requestAnimationFrame(update);
      }
      void update();
    }, { immediate: true });
  });
  return { opacity, hovered, preview, saveOpacity };
}
