import { motionDurationMs } from './motion';

const HIDE_DELAY_MS = 3000;
const fades = new WeakMap<HTMLElement, Animation>();
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function fadeScrollbar(element: HTMLElement, visible: boolean) {
  const style = getComputedStyle(element);
  const duration = reducedMotion.matches ? 0 : motionDurationMs(style.getPropertyValue('--motion-surface-duration'));
  const easing = style.getPropertyValue('--motion-ease').trim();
  const from = visible ? style.getPropertyValue('--scrollbar-opacity') : 1;
  fades.get(element)?.cancel();
  const fade = element.animate([{ '--scrollbar-opacity': from }, { '--scrollbar-opacity': visible ? 1 : 0 }], {
    duration, easing, delay: visible ? 0 : HIDE_DELAY_MS, fill: visible ? 'forwards' : 'backwards',
  });
  fades.set(element, fade);
  if (visible) fade.onfinish = () => {
    if (fades.get(element) !== fade) return;
    // 切换页面时节点可能先于淡入结束被移除，此时已无法读取动画样式。
    if (!element.isConnected) {
      fade.cancel();
      fades.delete(element);
      return;
    }
    // 首次溢出或键盘聚焦时鼠标可能一直在外面，不会产生离开事件。
    if (!element.matches(':hover')) fadeScrollbar(element, false);
  };
}

function enter(this: HTMLElement) { fadeScrollbar(this, true); }
function leave(this: HTMLElement) { fadeScrollbar(this, false); }

// 弹出观看窗会接收主窗口创建的节点，不能用当前窗口的 HTMLElement 判断它们。
document.addEventListener('animationstart', event => {
  if (event.animationName !== 'scrollbar-needed') return;
  const element = event.target as HTMLElement;
  element.addEventListener('mouseenter', enter);
  element.addEventListener('mouseleave', leave);
  element.addEventListener('focusin', enter);
  fadeScrollbar(element, true);
});

document.addEventListener('animationcancel', event => {
  if (event.animationName !== 'scrollbar-needed') return;
  const element = event.target as HTMLElement;
  element.removeEventListener('mouseenter', enter);
  element.removeEventListener('mouseleave', leave);
  element.removeEventListener('focusin', enter);
  fades.get(element)?.cancel();
  fades.delete(element);
});
