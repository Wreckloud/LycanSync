export function motionDurationMs(value: string): number {
  const time = value.trim();
  const duration = time.endsWith('ms') ? Number.parseFloat(time)
    : time.endsWith('s') ? Number.parseFloat(time) * 1000 : 0;
  return Number.isFinite(duration) && duration > 0 ? duration : 0;
}

// 只移动显示内容，点击区域、焦点和媒体生命周期始终由原组件管理。
export function animateFromBounds(element: HTMLElement, from: DOMRect, durationName: '--motion-surface-duration' | '--motion-expand-duration' | '--motion-layout-duration', content?: DOMRect) {
  const owner = element.ownerDocument.defaultView!;
  const preference = owner.matchMedia('(prefers-reduced-motion: reduce)');
  if (preference.matches || !element.animate || !from.width || !from.height
      || element.ownerDocument.documentElement.classList.contains('is-restoring-layout')) return;
  const box = element.getBoundingClientRect();
  const to = content ?? box;
  if (!to.width || !to.height) return;
  const style = owner.getComputedStyle(element);
  const duration = motionDurationMs(style.getPropertyValue(durationName));
  if (!duration) return;
  const x = from.left - to.left + (from.width - to.width) / 2;
  const y = from.top - to.top + (from.height - to.height) / 2;
  const scale = Math.min(from.width / to.width, from.height / to.height);
  const transformOrigin = `${to.left - box.left + to.width / 2}px ${to.top - box.top + to.height / 2}px`;
  const animation = element.animate([
    { translate: `${x}px ${y}px`, scale: String(scale), transformOrigin },
    { translate: '0px 0px', scale: '1', transformOrigin },
  ], { duration, easing: style.getPropertyValue('--motion-continuity-ease').trim() });
  const cancel = () => animation.cancel();
  const clear = () => preference.removeEventListener('change', cancel);
  preference.addEventListener('change', cancel);
  void animation.finished.then(clear, clear);
  return animation;
}
