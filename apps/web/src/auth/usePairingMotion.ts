import { nextTick, onScopeDispose, watch, type Ref } from 'vue';
import { motionDurationMs } from '../styles/motion';

export function usePairingMotion(stage: Ref<HTMLElement | null>, step: () => string) {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let height: Animation | undefined;
  let fade: Animation | undefined;

  function stop() {
    height?.cancel();
    fade?.cancel();
  }

  watch(step, async (current) => {
    const element = stage.value;
    if (!element || reduced.matches || !element.animate) return;
    // 从当前可见高度衔接，旧表单和相机立即卸载，不为退场动画保留。
    const from = getComputedStyle(element).height;
    stop();
    await nextTick();
    if (element !== stage.value || current !== step() || reduced.matches) return;
    const style = getComputedStyle(element);
    const easing = style.getPropertyValue('--motion-ease').trim();
    if (from !== style.height) {
      height = element.animate([{ height: from }, { height: style.height }], {
        duration: motionDurationMs(style.getPropertyValue('--motion-layout-duration')), easing,
      });
    }
    fade = element.animate([{ opacity: .82 }, { opacity: 1 }], {
      duration: motionDurationMs(style.getPropertyValue('--motion-surface-duration')), easing,
    });
  });

  reduced.addEventListener('change', stop);
  onScopeDispose(() => {
    reduced.removeEventListener('change', stop);
    stop();
  });
}
