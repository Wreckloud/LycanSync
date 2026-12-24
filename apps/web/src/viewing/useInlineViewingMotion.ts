import { nextTick, onScopeDispose, watch } from 'vue';
import type { Ref } from 'vue';
import { animateFromBounds, motionDurationMs } from '../styles/motion';

type SurfaceBounds = Pick<DOMRectReadOnly, 'top' | 'height'>;

// 覆盖层与右栏共用实际展开高度，聊天尺寸和消息滚动位置保持稳定。
export function useInlineViewingMotion(target: Ref<HTMLElement | null>, expanded: () => boolean, resizing: () => boolean = () => false) {
  let animation: Animation | undefined;
  let generation = 0;
  let preference: MediaQueryList | undefined;
  let observer: ResizeObserver | undefined;
  let conversation: HTMLElement | null = null;
  let activeElement: HTMLElement | null = null;
  let finishLeave: ((preserveOffset?: boolean) => void) | undefined;
  let frame: number | undefined;
  let enterFrom: SurfaceBounds | null | undefined;
  let lastBounds: SurfaceBounds | null = null;
  let directoryOffset: number | undefined;

  function updateDirectory(measuredBounds?: DOMRectReadOnly) {
    if (!activeElement?.isConnected) return;
    const bounds = measuredBounds ?? activeElement.getBoundingClientRect();
    if (bounds.height > 0 || activeElement.childElementCount > 0) lastBounds = bounds;
    if (!conversation) return;
    // 滚动位置按设备像素取整，覆盖占位也按同一刻度变化，避免消息随小数余量上下跳。
    const scale = activeElement.ownerDocument.defaultView!.devicePixelRatio;
    const covered = Math.max(0, bounds.bottom - conversation.getBoundingClientRect().top);
    const offset = Math.round(covered * scale) / scale;
    if (offset === directoryOffset) return;
    conversation.style.setProperty('--voice-overlay-height', `${offset}px`);
    directoryOffset = offset;
  }
  function clearDirectory(preserveOffset = false) {
    observer?.disconnect();
    observer = undefined;
    if (!preserveOffset) {
      conversation?.style.removeProperty('--voice-overlay-height');
      conversation = null;
      directoryOffset = undefined;
    }
    activeElement = null;
    enterFrom = undefined;
    lastBounds = null;
  }
  function stopFrame() {
    if (frame !== undefined) activeElement?.ownerDocument.defaultView?.cancelAnimationFrame(frame);
    frame = undefined;
  }
  function cancel(preserveOffset = false) {
    stopFrame();
    animation?.cancel();
    animation = undefined;
    const finish = finishLeave;
    finishLeave = undefined;
    finish?.(preserveOffset);
  }
  function reduceMotion() {
    if (!preference?.matches) return;
    cancel();
    activeElement?.classList.remove('is-awaiting-layout');
    enterFrom = undefined;
    updateDirectory();
  }
  function measure(element: HTMLElement) {
    if (activeElement !== element) return;
    const bounds = element.getBoundingClientRect();
    const { height } = bounds;
    // Teleport 在空容器挂载后才填入成员；首次有效尺寸到达时再展开。
    if (enterFrom !== undefined && (height > 0 || element.childElementCount > 0)) {
      const from = enterFrom ?? { height: 0, top: bounds.top };
      enterFrom = undefined;
      element.classList.remove('is-awaiting-layout');
      if (from.height === 0 && height === 0) animateSurface(element, [{ opacity: 0 }, { opacity: 1 }]);
      else animateSurface(element, surfaceFrames(from.height, height, from.top - bounds.top));
      return;
    }
    updateDirectory(bounds);
  }
  function observe(element: HTMLElement, from?: SurfaceBounds | null) {
    const nextConversation = element.closest('.group-main')?.querySelector<HTMLElement>('.group-conversation') ?? null;
    // 重设观察时保留同一聊天区的占位，避免中途收缩滚动范围把贴底位置夹紧。
    clearDirectory(conversation === nextConversation);
    activeElement = element;
    enterFrom = from;
    const owner = element.ownerDocument.defaultView!;
    conversation = nextConversation;
    observer = new owner.ResizeObserver(() => {
      // 动画帧已跟随尺寸和位置，观察器负责静止时的布局变化。
      if (frame === undefined) measure(element);
    });
    observer.observe(element, { box: 'border-box' });
    if (!preference) {
      preference = owner.matchMedia('(prefers-reduced-motion: reduce)');
      preference.addEventListener('change', reduceMotion);
    }
  }
  function surfaceFrames(from: number, to: number, offset = 0): Keyframe[] {
    const clips = { clipPath: 'inset(0)' };
    const start: Keyframe = { height: `${from}px`, ...clips };
    const end: Keyframe = { height: `${to}px`, ...clips };
    // 切向较矮的预览时，先承接旧面板的高度，再恢复新面板自己的上限。
    if (from > to) start.maxHeight = end.maxHeight = `${from}px`;
    if (Math.abs(offset) >= 1) { start.top = `${offset}px`; end.top = '0px'; }
    if (from === 0) { start.opacity = 0; end.opacity = 1; }
    return [start, end];
  }
  function animateSurface(element: HTMLElement, keyframes: Keyframe[], finish?: (preserveOffset?: boolean) => void) {
    const owner = element.ownerDocument.defaultView!;
    const style = owner.getComputedStyle(element);
    const duration = motionDurationMs(style.getPropertyValue('--motion-layout-duration'));
    if (resizing() || preference?.matches || element.ownerDocument.documentElement?.classList.contains('is-restoring-layout')
      || typeof element.animate !== 'function'
      || !Number.isFinite(duration) || duration <= 0) {
      updateDirectory();
      finish?.();
      return;
    }
    const active = element.animate(keyframes, {
      duration, easing: style.getPropertyValue('--motion-ease').trim(),
    });
    animation = active;
    finishLeave = finish;
    updateDirectory();
    const followPosition = () => {
      if (animation !== active) return;
      updateDirectory();
      frame = owner.requestAnimationFrame(followPosition);
    };
    if (typeof owner.requestAnimationFrame === 'function') frame = owner.requestAnimationFrame(followPosition);
    // 取消是快速切换的正常收尾；旧动画不能清理新覆盖层。
    active.finished.then(() => {
      if (animation !== active) return;
      stopFrame();
      animation = undefined;
      finishLeave = undefined;
      if (finish) finish();
      else updateDirectory();
    }, () => {});
  }

  watch(resizing, active => {
    if (active && !finishLeave) { cancel(); updateDirectory(); }
  });
  watch([target, expanded], async ([element], [previous]) => {
    if (!element) { if (!finishLeave) clearDirectory(); return; }
    const bounds = element.getBoundingClientRect();
    const followingPointer = resizing();
    // Vue 重新挂载同一面板时，可能已移除退场节点。用最后一帧的边界接续。
    const from = finishLeave ? (activeElement?.isConnected ? activeElement.getBoundingClientRect() : lastBounds) : null;
    cancel(from !== null);
    const current = ++generation;
    await nextTick();
    if (current !== generation) return;
    if (element !== target.value || !element.isConnected) { clearDirectory(); return; }
    observe(element, element !== previous ? from : undefined);
    const next = element.getBoundingClientRect();
    // 内部观看和成员条各自改变实际高度；外层只衔接顶边，避免两套高度动画相互追赶。
    const offset = bounds.top - next.top;
    if (element === previous && !followingPointer && Math.abs(offset) >= 1) animateSurface(element, [{ top: `${offset}px` }, { top: '0px' }]);
    else measure(element);
  }, { flush: 'pre' });

  function beforeEnter(element: Element) {
    element.classList.add('is-awaiting-layout');
  }
  function leave(element: Element, done: () => void) {
    const surface = element as HTMLElement;
    // 退场前 Teleport 的成员可能已被清理，仍用上一份可见尺寸收起背景。
    const visible = surface.getBoundingClientRect();
    const from = visible.height > 0 ? visible : activeElement === surface ? lastBounds : null;
    generation++;
    cancel();
    surface.inert = true;
    observe(surface);
    if (!from || from.height <= 0) { clearDirectory(); done(); return; }
    const offset = from.top - surface.getBoundingClientRect().top;
    animateSurface(surface, surfaceFrames(from.height, 0, offset), preserveOffset => { clearDirectory(preserveOffset); done(); });
  }

  onScopeDispose(() => {
    generation++;
    cancel();
    clearDirectory();
    preference?.removeEventListener('change', reduceMotion);
  });
  return { beforeEnter, leave };
}

// 预览和通话卡片分属两个容器。按成员身份配对，只让屏内头像跨过裁切边界。
export function useVoiceAvatarMotion(surface: Ref<HTMLElement | null>, joined: () => boolean, group: () => string | null) {
  watch([joined, group], async ([inside, id], [, previousId], onCleanup) => {
    const panel = surface.value;
    if (!panel || id !== previousId || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const from = new Map<string, DOMRect>();
    const selector = inside ? '.voice-preview-member' : '.member-card';
    for (const member of panel.querySelectorAll<HTMLElement>(selector)) {
      const avatar = member.querySelector<HTMLElement>(inside ? 'img, i' : '.large-avatar');
      const bounds = avatar?.getBoundingClientRect();
      if (member.dataset.scrollKey && bounds?.width && bounds.right > 0 && bounds.left < innerWidth) {
        from.set(member.dataset.scrollKey, bounds);
      }
    }
    if (!from.size) return;
    const moves = new Set<Animation>();
    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
      for (const motion of moves) motion.cancel();
    });
    await nextTick();
    if (cancelled || !surface.value || surface.value === panel) return;
    const targets = surface.value.querySelectorAll<HTMLElement>(inside ? '.member-card' : '.voice-preview-member');
    for (const member of targets) {
      const start = member.dataset.scrollKey && from.get(member.dataset.scrollKey);
      const avatar = member.querySelector<HTMLElement>(inside ? '.large-avatar' : 'img, i');
      if (!start || !avatar) continue;
      const end = avatar.getBoundingClientRect();
      if (!end.width || end.right <= 0 || end.left >= innerWidth) continue;
      const copy = avatar.cloneNode(true) as HTMLElement;
      copy.className = 'voice-avatar-flight';
      copy.setAttribute('aria-hidden', 'true');
      Object.assign(copy.style, { left: end.left + 'px', top: end.top + 'px', width: end.width + 'px', height: end.height + 'px',
        font: getComputedStyle(avatar).font });
      document.body.append(copy);
      const motion = animateFromBounds(copy, start, '--motion-layout-duration');
      if (!motion) { copy.remove(); continue; }
      moves.add(motion);
      avatar.style.visibility = 'hidden';
      const clear = () => {
        moves.delete(motion);
        copy.remove();
        avatar.style.removeProperty('visibility');
      };
      void motion.finished.then(clear, clear);
    }
  });
}
