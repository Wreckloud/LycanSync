import defaultAvatar from '../../../../services/api/src/main/resources/account/default.png';
import type { AnnotationOverlayPath } from '../rtc/screenAnnotations';
import { ANNOTATION_CAPTION_GAP, annotationCaptionPlacement, annotationCaptionScale, annotationPath, annotationScale,
  type AnnotationCaptionPlacement } from '../rtc/annotationGeometry';
import { renderAnnotationInk, setAnnotationFade, stopAnnotationFrame, type AnnotationInk } from '../rtc/annotationMotion';
import './annotationOverlay.css';

const svgNamespace = 'http://www.w3.org/2000/svg';
const strokeLayer = document.querySelector<SVGGElement>('#strokes')!;
const labels = document.querySelector<HTMLDivElement>('#labels')!;
const markerFadeMs = 160;

interface DesktopStroke {
  element: SVGPathElement;
  path?: AnnotationOverlayPath;
  ink?: AnnotationInk;
}

interface DesktopMarker {
  tip: HTMLSpanElement;
  anchor: HTMLDivElement;
  label: HTMLDivElement;
  avatar: HTMLSpanElement;
  portrait: HTMLImageElement;
  name: HTMLSpanElement;
  path?: AnnotationOverlayPath;
  placement?: AnnotationCaptionPlacement;
  removal?: number;
}

const strokes = new Map<string, DesktopStroke>();
const markers = new Map<string, DesktopMarker>();
labels.style.setProperty('--annotation-caption-gap', `${ANNOTATION_CAPTION_GAP}px`);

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

function createMarker(): DesktopMarker {
  const tip = document.createElement('span');
  tip.className = 'annotation-tip';
  labels.append(tip);
  const anchor = document.createElement('div');
  anchor.className = 'annotation-caption-anchor';
  const label = document.createElement('div');
  label.className = 'annotation-caption';
  const avatar = document.createElement('span');
  avatar.className = 'annotation-avatar';
  const portrait = document.createElement('img');
  portrait.alt = '';
  avatar.append(portrait);
  const name = document.createElement('span');
  name.className = 'annotation-name';
  label.append(avatar, name);
  anchor.append(label);
  labels.append(anchor);
  return { tip, anchor, label, avatar, portrait, name };
}

function removeMarker(key: string, marker: DesktopMarker) {
  window.clearTimeout(marker.removal);
  marker.tip.remove();
  marker.anchor.remove();
  markers.delete(key);
}

function updateMarker(path: AnnotationOverlayPath) {
  const point = path.points.at(-1);
  if (!point) return;
  const key = path.author ?? path.id;
  let marker = markers.get(key);
  if (!marker) {
    marker = createMarker();
    markers.set(key, marker);
  }
  window.clearTimeout(marker.removal);
  marker.removal = undefined;
  marker.tip.classList.toggle('is-leaving', !path.active);
  marker.tip.hidden = Boolean(path.name);
  marker.anchor.classList.remove('is-leaving');
  marker.path = path;
  marker.tip.style.setProperty('--annotation-tip-width', `${inkWidth(path)}px`);
  marker.tip.style.backgroundColor = path.color;
  marker.label.hidden = !path.name;
  if (marker.name.textContent !== (path.name ?? '')) marker.name.textContent = path.name ?? '';
  const portrait = path.avatar || defaultAvatar;
  if (marker.portrait.getAttribute('src') !== portrait) marker.portrait.src = portrait;
  marker.avatar.style.backgroundColor = path.color;
  marker.label.style.color = path.color;
  const [x, y] = point;
  marker.tip.style.left = marker.anchor.style.left = `${x / 10}%`;
  marker.tip.style.top = marker.anchor.style.top = `${y / 10}%`;
  if (path.name) {
    marker.label.style.zoom = String(annotationCaptionScale(innerWidth, innerHeight));
    marker.placement = annotationCaptionPlacement([x / 1000 * innerWidth, y / 1000 * innerHeight],
      { width: innerWidth, height: innerHeight }, marker.placement);
    marker.label.classList.toggle('is-left', marker.placement.left);
    marker.label.classList.toggle('is-below', marker.placement.below);
  }
}

// 已保留的路径在窗口缩放时不会重发坐标。
window.addEventListener('resize', () => {
  for (const { element, path } of strokes.values()) {
    if (path) element.setAttribute('stroke-width', String(inkWidth(path)));
  }
  for (const marker of markers.values()) {
    if (marker.path && marker.removal === undefined) updateMarker(marker.path);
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

  const visibleMarkers = new Map<string, AnnotationOverlayPath>();
  for (const entry of entries) {
    if (typeof entry !== 'string') updateStroke(entry);
    const path = typeof entry === 'string' ? strokes.get(entry)?.path : entry;
    if (!path || !path.active && !path.name) continue;
    const key = path.author ?? path.id;
    if (path.active || !visibleMarkers.get(key)?.active) visibleMarkers.set(key, path);
  }
  visibleMarkers.forEach(updateMarker);
  for (const [key, marker] of markers) {
    if (!entries.length) { removeMarker(key, marker); continue; }
    if (visibleMarkers.has(key) || marker.removal !== undefined) continue;
    marker.tip.classList.add('is-leaving');
    marker.anchor.classList.add('is-leaving');
    marker.removal = window.setTimeout(() => removeMarker(key, marker), markerFadeMs);
  }
});
void window.lycanAnnotationView?.ready();
