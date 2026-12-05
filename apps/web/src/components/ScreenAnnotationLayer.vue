<script setup lang="ts">
import { computed, onScopeDispose, shallowRef, watch } from 'vue';
import { mapRemotePointerToScreen } from '../rtc/remoteControl';
import { ANNOTATION_COORDINATE_MAX, ANNOTATION_POINT_LIMIT, type AnnotationPoint } from '../rtc/screenAnnotations';
import { DEFAULT_ANNOTATION_COLOR } from '../rtc/annotationBrush';

const props = defineProps<{
  video: HTMLVideoElement;
  drawing: boolean;
  brushColor?: string;
  strokes: { id: string; author: string; points: AnnotationPoint[]; color: string }[];
}>();
const emit = defineEmits<{ stroke: [id: string, points: AnnotationPoint[], delivery: 'local' | 'preview' | 'complete', color: string] }>();
const size = shallowRef({ width: 0, height: 0 });
const viewBox = computed(() => `0 0 ${size.value.width} ${size.value.height}`);
let gesture: { pointer: number; target: SVGElement; id: string; points: AnnotationPoint[]; sentAt: number; color: string } | undefined;

watch(() => props.video, (video, _, onCleanup) => {
  const resize = () => { size.value = { width: video.videoWidth, height: video.videoHeight }; };
  video.addEventListener('loadedmetadata', resize);
  video.addEventListener('resize', resize);
  const owner = video.ownerDocument.defaultView;
  owner?.addEventListener('blur', cancelStroke);
  onCleanup(() => {
    video.removeEventListener('loadedmetadata', resize);
    video.removeEventListener('resize', resize);
    owner?.removeEventListener('blur', cancelStroke);
  });
  resize();
}, { immediate: true });
watch(() => props.drawing, drawing => { if (!drawing) cancelStroke(); }, { flush: 'sync' });
onScopeDispose(cancelStroke);

function toVideoPoint(event: PointerEvent): AnnotationPoint | null {
  const point = mapRemotePointerToScreen(event.clientX, event.clientY, props.video.getBoundingClientRect(), size.value);
  const scale = ANNOTATION_COORDINATE_MAX / 65535;
  return point ? [Math.round(point.x * scale), Math.round(point.y * scale)] : null;
}

function startStroke(event: PointerEvent) {
  if (!props.drawing || gesture || !event.isPrimary || event.button !== 0) return;
  const point = toVideoPoint(event);
  if (!point) return;
  const target = event.currentTarget as SVGElement;
  target.setPointerCapture(event.pointerId);
  gesture = { pointer: event.pointerId, target, id: crypto.randomUUID(), points: [point], sentAt: performance.now(),
    color: props.brushColor ?? DEFAULT_ANNOTATION_COLOR };
  emit('stroke', gesture.id, gesture.points, 'preview', gesture.color);
}

function extendStroke(event: PointerEvent) {
  if (!gesture || gesture.pointer !== event.pointerId) return;
  const point = toVideoPoint(event);
  const last = gesture.points.at(-1)!;
  if (!point || Math.abs(point[0] - last[0]) + Math.abs(point[1] - last[1]) < 4) return;
  if (gesture.points.length >= ANNOTATION_POINT_LIMIT) {
    emit('stroke', gesture.id, gesture.points, 'complete', gesture.color);
    gesture.id = crypto.randomUUID();
    gesture.points = [last];
  }
  gesture.points = [...gesture.points, point];
  const now = performance.now();
  const deliver = now - gesture.sentAt >= 83;
  if (deliver) gesture.sentAt = now;
  emit('stroke', gesture.id, gesture.points, deliver ? 'preview' : 'local', gesture.color);
}

function finishStroke(event: PointerEvent) {
  if (!gesture || gesture.pointer !== event.pointerId) return;
  extendStroke(event);
  emit('stroke', gesture.id, gesture.points, 'complete', gesture.color);
  cancelStroke();
}

function cancelStroke() {
  const current = gesture;
  gesture = undefined;
  if (current?.target.hasPointerCapture(current.pointer)) current.target.releasePointerCapture(current.pointer);
}

function videoX(x: number) { return x * size.value.width / ANNOTATION_COORDINATE_MAX; }
function videoY(y: number) { return y * size.value.height / ANNOTATION_COORDINATE_MAX; }

function pointsOnVideo(points: AnnotationPoint[]) {
  return points.map(([x, y]) => `${videoX(x)},${videoY(y)}`).join(' ');
}
</script>

<template>
  <svg v-if="size.width > 0 && size.height > 0" class="screen-annotation-layer" :class="{ 'is-drawing': drawing }" :viewBox="viewBox"
    aria-hidden="true" @pointerdown.stop.prevent="startStroke" @pointermove.stop="extendStroke"
    @pointerup.stop="finishStroke" @pointercancel.stop="cancelStroke" @lostpointercapture="cancelStroke"
    @click.stop.prevent @contextmenu.stop.prevent>
    <rect v-if="drawing" :width="size.width" :height="size.height" fill="transparent" />
    <template v-for="stroke in strokes" :key="stroke.author + ':' + stroke.id">
      <circle v-if="stroke.points.length === 1" :cx="videoX(stroke.points[0]![0])" :cy="videoY(stroke.points[0]![1])"
        :fill="stroke.color" :stroke="stroke.color" r="2" />
      <polyline v-else :points="pointsOnVideo(stroke.points)" :stroke="stroke.color" />
    </template>
  </svg>
</template>
