<script setup lang="ts">
import { computed, onScopeDispose, shallowRef, watch } from 'vue';
import defaultAvatar from '../../../../services/api/src/main/resources/account/default.png';
import { ANNOTATION_MIN_HOLD_MS, ANNOTATION_WIDTHS, DEFAULT_ANNOTATION_COLOR, type AnnotationMode, type AnnotationWidth } from '../rtc/annotationBrush';
import { ANNOTATION_CAPTION_GAP, annotationCaptionPlacement, annotationCaptionScale, annotationPath, annotationScale,
  type AnnotationCaptionPlacement } from '../rtc/annotationGeometry';
import { ANNOTATION_PREVIEW_MS, nextAnnotationPreview, vAnnotationFade, vAnnotationInk } from '../rtc/annotationMotion';
import { mapRemotePointerToScreen } from '../rtc/remoteControl';
import { ANNOTATION_COORDINATE_MAX, ANNOTATION_PART_LIMIT, ANNOTATION_POINT_LIMIT, type AnnotationDelivery, type AnnotationPoint,
  type AnnotationStroke, type AnnotationStrokeDetails, type AnnotationTarget } from '../rtc/screenAnnotations';

type PenTip = { point: AnnotationPoint; color: string; width: AnnotationWidth };
type PenCaption = { author: string; point: AnnotationPoint; color: string; active: boolean };
type Press = { pointer: number; target: SVGSVGElement; button: number; operationId: string };
type ErasePress = Press & { kind: 'erase'; previous: { x: number; y: number } };
type DrawPress = Press & { kind: 'draw'; id: string; key?: string; part: number; points: AnnotationPoint[]; tip: AnnotationPoint;
  startedAt: number; nextPreviewAt: number; color: string; width: AnnotationWidth; mode: AnnotationMode };

const props = withDefaults(defineProps<{
  video: HTMLVideoElement;
  drawingKey?: string;
  inkInVideo: boolean;
  previewFrame: number;
  drawing: boolean;
  brushColor?: string;
  brushWidth?: AnnotationWidth;
  brushMode?: AnnotationMode;
  brushTool?: 'brush' | 'eraser';
  localAuthor?: string;
  strokes: readonly AnnotationStroke[];
  canErase?: (author: string) => boolean;
  authorFor?: (identity: string) => { name: string; avatar?: string };
}>(), { brushColor: DEFAULT_ANNOTATION_COLOR, brushWidth: 5, brushMode: 'fade', brushTool: 'brush' });
const emit = defineEmits<{
  stroke: [id: string, points: AnnotationPoint[], delivery: AnnotationDelivery, color: string, details: AnnotationStrokeDetails];
  erase: [targets: AnnotationTarget[], operationId: string];
  undo: [];
  brushWidth: [width: AnnotationWidth];
}>();

const videoSize = shallowRef({ width: 0, height: 0 });
const viewport = shallowRef({ width: 0, height: 0 });
const hoverTip = shallowRef<PenTip>();
const eraseHover = shallowRef<Map<string, AnnotationTarget>>();
const rightPressed = shallowRef(false);
const erasing = computed(() => (props.brushTool === 'eraser') !== rightPressed.value);
const pointScale = ANNOTATION_COORDINATE_MAX / 65535;
const viewBox = `0 0 ${ANNOTATION_COORDINATE_MAX} ${ANNOTATION_COORDINATE_MAX}`;
const sampleDistance = 4;
const heldStrokeRefreshMs = 2_000;
let press: DrawPress | ErasePress | undefined;
let heldStrokeRefresh: ReturnType<typeof setInterval> | undefined;
let lastWheelStep = -Infinity;

const canvas = computed(() => {
  const { width, height } = videoSize.value;
  const box = viewport.value;
  const scale = width && height ? Math.min(box.width / width, box.height / height) : 0;
  const w = width * scale;
  const h = height * scale;
  return { width: w, height: h, inkScale: annotationScale(w, h), captionScale: annotationCaptionScale(w, h) };
});

const strokePath = new WeakMap<AnnotationPoint[], string>();
const paths = computed(() => props.strokes.map(stroke => {
  let path = strokePath.get(stroke.points);
  if (!path) {
    path = annotationPath(stroke.points);
    strokePath.set(stroke.points, path);
  }
  const preview = stroke.active && stroke.author !== props.localAuthor ? stroke.points : undefined;
  return { stroke, path, preview };
}));

const peerMarkers = computed(() => {
  const markers = new Map<string, PenCaption>();
  for (const stroke of props.strokes) {
    if ((!stroke.active && stroke.captionUntil === undefined) || stroke.author === props.localAuthor) continue;
    if (!stroke.active && markers.get(stroke.author)?.active) continue;
    const point = stroke.points.at(-1);
    if (point) markers.set(stroke.author, { author: stroke.author, point, color: stroke.color, active: stroke.active });
  }
  return [...markers.values()];
});
const captionPlacements = computed((previous?: Map<string, AnnotationCaptionPlacement>) => {
  const size = canvas.value;
  return new Map(peerMarkers.value.map(({ author, point: [x, y] }) => [author, annotationCaptionPlacement(
    [size.width * x / ANNOTATION_COORDINATE_MAX, size.height * y / ANNOTATION_COORDINATE_MAX], size, previous?.get(author),
  )]));
});
const captions = computed(() => {
  const placements = captionPlacements.value;
  return peerMarkers.value.map(caption => ({
    ...caption,
    placement: placements.get(caption.author),
    profile: props.authorFor?.(caption.author) ?? { name: caption.author, avatar: undefined },
  }));
});

watch(() => props.video, (video, _, onCleanup) => {
  const videoDocument = video.ownerDocument;
  const owner = videoDocument.defaultView;
  if (!owner) return;
  const metadata = () => { videoSize.value = { width: video.videoWidth, height: video.videoHeight }; };
  // 主窗口进入后台后，弹出的观看窗仍需收到自身的尺寸变化。
  const observer = new owner.ResizeObserver(([entry]) => {
    if (entry) viewport.value = { width: entry.contentRect.width, height: entry.contentRect.height };
  });
  observer.observe(video);
  viewport.value = { width: video.clientWidth, height: video.clientHeight };
  metadata();
  video.addEventListener('loadedmetadata', metadata);
  video.addEventListener('resize', metadata);
  owner.addEventListener('blur', cancelPress);
  videoDocument.addEventListener('keydown', undoShortcut, true);
  onCleanup(() => {
    observer.disconnect();
    video.removeEventListener('loadedmetadata', metadata);
    video.removeEventListener('resize', metadata);
    owner.removeEventListener('blur', cancelPress);
    videoDocument.removeEventListener('keydown', undoShortcut, true);
    cancelPress();
  });
}, { immediate: true });
watch([() => props.drawingKey, () => props.drawing, () => props.brushTool, () => props.brushMode], cancelPress, { flush: 'sync' });
onScopeDispose(cancelPress);

function toVideoPoint(event: MouseEvent): AnnotationPoint | undefined {
  const point = mapRemotePointerToScreen(event.clientX, event.clientY, props.video.getBoundingClientRect(), videoSize.value);
  if (point) return [Math.round(point.x * pointScale), Math.round(point.y * pointScale)];
}

function positionOnCanvas([x, y]: AnnotationPoint) {
  return { left: `${x / ANNOTATION_COORDINATE_MAX * 100}%`, top: `${y / ANNOTATION_COORDINATE_MAX * 100}%` };
}

function showHover(point?: AnnotationPoint, stroke?: DrawPress, width = props.brushWidth) {
  hoverTip.value = point && { point, color: stroke?.color ?? props.brushColor, width: stroke?.width ?? width };
}

function targetKey({ author, id }: AnnotationTarget) { return `${author.length}:${author}:${id}`; }

function eraseAt(event: PointerEvent, stroke?: ErasePress) {
  const { clientX: x, clientY: y } = event;
  if (!stroke && !(event.target as Element).hasAttribute('data-annotation-id')) {
    eraseHover.value = undefined;
    return;
  }
  const target = event.currentTarget as SVGSVGElement;
  const previous = stroke?.previous ?? { x, y };
  const dx = x - previous.x;
  const dy = y - previous.y;
  const doc = target.ownerDocument;
  const hits = new Map<string, AnnotationTarget>();
  // 采样间隔小于 22px 命中区域的半径，快速跨过笔迹也能擦除。
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 8));
  for (let step = 1; step <= steps; step++) {
    const fraction = step / steps;
    for (const element of doc.elementsFromPoint(previous.x + dx * fraction, previous.y + dy * fraction)) {
      if (!target.contains(element)) continue;
      const id = element.getAttribute('data-annotation-id');
      const author = element.getAttribute('data-annotation-author');
      if (id && author) hits.set(targetKey({ author, id }), { author, id });
    }
  }
  if (!stroke) {
    // 重叠处会一次擦掉多笔，预览与实际擦除使用相同的命中范围。
    const prior = eraseHover.value;
    if (prior?.size !== hits.size || [...hits.keys()].some(key => !prior.has(key))) eraseHover.value = hits;
    return;
  }
  stroke.previous = { x, y };
  if (hits.size) emit('erase', [...hits.values()], stroke.operationId);
}

function publish(stroke: DrawPress, delivery: AnnotationDelivery, now = performance.now()) {
  const holdMs = Math.min(3600, Math.round(ANNOTATION_MIN_HOLD_MS + (now - stroke.startedAt) * .65));
  const points = stroke.points;
  const [x, y] = points.at(-1)!;
  const hasPendingTip = (delivery === 'local' || delivery === 'preview') && (x !== stroke.tip[0] || y !== stroke.tip[1]);
  emit('stroke', stroke.id, hasPendingTip ? [...points, stroke.tip] : points.slice(), delivery, stroke.color, {
    key: stroke.key, part: stroke.part, width: stroke.width, mode: stroke.mode,
    ...(delivery === 'complete' && { holdMs, operationId: stroke.operationId }),
  });
}

function startPress(event: PointerEvent) {
  if (!props.drawing || press || !event.isPrimary || (event.button !== 0 && event.button !== 2)) return;
  const point = toVideoPoint(event);
  if (!point) return;
  event.preventDefault();
  const target = event.currentTarget as SVGSVGElement;
  target.setPointerCapture(event.pointerId);
  const base = { pointer: event.pointerId, target, button: event.button === 2 ? 2 : 1, operationId: crypto.randomUUID() };
  rightPressed.value = event.button === 2;
  eraseHover.value = undefined;
  if (erasing.value) {
    showHover();
    press = { ...base, kind: 'erase', previous: { x: event.clientX, y: event.clientY } };
    eraseAt(event, press);
    return;
  }
  const now = performance.now();
  const stroke: DrawPress = { ...base, kind: 'draw', id: base.operationId, key: props.drawingKey, part: 0, points: [point], tip: point, startedAt: now,
    nextPreviewAt: nextAnnotationPreview(now), color: props.brushColor, width: props.brushWidth, mode: props.brushMode };
  press = stroke;
  showHover(point, stroke);
  publish(stroke, 'preview');
  // 按住不动时也刷新现有预览，避免接收端把尚未松手的笔迹当成断线残留。
  heldStrokeRefresh = setInterval(() => {
    const now = performance.now();
    if (now - stroke.nextPreviewAt < heldStrokeRefreshMs - ANNOTATION_PREVIEW_MS) return;
    stroke.nextPreviewAt = nextAnnotationPreview(now);
    publish(stroke, 'preview');
  }, heldStrokeRefreshMs);
}

function openNextPart(stroke: DrawPress, now: number) {
  const last = stroke.points.at(-1)!;
  if (stroke.part + 1 < ANNOTATION_PART_LIMIT) {
    publish(stroke, 'segment');
    stroke.part++;
  } else {
    publish(stroke, 'complete', now);
    stroke.id = crypto.randomUUID();
    stroke.part = 0;
    stroke.startedAt = now;
  }
  stroke.points = [last];
  stroke.nextPreviewAt = now;
}

function moveInk(stroke: DrawPress, point: AnnotationPoint, finishing = false) {
  if (point[0] === stroke.tip[0] && point[1] === stroke.tip[1] && !finishing) return;
  const now = performance.now();
  const last = stroke.points.at(-1)!;
  const [px, py] = stroke.tip;
  const dx = px - last[0];
  const dy = py - last[1];
  const nextX = point[0] - px;
  const nextY = point[1] - py;
  const pending = Math.hypot(dx, dy);
  const next = Math.hypot(nextX, nextY);
  // 拐点的两条边较短时，保留可能被距离采样跳过的笔尖。
  if (pending >= sampleDistance / 2 && next >= 1 && dx * nextX + dy * nextY < .65 * pending * next) {
    if (stroke.points.length === ANNOTATION_POINT_LIMIT) openNextPart(stroke, now);
    stroke.points.push(stroke.tip);
  }
  const anchor = stroke.points.at(-1)!;
  const distance = Math.hypot(point[0] - anchor[0], point[1] - anchor[1]);
  if (distance > 0 && stroke.points.length === ANNOTATION_POINT_LIMIT) openNextPart(stroke, now);
  if (distance >= sampleDistance || (finishing && distance > 0)) stroke.points.push(point);
  stroke.tip = point;
  if (finishing) return;
  const deliver = now >= stroke.nextPreviewAt;
  if (deliver) stroke.nextPreviewAt = nextAnnotationPreview(now, stroke.nextPreviewAt);
  publish(stroke, deliver ? 'preview' : 'local');
}

function movePointer(event: PointerEvent) {
  if (!props.drawing || !event.isPrimary || (press && press.pointer !== event.pointerId)) return;
  if (press && !(event.buttons & press.button)) { finishPress(event); return; }
  if (press?.kind === 'erase') { eraseAt(event, press); return; }
  if (erasing.value) { eraseAt(event); return; }
  const point = toVideoPoint(event);
  showHover(event.pointerType !== 'touch' || press ? point : undefined, press);
  if (press && point) moveInk(press, point);
}

function releaseCapture() {
  clearInterval(heldStrokeRefresh);
  heldStrokeRefresh = undefined;
  const stroke = press;
  press = undefined;
  rightPressed.value = false;
  if (stroke?.target.hasPointerCapture(stroke.pointer)) stroke.target.releasePointerCapture(stroke.pointer);
}

function finishPress(event: PointerEvent) {
  if (!press || press.pointer !== event.pointerId) return;
  const point = toVideoPoint(event);
  if (press.kind === 'erase') eraseAt(event, press);
  else {
    moveInk(press, point ?? press.tip, true);
    publish(press, 'complete');
  }
  releaseCapture();
  showHover(event.pointerType !== 'touch' && props.brushTool === 'brush' ? point : undefined);
}

function leaveCanvas() {
  showHover();
  eraseHover.value = undefined;
}

function cancelPress() {
  if (press?.kind === 'draw') {
    moveInk(press, press.tip, true);
    publish(press, 'complete');
  }
  releaseCapture();
  leaveCanvas();
}

function cancelPointer(event: PointerEvent) {
  if (press?.pointer === event.pointerId) cancelPress();
}

function undoShortcut(event: KeyboardEvent) {
  if (!props.drawing || !event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.isComposing
      || event.key.toLowerCase() !== 'z') return;
  const target = event.target as Element | null;
  if (target?.closest?.('textarea, input:not([type=range]), [contenteditable]:not([contenteditable=false])')) return;
  event.preventDefault();
  event.stopPropagation();
  if (!event.repeat && !press) emit('undo');
}

function adjustWidth(event: WheelEvent) {
  if (!props.drawing || event.ctrlKey || event.metaKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL && Math.abs(event.deltaY) < 50 && event.timeStamp - lastWheelStep < 75) return;
  lastWheelStep = event.timeStamp;
  const step = ANNOTATION_WIDTHS.indexOf(props.brushWidth) - Math.sign(event.deltaY);
  const width = ANNOTATION_WIDTHS[Math.max(0, Math.min(ANNOTATION_WIDTHS.length - 1, step))]!;
  emit('brushWidth', width);
  if (!press && props.brushTool === 'brush') showHover(toVideoPoint(event), undefined, width);
}

watch([() => props.brushColor, () => props.brushWidth], () => {
  if (!press && hoverTip.value) showHover(hoverTip.value.point);
});
</script>

<template>
  <div v-if="canvas.width > 0 && canvas.height > 0" class="screen-annotation-layer"
    :class="{ 'is-drawing': drawing, 'is-erasing': erasing }"
    :style="{ width: `${canvas.width}px`, height: `${canvas.height}px` }" aria-hidden="true">
    <svg :viewBox="viewBox" preserveAspectRatio="none" class="screen-annotation-canvas"
      @pointerdown.stop="startPress" @pointerenter="movePointer" @pointermove.stop="movePointer" @pointerup.stop="finishPress"
      @pointerleave="leaveCanvas" @pointercancel.stop="cancelPointer" @lostpointercapture="cancelPointer"
      @wheel="adjustWidth" @click.stop.prevent @contextmenu.stop.prevent>
      <rect v-if="drawing" class="screen-annotation-interaction" :width="ANNOTATION_COORDINATE_MAX" :height="ANNOTATION_COORDINATE_MAX" fill="transparent" />
      <g v-for="{ stroke, path, preview } in paths" :key="`${targetKey(stroke)}:${stroke.part}`"
        v-annotation-fade="stroke.fadeAt" :class="{ 'is-fading': stroke.fadeAt !== undefined, 'is-erase-target': eraseHover?.has(targetKey(stroke)) }">
        <path v-if="!inkInVideo || (stroke.previewUntil ?? 0) > previewFrame || eraseHover?.has(targetKey(stroke))"
          class="screen-annotation-ink" v-annotation-ink="{ path, preview }" :stroke="stroke.color" :stroke-width="stroke.width * canvas.inkScale" />
        <path v-if="drawing && !stroke.active && canErase?.(stroke.author)" class="screen-annotation-hit"
          :d="path" :data-annotation-author="stroke.author" :data-annotation-id="stroke.id" />
      </g>
    </svg>
    <span v-if="hoverTip" class="screen-annotation-tip screen-annotation-hover-tip" :style="{ ...positionOnCanvas(hoverTip.point),
      '--annotation-tip-width': `${hoverTip.width * canvas.inkScale}px`, '--annotation-tip-color': hoverTip.color }" />
    <TransitionGroup name="screen-annotation-marker">
      <span v-for="caption in captions" :key="caption.author" class="screen-annotation-anchor"
        :class="{ 'is-left': caption.placement?.left, 'is-below': caption.placement?.below }"
        :style="{ ...positionOnCanvas(caption.point), '--annotation-caption-gap': `${ANNOTATION_CAPTION_GAP}px` }">
        <span class="screen-annotation-caption" :style="{ color: caption.color, zoom: canvas.captionScale }">
          <img :src="caption.profile.avatar || defaultAvatar" alt="" :style="{ backgroundColor: caption.color }" />
          <span>{{ caption.profile.name }}</span>
        </span>
      </span>
    </TransitionGroup>
  </div>
</template>
