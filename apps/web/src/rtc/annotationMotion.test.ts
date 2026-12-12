import { expect, it, vi } from 'vitest';
import { annotationPath, type StrokePoint } from './annotationGeometry';
import { ANNOTATION_PREVIEW_MS, nextAnnotationPreview, renderAnnotationInk, stopAnnotationFrame } from './annotationMotion';

it('60 和 144 Hz 输入有轻微抖动时，每秒约发 30 次预览', () => {
  for (const hz of [60, 144]) {
    let next = nextAnnotationPreview(0);
    let count = 1;
    for (let frame = 1; frame < hz; frame++) {
      const now = 1000 * frame / hz + (frame % 3 - 1) * .5;
      if (now < next) continue;
      next = nextAnnotationPreview(now, next);
      count++;
    }
    expect(count).toBe(30);
  }
});

function canvas() {
  let time = 0;
  let pending: (() => void) | undefined;
  const owner = {
    performance: { now: () => time },
    requestAnimationFrame(step: () => void) { pending = step; return 1; },
    cancelAnimationFrame() { pending = undefined; },
  };
  const setAttribute = vi.fn();
  const element = { ownerDocument: { defaultView: owner }, setAttribute } as unknown as SVGPathElement;
  function advance(progress: number) {
    time = progress * ANNOTATION_PREVIEW_MS;
    const step = pending;
    pending = undefined;
    step?.();
  }
  return { element, advance, setAttribute };
}

const ink = (preview: StrokePoint[]) => ({ preview, path: annotationPath(preview) });

it('远端沿折线补帧不抄近路，本地笔迹和最终收笔直接显示', () => {
  const { element, advance, setAttribute } = canvas();
  const first = ink([[0, 0]]);
  const corner = ink([[0, 0], [40, 0], [40, 40]]);
  renderAnnotationInk(element, first);
  renderAnnotationInk(element, corner, first);
  advance(.25);
  expect(setAttribute).toHaveBeenLastCalledWith('d', 'M0,0L20,0');
  advance(.75);
  expect(setAttribute).toHaveBeenLastCalledWith('d', 'M0,0L40,0L40,20');
  renderAnnotationInk(element, { path: corner.path }, corner);
  expect(setAttribute).toHaveBeenLastCalledWith('d', corner.path);
  advance(1);
  expect(setAttribute).toHaveBeenCalledTimes(4);
  renderAnnotationInk(element, { path: first.path }, { path: corner.path });
  expect(setAttribute).toHaveBeenLastCalledWith('d', first.path);
});

it('临时笔尖可以被新坐标替换，清除后待执行帧不再写入路径', () => {
  const { element, advance, setAttribute } = canvas();
  const first = ink([[0, 0], [2, 0]]);
  const next = ink([[0, 0], [8, 0]]);
  renderAnnotationInk(element, next, first);
  advance(.5);
  expect(setAttribute).toHaveBeenLastCalledWith('d', 'M0,0L5,0');
  advance(1);
  expect(setAttribute).toHaveBeenLastCalledWith('d', next.path);
  renderAnnotationInk(element, ink([[0, 0], [8, 0], [20, 0]]), next);
  stopAnnotationFrame(element);
  advance(2);
  expect(setAttribute).toHaveBeenCalledTimes(2);
});
