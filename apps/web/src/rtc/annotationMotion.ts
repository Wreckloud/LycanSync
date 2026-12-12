import type { ObjectDirective } from 'vue';
import { ANNOTATION_FADE_MS, annotationPath, type StrokePoint, type StrokeStyle } from './annotationGeometry';

export const ANNOTATION_PREVIEW_MS = 1000 / 30;

// 保留一次采样内的时差，避免 60 Hz 下轻微抖动使每两帧一次变成每三帧一次。
export function nextAnnotationPreview(now: number, previous = now) {
  return Math.max(previous + ANNOTATION_PREVIEW_MS, now + ANNOTATION_PREVIEW_MS / 2);
}

const fades = new WeakMap<SVGElement, Animation>();

export function setAnnotationFade(element: SVGElement, fadeAt?: number) {
  fades.get(element)?.cancel();
  if (fadeAt === undefined) {
    fades.delete(element);
    return;
  }
  // 透明度表示笔迹剩余寿命，独立于界面动效偏好和绘制者标签的退场。
  fades.set(element, element.animate({ opacity: [1, 0] }, {
    duration: ANNOTATION_FADE_MS, delay: fadeAt - Date.now(), easing: 'linear', fill: 'both',
  }));
}

export const vAnnotationFade: ObjectDirective<SVGElement, number | undefined> = {
  mounted(element, { value }) { if (value !== undefined) setAnnotationFade(element, value); },
  updated(element, { value, oldValue }) { if (value !== oldValue) setAnnotationFade(element, value); },
  beforeUnmount(element) { setAnnotationFade(element); },
};

export type AnnotationInk = { path: string; preview?: readonly StrokePoint[]; style?: StrokeStyle };
const frames = new WeakMap<SVGPathElement, () => void>();

export function stopAnnotationFrame(element: SVGPathElement) {
  frames.get(element)?.();
  frames.delete(element);
}

export function renderAnnotationInk(element: SVGPathElement, ink: AnnotationInk, previous?: AnnotationInk) {
  if (ink.preview === previous?.preview && ink.path === previous?.path) return;
  stopAnnotationFrame(element);
  const owner = element.ownerDocument.defaultView;
  const points = ink.preview;
  const before = previous?.preview;
  if (!owner || !points || !before || points.length < before.length || ink.path === previous.path) {
    element.setAttribute('d', ink.path);
    return;
  }

  // 预览末点可能只是临时笔尖。沿新收到的折线前进，不越过转角，也不预测下一笔。
  const start = Math.max(1, before.length - 1);
  const tip = before.at(-1)!;
  const tail = [tip, ...points.slice(start)];
  const distances = [0];
  for (let i = 1; i < tail.length; i++) {
    const [x, y] = tail[i]!;
    const [px, py] = tail[i - 1]!;
    distances.push(distances[i - 1]! + Math.hypot(x - px, y - py));
  }
  const length = distances.at(-1)!;
  if (!length) { element.setAttribute('d', ink.path); return; }
  const started = owner.performance.now();
  const step = () => {
    const progress = (owner.performance.now() - started) / ANNOTATION_PREVIEW_MS;
    if (progress >= 1) {
      element.setAttribute('d', ink.path);
      frames.delete(element);
      return;
    }
    const distance = progress * length;
    const i = distances.findIndex(value => value > distance);
    const ratio = (distance - distances[i - 1]!) / (distances[i]! - distances[i - 1]!);
    const [x, y] = tail[i - 1]!;
    const [tx, ty] = tail[i]!;
    const point: StrokePoint = [x + (tx - x) * ratio, y + (ty - y) * ratio];
    element.setAttribute('d', annotationPath([...points.slice(0, start + i - 1), point], ink.style));
    frame = owner.requestAnimationFrame(step);
  };
  let frame = owner.requestAnimationFrame(step);
  frames.set(element, () => owner.cancelAnimationFrame(frame));
}

export const vAnnotationInk: ObjectDirective<SVGPathElement, AnnotationInk> = {
  mounted(element, { value }) { renderAnnotationInk(element, value); },
  updated(element, { value, oldValue }) { renderAnnotationInk(element, value, oldValue ?? undefined); },
  beforeUnmount: stopAnnotationFrame,
};
