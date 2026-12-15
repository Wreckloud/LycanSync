import type { AnnotationOverlayPath } from '../rtc/screenAnnotations';
import { annotationPath, annotationScale } from '../rtc/annotationGeometry';
import { renderAnnotationInk, setAnnotationFade, stopAnnotationFrame, type AnnotationInk } from '../rtc/annotationMotion';
import './annotationOverlay.css';

const svgNamespace = 'http://www.w3.org/2000/svg';
const strokeLayer = document.querySelector<SVGGElement>('#strokes')!;

interface DesktopStroke {
  element: SVGPathElement;
  path?: AnnotationOverlayPath;
  ink?: AnnotationInk;
}

const strokes = new Map<string, DesktopStroke>();

function inkWidth(path: AnnotationOverlayPath) {
  return (path.width ?? 3) * annotationScale(innerWidth, innerHeight);
}

function updateStroke(path: AnnotationOverlayPath) {
  let stroke = strokes.get(path.id);
  if (!stroke) {
    const element = document.createElementNS(svgNamespace, 'path');
    element.dataset.strokeId = path.id;
    strokeLayer.append(element);
    stroke = { element };
    strokes.set(path.id, stroke);
  }
  const ink = { path: annotationPath(path.points), preview: path.active ? path.points : undefined };
  renderAnnotationInk(stroke.element, ink, stroke.ink);
  stroke.ink = ink;
  stroke.element.setAttribute('stroke', path.color);
  stroke.element.setAttribute('stroke-width', String(inkWidth(path)));
  if (stroke.path?.fadeAt !== path.fadeAt) setAnnotationFade(stroke.element, path.fadeAt);
  stroke.path = path;
}

// 已保留的路径在窗口缩放时不会重发坐标。
window.addEventListener('resize', () => {
  for (const { element, path } of strokes.values()) {
    if (path) element.setAttribute('stroke-width', String(inkWidth(path)));
  }
});

window.lycanAnnotationView?.onPaths(entries => {
  const ids = new Set(entries.map(entry => typeof entry === 'string' ? entry : entry.id));
  for (const [id, stroke] of strokes) {
    if (ids.has(id)) continue;
    stopAnnotationFrame(stroke.element);
    setAnnotationFade(stroke.element);
    stroke.element.remove();
    strokes.delete(id);
  }

  for (const entry of entries) {
    if (typeof entry !== 'string') updateStroke(entry);
  }
});
void window.lycanAnnotationView?.ready();
