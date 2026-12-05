import type { AnnotationOverlayPath } from '../rtc/screenAnnotations';
import { ANNOTATION_CAPTION_GAP, ANNOTATION_FADE_MS, annotationCaptionPlacement, annotationPath,
  type AnnotationCaptionPlacement } from '../rtc/annotationGeometry';
import './annotationOverlay.css';

const svgNamespace = 'http://www.w3.org/2000/svg';
const strokeLayer = document.querySelector<SVGGElement>('#strokes')!;
const labels = document.querySelector<HTMLDivElement>('#labels')!;
const markerFadeMs = 160;

interface DesktopStroke {
  element: SVGPathElement;
  pointsKey: string;
  fadeAt?: number;
  fade?: Animation;
}

interface DesktopMarker {
  tip: HTMLSpanElement;
  anchor: HTMLDivElement;
  label: HTMLDivElement;
  avatar: HTMLSpanElement;
  portrait: HTMLImageElement;
  name: HTMLSpanElement;
  placement?: AnnotationCaptionPlacement;
  removal?: number;
}

const strokes = new Map<string, DesktopStroke>();
const markers = new Map<string, DesktopMarker>();
labels.style.setProperty('--annotation-caption-gap', `${ANNOTATION_CAPTION_GAP}px`);

function updateStroke(path: AnnotationOverlayPath) {
  let stroke = strokes.get(path.id);
  if (!stroke) {
    const element = document.createElementNS(svgNamespace, 'path');
    element.dataset.strokeId = path.id;
    strokeLayer.append(element);
    stroke = { element, pointsKey: '' };
    strokes.set(path.id, stroke);
  }
  const pointsKey = path.points.join(';');
  if (stroke.pointsKey !== pointsKey) {
    stroke.pointsKey = pointsKey;
    stroke.element.setAttribute('d', annotationPath(path.points));
  }
  stroke.element.setAttribute('stroke', path.color);
  stroke.element.setAttribute('stroke-width', String(path.width ?? 3));
  if (stroke.fadeAt !== path.fadeAt) {
    stroke.fade?.cancel();
    stroke.fadeAt = path.fadeAt;
    stroke.fade = path.fadeAt === undefined ? undefined : stroke.element.animate({ opacity: [1, 0] }, {
      duration: ANNOTATION_FADE_MS, delay: path.fadeAt - Date.now(), easing: 'linear', fill: 'both',
    });
  }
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
  marker.tip.style.setProperty('--annotation-tip-width', `${path.width ?? 3}px`);
  marker.tip.style.backgroundColor = path.color;
  marker.label.hidden = !path.name;
  if (marker.name.textContent !== (path.name ?? '')) marker.name.textContent = path.name ?? '';
  marker.portrait.hidden = !path.avatar;
  if (marker.portrait.getAttribute('src') !== path.avatar) {
    if (path.avatar) marker.portrait.src = path.avatar;
    else marker.portrait.removeAttribute('src');
  }
  marker.avatar.style.backgroundColor = path.color;
  marker.label.style.color = path.color;
  const [x, y] = point;
  marker.tip.style.left = marker.anchor.style.left = `${x / 10}%`;
  marker.tip.style.top = marker.anchor.style.top = `${y / 10}%`;
  if (path.name) {
    marker.placement = annotationCaptionPlacement([x / 1000 * innerWidth, y / 1000 * innerHeight],
      { width: innerWidth, height: innerHeight }, marker.placement);
    marker.label.classList.toggle('is-left', marker.placement.left);
    marker.label.classList.toggle('is-below', marker.placement.below);
  }
}

window.lycanAnnotationView?.onPaths(paths => {
  const ids = new Set(paths.map(path => path.id));
  for (const [id, stroke] of strokes) {
    if (ids.has(id)) continue;
    stroke.fade?.cancel();
    stroke.element.remove();
    strokes.delete(id);
  }

  const visibleMarkers = new Map<string, AnnotationOverlayPath>();
  for (const path of paths) {
    updateStroke(path);
    if (!path.active && !path.name) continue;
    const key = path.author ?? path.id;
    if (path.active || !visibleMarkers.get(key)?.active) visibleMarkers.set(key, path);
  }
  visibleMarkers.forEach(updateMarker);
  for (const [key, marker] of markers) {
    if (!paths.length) { removeMarker(key, marker); continue; }
    if (visibleMarkers.has(key) || marker.removal !== undefined) continue;
    marker.tip.classList.add('is-leaving');
    marker.anchor.classList.add('is-leaving');
    marker.removal = window.setTimeout(() => removeMarker(key, marker), markerFadeMs);
  }
});
void window.lycanAnnotationView?.ready();
