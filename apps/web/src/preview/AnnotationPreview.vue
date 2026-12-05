<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, useId, watch } from 'vue';
import { ChevronRight, Eraser, MousePointer2, Palette, Pencil, PenLine, Trash2 } from '@lucide/vue';
import ExpandSection from '../components/ExpandSection.vue';
import SegmentedControl from '../components/SegmentedControl.vue';
import defaultAvatar from '../../../../services/api/src/main/resources/account/default.png';
import AnnotationStrokeComparison from './AnnotationStrokeComparison.vue';
import { ANNOTATION_FADE_MS, annotationPath, type StrokePoint as Point, type StrokeStyle } from '../rtc/annotationGeometry';
import '../viewing/viewer.css';

const layouts = [{ id: 'focus', label: '聚焦' }, { id: 'remote', label: '远控' }] as const;
const inputs = [{ id: 'brush', label: '画笔' }, { id: 'pointer', label: '鼠标' }] as const;
const modes = [
  { id: 'fade', label: '淡出', title: '松手后自动淡出' },
  { id: 'keep', label: '保留', title: '保留笔迹，可擦除或清屏' },
] as const;
const widths = [3, 5, 8, 12] as const;
const styles = [{ id: 'original', label: '原版' }, { id: 'smooth', label: '轻度平滑' }] as const;
const authors = [{ id: 'me', label: '我' }, { id: 'teammate', label: '队友' }, { id: 'host', label: '共享者' }] as const;
type Layout = typeof layouts[number]['id'];
type Mode = typeof modes[number]['id'];
type Author = typeof authors[number]['id'];
type Perspective = 'self' | 'teammate';
type BrushColor = { color: string; hue: number };
type StrokeIdentity = { id: number; author: Author; mode: Mode; color: string; width: number };
type Stroke = StrokeIdentity & { paths: Record<StrokeStyle, string>; fade?: { startedAt: number; delay: number } };
type PenCaption = Pick<Stroke, 'author' | 'color'> & { point: Point };
const fadeDuration = ANNOTATION_FADE_MS;
const nameHold = 600;
const sampleDistance = 4;
const hueTone = '80% 66%';

const names: Record<Author, string> = { me: '维克罗德', teammate: '归芒', host: 'Airthead' };
const avatarHues: Record<Author, number> = { me: 149, teammate: 217, host: 273 };
const presets = [
  { label: '黄色', color: '#fff0a3', hue: 50 }, { label: '红色', color: '#ff737e', hue: 355 },
  { label: '橙色', color: '#ffab63', hue: 28 }, { label: '绿色', color: '#75dda6', hue: 148 },
  { label: '蓝色', color: '#77bcff', hue: 209 }, { label: '紫色', color: '#cf9dff', hue: 271 },
  { label: '白色', color: '#f5f7fa', hue: 0 },
];
const layout = ref<Layout>('focus');
const mode = ref<Mode>('fade');
const strokeStyle = ref<StrokeStyle>('original');
const widthIndex = ref(1);
const width = computed(() => widths[widthIndex.value]!);
const author = ref<Author>('me');
const drawing = ref(true);
const teammateShownAt = ref<number>();
const showTeammate = computed(() => teammateShownAt.value !== undefined);
const perspectives = computed<readonly Perspective[]>(() => showTeammate.value ? ['self', 'teammate'] : ['self']);
const tool = ref<'brush' | 'eraser'>('brush');
const palette = ref(false);
const customOpen = ref(false);
const customColorId = useId();
const captionAvatarClipId = useId();
const captionWidth = 80;
const confirmClear = ref(false);
const colorButtons = ref<HTMLButtonElement[]>([]);
const picked = ref<Partial<Record<Author, BrushColor & { source: 'preset' | 'custom' }>>>({});
const draftHue = ref<number>();
const avatarBrush = computed(() => {
  const hue = avatarHues[author.value];
  return { hue, color: hueColor(hue) };
});
const brush = computed(() => picked.value[author.value] ?? avatarBrush.value);
const swatch = computed(() => draftHue.value === undefined ? brush.value.color : hueColor(draftHue.value));
const usingCustomColor = computed(() => draftHue.value !== undefined || picked.value[author.value]?.source === 'custom');
const strokes = ref<Stroke[]>([]);
const activeStroke = ref<StrokeIdentity & { points: Point[]; startedAt: number; tip: Point }>();
const activePath = computed(() => {
  const stroke = activeStroke.value;
  if (!stroke) return '';
  const last = stroke.points.at(-1)!;
  const points = last[0] === stroke.tip[0] && last[1] === stroke.tip[1] ? stroke.points : [...stroke.points, stroke.tip];
  return annotationPath(points, strokeStyle.value);
});
const hoverPoint = ref<Point>();
const visibleTip = computed(() => hoverPoint.value && {
  point: hoverPoint.value,
  color: activeStroke.value?.color ?? brush.value.color,
  width: activeStroke.value?.width ?? width.value,
});
const recentCaption = ref<PenCaption>();
const erasingId = ref<number>();
const shortcutErase = ref(false);
const captions = computed<Record<Perspective, PenCaption | undefined>>(() => {
  const stroke = activeStroke.value;
  const live = stroke && hoverPoint.value ? { author: stroke.author, color: stroke.color, point: stroke.tip } : undefined;
  return { self: stroke ? live : recentCaption.value, teammate: live };
});
const canErase = (stroke: Stroke) => author.value === 'host' || stroke.author === author.value;
const eligible = (stroke: Stroke) => stroke.mode === 'keep' && canErase(stroke);
const canClear = computed(() => strokes.value.some(eligible));
const menuMotion = computed(() => layout.value === 'focus' ? 'surface-panel' : 'group-menu');
const expiry = new Set<number>();
let nextStroke = 0;
let pointerId: number | undefined;
let pointerTarget: SVGSVGElement | undefined;
let eraserPosition: Point | undefined;
let captionTimer: number | undefined;
let lastWheelStep = -Infinity;

function hueColor(hue: number) { return `hsl(${hue} ${hueTone})`; }

function pick(color?: BrushColor) {
  picked.value[author.value] = color && { ...color, source: 'preset' };
  dismissMenus();
  colorButtons.value[0]?.focus();
}

function commitHue() {
  const hue = draftHue.value;
  if (hue === undefined) return;
  picked.value[author.value] = { hue, color: hueColor(hue), source: 'custom' };
  draftHue.value = undefined;
}

function dismissMenus() {
  palette.value = false;
  customOpen.value = false;
  confirmClear.value = false;
  draftHue.value = undefined;
}

function togglePalette() {
  const open = !palette.value;
  dismissMenus();
  palette.value = open;
}

function toggleCustomColor() {
  draftHue.value = undefined;
  customOpen.value = !customOpen.value;
}

function toggleClear() {
  const open = !confirmClear.value;
  dismissMenus();
  confirmClear.value = open;
}

function toggleTeammate() {
  teammateShownAt.value = showTeammate.value ? undefined : performance.now();
  dismissMenus();
}

function selectInput(value: typeof inputs[number]['id']) {
  drawing.value = value === 'brush';
  dismissMenus();
}

function resetCaption() {
  window.clearTimeout(captionTimer);
  recentCaption.value = undefined;
}

function selectMode(value: Mode) {
  mode.value = value;
  tool.value = 'brush';
  erasingId.value = undefined;
  dismissMenus();
}

function selectTool(value: 'brush' | 'eraser') {
  tool.value = value;
  erasingId.value = undefined;
  dismissMenus();
}

function clearMarks() {
  strokes.value = strokes.value.filter(stroke => !eligible(stroke));
  erasingId.value = undefined;
  confirmClear.value = false;
  resetCaption();
}

function mapPoint(event: MouseEvent): Point | undefined {
  const svg = event.currentTarget as SVGSVGElement;
  const transform = svg.getScreenCTM();
  if (!transform) return;
  const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
  if (point.x >= 0 && point.x <= 760 && point.y >= 0 && point.y <= 400) return [point.x, point.y];
}

function hitStroke(event: PointerEvent) {
  const hit = document.elementFromPoint(event.clientX, event.clientY)?.getAttribute('data-eraser-hit');
  return hit ? Number(hit) : undefined;
}

function eraseAtPointer(event: PointerEvent) {
  const { clientX, clientY } = event;
  const [lastX, lastY] = eraserPosition ?? [clientX, clientY];
  eraserPosition = [clientX, clientY];
  if (!strokes.value.length) return;
  const dx = clientX - lastX;
  const dy = clientY - lastY;
  // Sample closer together than the 22px stroke hit area, even when pointer events are far apart.
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) / 8));
  const hits = new Set<number>();
  for (let step = 1; step <= steps; step++) {
    const fraction = step / steps;
    for (const element of document.elementsFromPoint(lastX + dx * fraction, lastY + dy * fraction)) {
      const id = element.getAttribute('data-eraser-hit');
      if (id) hits.add(Number(id));
    }
  }
  if (hits.size) strokes.value = strokes.value.filter(stroke => !hits.has(stroke.id) || !canErase(stroke));
}

function leaveCanvas() {
  hoverPoint.value = undefined;
  erasingId.value = undefined;
}

function adjustWidth(event: WheelEvent) {
  if (!drawing.value || event.ctrlKey || event.metaKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
  event.preventDefault();
  // Small trackpad pulses should not cross several discrete widths in a single flick.
  if (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL && Math.abs(event.deltaY) < 50 && event.timeStamp - lastWheelStep < 75) return;
  lastWheelStep = event.timeStamp;
  widthIndex.value = Math.max(0, Math.min(widths.length - 1, widthIndex.value - Math.sign(event.deltaY)));
  if (pointerId === undefined && tool.value === 'brush') hoverPoint.value = mapPoint(event);
}

function start(event: PointerEvent) {
  dismissMenus();
  if (!drawing.value || !event.isPrimary || (event.button !== 0 && event.button !== 2) || pointerId !== undefined) return;
  const point = mapPoint(event);
  if (!point) return;
  pointerTarget = event.currentTarget as SVGSVGElement;
  pointerTarget.setPointerCapture(event.pointerId);
  pointerId = event.pointerId;
  if (event.button === 2 || tool.value === 'eraser') {
    shortcutErase.value = event.button === 2;
    leaveCanvas();
    resetCaption();
    eraseAtPointer(event);
    return;
  }
  hoverPoint.value = point;
  resetCaption();
  activeStroke.value = { id: ++nextStroke, author: author.value, mode: mode.value, color: brush.value.color,
    width: width.value, points: [point], tip: point, startedAt: performance.now() };
}

function move(event: PointerEvent, finish = false) {
  if (!drawing.value || !event.isPrimary) return;
  if (shortcutErase.value || tool.value === 'eraser') {
    if (event.pointerId === pointerId) eraseAtPointer(event);
    else if (pointerId === undefined) erasingId.value = hitStroke(event);
    return;
  }
  const stroke = activeStroke.value;
  const point = mapPoint(event);
  hoverPoint.value = event.pointerType !== 'touch' || stroke ? point : undefined;
  if (!stroke || event.pointerId !== pointerId || !point) return;
  const last = stroke.points.at(-1)!;
  const [px, py] = stroke.tip;
  const dx = px - last[0];
  const dy = py - last[1];
  const nextX = point[0] - px;
  const nextY = point[1] - py;
  const pendingDistance = Math.hypot(dx, dy);
  const nextDistance = Math.hypot(nextX, nextY);
  // Keep a nearby corner even if neither leg has reached the normal sampling distance.
  if (pendingDistance >= sampleDistance / 2 && nextDistance >= 1
      && dx * nextX + dy * nextY < .65 * pendingDistance * nextDistance) {
    stroke.points.push(stroke.tip);
  }
  const anchor = stroke.points.at(-1)!;
  const distance = Math.hypot(point[0] - anchor[0], point[1] - anchor[1]);
  if (distance >= sampleDistance || (finish && distance > 0)) stroke.points.push(point);
  stroke.tip = point;
}

function cancel(event: PointerEvent) {
  if (pointerId !== event.pointerId) return;
  discardGesture();
  leaveCanvas();
}

function discardGesture() {
  const captured = pointerId;
  const target = pointerTarget;
  pointerId = undefined;
  pointerTarget = undefined;
  activeStroke.value = undefined;
  erasingId.value = undefined;
  shortcutErase.value = false;
  eraserPosition = undefined;
  if (captured !== undefined && target?.hasPointerCapture(captured)) target.releasePointerCapture(captured);
}

function resetGesture() {
  discardGesture();
  resetCaption();
  leaveCanvas();
}

function finish(event: PointerEvent) {
  if (pointerId !== event.pointerId) return;
  const resumeBrush = shortcutErase.value && tool.value === 'brush';
  if (shortcutErase.value || tool.value === 'eraser') {
    eraseAtPointer(event);
  } else if (activeStroke.value) {
    move(event, true);
    const { id, author, mode, color, width, points, tip, startedAt } = activeStroke.value;
    const last = points.at(-1)!;
    if (last[0] !== tip[0] || last[1] !== tip[1]) points.push(tip);
    const stroke: Stroke = { id, author, mode, color, width,
      paths: { original: annotationPath(points, 'original'), smooth: annotationPath(points, 'smooth') } };
    if (mode === 'fade') {
      const now = performance.now();
      stroke.fade = { startedAt: now, delay: Math.min(3600, Math.round(2000 + (now - startedAt) * .65)) };
    }
    strokes.value.push(stroke);
    if (stroke.fade) {
      const timer = window.setTimeout(() => {
        strokes.value = strokes.value.filter(item => item.id !== id);
        expiry.delete(timer);
      }, stroke.fade.delay + fadeDuration);
      expiry.add(timer);
    }
    if (hoverPoint.value) {
      recentCaption.value = { author, color, point: tip };
      captionTimer = window.setTimeout(resetCaption, nameHold);
    }
  }
  discardGesture();
  if (event.pointerType === 'touch') leaveCanvas();
  else if (resumeBrush) hoverPoint.value = mapPoint(event);
}

function strokeFadeStyle(stroke: Stroke, perspective: Perspective) {
  const fade = stroke.fade;
  if (!fade) return;
  // A teammate panel opened mid-fade starts at the same progress as the original view.
  const lateBy = perspective === 'teammate' ? Math.max(0, (teammateShownAt.value ?? 0) - fade.startedAt) : 0;
  return { animationDelay: `${fade.delay - lateBy}ms`, animationDuration: `${fadeDuration}ms` };
}

function captionAnchor(point: Point, perspective: Perspective) {
  const [x, y] = point;
  const rightLimit = 750 - captionWidth * (perspective === 'self' ? 1 : 2);
  return `translate(${Math.min(x + 11, rightLimit)} ${y})`;
}

function captionOffset(y: number, perspective: Perspective) {
  const distance = perspective === 'self' ? 26 : 48;
  return `translateY(${y < distance + 3 ? 8 : -distance}px)`;
}

const canvasEvents = {
  pointerdown: start, pointerenter: move, pointermove: move, pointerup: finish,
  pointercancel: cancel, lostpointercapture: cancel, pointerleave: leaveCanvas,
  contextmenu: (event: MouseEvent) => { if (drawing.value) event.preventDefault(); },
  wheel: adjustWidth,
};

watch([layout, mode, author, tool, drawing, showTeammate], resetGesture, { flush: 'sync' });
onMounted(() => window.addEventListener('blur', resetGesture));
onScopeDispose(() => {
  window.removeEventListener('blur', resetGesture);
  window.clearTimeout(captionTimer);
  expiry.forEach(timer => window.clearTimeout(timer));
});
</script>

<template>
  <section class="preview-content annotation-preview" :class="{ 'has-teammate-view': showTeammate }" aria-label="画面标记预览" @keydown.esc="dismissMenus">
    <div class="annotation-preview-heading">
      <div class="preview-section-heading">
        <h2>画面标记</h2>
        <p>左键画笔，按住右键擦除，滚轮调整粗细。切换身份可试多人笔迹。</p>
      </div>
      <div class="annotation-preview-selectors">
        <SegmentedControl v-model="layout" label="观看布局" :options="layouts" @update:model-value="dismissMenus" />
        <SegmentedControl v-model="author" label="模拟身份" :options="authors" @update:model-value="dismissMenus" />
        <SegmentedControl v-model="strokeStyle" label="试画效果" :options="styles" @update:model-value="dismissMenus" />
        <button type="button" class="annotation-preview-perspective" :aria-pressed="showTeammate" @click="toggleTeammate">队友视角</button>
      </div>
    </div>
    <div v-for="perspective in perspectives" :key="perspective" class="annotation-preview-window" :data-perspective="perspective"
      :class="{ 'is-remote': perspective === 'self' && layout === 'remote', 'is-teammate': perspective === 'teammate' }">
      <div v-if="perspective === 'self'" :class="layout === 'remote' ? 'viewer-toolbar' : 'viewing-actions'" class="annotation-preview-toolbar">
        <span class="annotation-preview-caption">Airthead 的共享画面</span>
        <div class="annotation-preview-tools" :class="{ 'opens-above': layout === 'focus' }">
          <SegmentedControl v-if="layout === 'remote'" class="annotation-preview-input-mode"
            :model-value="drawing ? 'brush' : 'pointer'" label="远控输入" :options="inputs" @update:model-value="selectInput">
            <template #default="{ option }">
              <component :is="option.id === 'brush' ? Pencil : MousePointer2" :size="14" aria-hidden="true" />
              {{ option.label }}
            </template>
          </SegmentedControl>
          <button v-else type="button" class="annotation-preview-tool" :aria-pressed="drawing"
            :aria-label="drawing ? '退出绘制' : '开启画笔'" :title="drawing ? '退出绘制' : '开启画笔'"
            @click="selectInput(drawing ? 'pointer' : 'brush')">
            <Pencil :size="15" aria-hidden="true" />
          </button>
          <template v-if="drawing">
            <SegmentedControl :model-value="mode" label="绘制模式" :options="modes" @update:model-value="selectMode" />
            <button ref="colorButtons" type="button" class="annotation-preview-tool" aria-label="画笔颜色" title="画笔颜色"
              :aria-expanded="palette" @click="togglePalette">
              <span class="annotation-preview-color-icon" :style="{ '--brush-color': swatch }" aria-hidden="true">
                <Palette :size="15" />
                <span class="annotation-preview-ink" />
              </span>
            </button>
            <template v-if="mode === 'keep'">
              <button type="button" class="annotation-preview-tool" :title="tool === 'eraser' ? '返回画笔' : '擦除整笔'"
                :aria-label="tool === 'eraser' ? '返回画笔' : '擦除整笔'" :aria-pressed="tool === 'eraser'"
                @click="selectTool(tool === 'eraser' ? 'brush' : 'eraser')">
                <PenLine v-if="tool === 'eraser'" :size="15" aria-hidden="true" />
                <Eraser v-else :size="15" aria-hidden="true" />
              </button>
              <button type="button" class="annotation-preview-tool" aria-label="清屏" title="清屏"
                :disabled="!canClear" :aria-expanded="confirmClear" @click="toggleClear"><Trash2 :size="14" /></button>
            </template>
          </template>
          <Transition :name="menuMotion">
            <div v-if="drawing && palette" class="annotation-brush-panel annotation-preview-palette" role="group" aria-label="画笔粗细和颜色">
              <div class="annotation-preview-widths">
                <span class="annotation-preview-width-selection" :style="{ '--stop-index': widthIndex }" aria-hidden="true" />
                <span v-for="(size, index) in widths" :key="size" class="annotation-preview-width-dot" :class="{ 'is-current': width === size }"
                  :style="{ '--stroke-size': `${size}px`, '--stop-index': index }" aria-hidden="true" />
                <input v-model.number="widthIndex" type="range" min="0" :max="widths.length - 1" step="1" aria-label="画笔粗细"
                  :aria-valuetext="`${width} 像素`" title="画笔粗细" />
              </div>
              <div class="annotation-presets">
                <button type="button" aria-label="头像色" title="头像色" :aria-pressed="!usingCustomColor && !picked[author]" @click="pick()">
                  <span class="annotation-brush-dot" :style="{ '--brush-color': avatarBrush.color }" aria-hidden="true" />
                </button>
                <button v-for="preset in presets" :key="preset.color" type="button" :aria-label="preset.label" :title="preset.label"
                  :aria-pressed="!usingCustomColor && picked[author]?.color === preset.color" @click="pick(preset)">
                  <span class="annotation-brush-dot" :style="{ '--brush-color': preset.color }" aria-hidden="true" />
                </button>
              </div>
              <button type="button" class="annotation-preview-custom-color" :aria-expanded="customOpen" :aria-controls="customColorId" @click="toggleCustomColor">
                <span>自定义颜色</span>
                <span v-if="usingCustomColor && !customOpen" class="annotation-brush-dot" :style="{ '--brush-color': swatch }" aria-hidden="true" />
                <ChevronRight :size="13" aria-hidden="true" />
              </button>
              <ExpandSection :open="customOpen" :id="customColorId">
                <div class="annotation-preview-color-row" :style="{ '--brush-color': swatch, '--hue-tone': hueTone }">
                  <input type="range" min="0" max="359" :value="draftHue ?? brush.hue" aria-label="画笔色带"
                    @input="draftHue = Number(($event.target as HTMLInputElement).value)" @change="commitHue" @pointercancel="draftHue = undefined" />
                  <span class="annotation-brush-dot" role="img" aria-label="当前预览色" />
                </div>
              </ExpandSection>
            </div>
          </Transition>
          <Transition :name="menuMotion">
            <div v-if="drawing && mode === 'keep' && confirmClear" class="annotation-brush-panel annotation-preview-confirm">
              <span>{{ author === 'host' ? '清空这路画面的全部留痕？' : '清空自己的留痕？' }}</span>
              <div>
                <button type="button" @click="confirmClear = false">取消</button>
                <button type="button" @click="clearMarks">清空</button>
              </div>
            </div>
          </Transition>
        </div>
      </div>
      <div v-else class="annotation-preview-teammate-heading">队友视角</div>
      <svg class="annotation-preview-map" viewBox="0 0 760 400"
        :aria-label="perspective === 'self' ? '共享画面练习区' : '队友看到的共享画面'"
        :class="{ 'is-drawing': perspective === 'self' && drawing, 'is-erasing': perspective === 'self' && drawing && (shortcutErase || tool === 'eraser') }"
        v-on="perspective === 'self' ? canvasEvents : {}">
        <defs>
          <pattern :id="`annotation-preview-map-grid-${perspective}`" width="30" height="30" patternUnits="userSpaceOnUse">
            <path d="M30 0H0V30" fill="none" stroke="#27353a" stroke-width="1" />
          </pattern>
          <clipPath :id="`${captionAvatarClipId}-${perspective}`">
            <circle cx="11" cy="11" r="5.25" />
          </clipPath>
        </defs>
        <rect width="760" height="400" fill="#19272b" />
        <path d="M0 5L215 0 336 118 301 236 148 292 0 240ZM760 121L611 100 560 181 631 221 560 400H760Z" fill="#223b36" />
        <path d="M462 0Q420 96 490 175T386 400" fill="none" stroke="#34515a" stroke-width="46" />
        <rect width="760" height="400" :fill="`url(#annotation-preview-map-grid-${perspective})`" />
        <path d="M148 286L273 224 382 264 570 141M273 224L254 114 375 78 570 141M382 264L563 317" fill="none"
          stroke="#71847a" stroke-width="2" stroke-dasharray="5 7" />
        <g class="annotation-preview-map-labels">
          <circle cx="148" cy="286" r="6" /><text x="148" y="312">营地</text>
          <circle cx="254" cy="114" r="6" /><text x="254" y="96">林地</text>
          <circle cx="382" cy="264" r="6" /><text x="382" y="291">渡口</text>
          <circle cx="570" cy="141" r="6" /><text x="570" y="121">山口</text>
          <circle cx="563" cy="317" r="6" /><text x="563" y="344">遗迹</text>
        </g>
        <g v-for="stroke in strokes" :key="stroke.id" :class="{ 'is-fading': stroke.fade, 'is-erase-target': perspective === 'self' && erasingId === stroke.id }"
          :style="strokeFadeStyle(stroke, perspective)">
          <path class="annotation-preview-line" :d="stroke.paths[strokeStyle]" :stroke="stroke.color" :stroke-width="stroke.width" />
          <path v-if="perspective === 'self' && drawing && canErase(stroke)" class="annotation-preview-hit"
            :d="stroke.paths[strokeStyle]" :data-eraser-hit="stroke.id" />
        </g>
        <g v-if="activeStroke" class="annotation-preview-active">
          <path class="annotation-preview-line" :d="activePath"
            :stroke="activeStroke.color" :stroke-width="activeStroke.width" />
        </g>
        <Transition name="annotation-preview-marker" :css="perspective === 'teammate'">
          <path v-if="visibleTip && (perspective === 'self' || activeStroke)" class="annotation-preview-line annotation-preview-tip"
            :d="annotationPath([visibleTip.point], 'original')" :stroke="visibleTip.color" :stroke-width="visibleTip.width" aria-hidden="true" />
        </Transition>
        <Transition name="annotation-preview-marker">
          <g v-if="captions[perspective]" class="annotation-preview-name" :transform="captionAnchor(captions[perspective].point, perspective)">
            <g class="annotation-preview-name-offset" :style="{ transform: captionOffset(captions[perspective].point[1], perspective) }">
              <g class="annotation-preview-name-label">
                <rect :width="captionWidth" height="22" rx="4" />
                <g class="annotation-preview-name-avatar" aria-hidden="true">
                  <circle cx="11" cy="11" r="6" :fill="hueColor(avatarHues[captions[perspective].author])" />
                  <image :href="defaultAvatar" x="5" y="5" width="12" height="12" :clip-path="`url(#${captionAvatarClipId}-${perspective})`" />
                </g>
                <text x="22" y="11" dominant-baseline="central" :fill="captions[perspective].color">{{ names[captions[perspective].author] }}</text>
              </g>
            </g>
          </g>
        </Transition>
      </svg>
      <div v-if="perspective === 'self' && layout === 'remote'" class="annotation-preview-remote-footer">Airthead <span>{{ drawing ? '画笔模式' : '鼠标模式预览' }}</span></div>
    </div>
    <AnnotationStrokeComparison />
  </section>
</template>

<style scoped>
.annotation-preview { gap: 14px; padding-bottom: 32px; }
.annotation-preview-heading { display: flex; align-items: end; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
.annotation-preview-selectors { display: flex; flex-wrap: wrap; gap: 8px; }
.annotation-preview-perspective { padding: 4px 8px; border: 1px solid var(--border); border-radius: var(--control-radius);
  background: var(--panel); color: var(--muted); font-size: 13px; }
.annotation-preview-perspective[aria-pressed=true], .annotation-preview-perspective:hover { background: var(--panel-soft); color: var(--text); }
.annotation-preview-window { position: relative; isolation: isolate; display: flex; flex-direction: column; overflow: hidden; container-type: inline-size;
  border: 1px solid var(--border); border-radius: var(--control-radius); background: var(--panel); }
.annotation-preview-toolbar { position: relative; z-index: 2; display: flex; justify-content: space-between; align-items: center; gap: 8px;
  min-height: 42px; padding: 4px 10px; color: var(--muted); font-size: 12px; }
.annotation-preview-toolbar.viewing-actions { position: absolute; inset: auto 0 0; transform: none; opacity: 1; pointer-events: auto; }
.annotation-preview-teammate-heading { display: flex; align-items: center; min-height: 42px; padding: 4px 10px;
  border-bottom: 1px solid var(--border); color: var(--muted); font-size: 12px; }
.annotation-preview-caption { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.annotation-preview-tools { position: relative; display: flex; flex: none; flex-direction: row-reverse; align-items: center; gap: 4px; }
.annotation-preview-tools > :is(button, .segmented-control) { flex: none; }
.annotation-preview-tools :deep(.segmented-control > button) { width: auto; min-height: 22px; height: 22px; padding: 0 6px; font-size: 12px; }
.annotation-preview-tool {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-width: 26px; min-height: 26px;
  padding: 0 6px; font-size: 12px; color: var(--muted); border: 0; background: transparent; }
.annotation-preview-tool:is([aria-pressed=true], [aria-expanded=true]) { color: var(--accent); background: var(--panel-soft); }
.annotation-preview-tool:hover:not(:disabled) { background: var(--panel-soft); color: var(--text); }
.annotation-preview-input-mode:has(+ .segmented-control) { margin-left: 4px; }
.annotation-preview-color-icon { position: relative; display: inline-flex; }
.annotation-preview-color-icon svg { mask-image: radial-gradient(circle at calc(100% - 1.5px) calc(100% - 1.5px), transparent 4.5px, #000 4.5px); }
.annotation-preview-ink { position: absolute; right: -2px; bottom: -2px; width: 7px; height: 7px; border-radius: 50%;
  border: 1px solid var(--text); background: var(--brush-color); pointer-events: none; }
.viewing-actions .annotation-brush-panel button { height: auto; }
.annotation-preview-palette { --annotation-panel-height: calc(100dvh - 120px); }
.annotation-preview-toolbar .annotation-presets { display: grid; grid-template-columns: repeat(8, minmax(0, 1fr)); padding-top: 0; }
.annotation-preview-toolbar .annotation-presets button { width: 100%; min-width: 0; min-height: 25px; }
.annotation-preview-widths {
  /* Both ends use the centers of the first and last color cells below. */
  --stop-inset: 6.25%;
  --stop-span: calc(100% - 2 * var(--stop-inset));
  position: relative; min-height: 26px; margin: 0 2px; border-radius: var(--control-radius);
}
.annotation-preview-widths::before {
  content: ''; position: absolute; inset-inline: var(--stop-inset); top: 50%; height: var(--annotation-rail-width); border-radius: 1px;
  background: var(--annotation-rail-color); transform: translateY(-50%);
}
.annotation-preview-width-selection, .annotation-preview-width-dot {
  position: absolute; top: 50%; left: calc(var(--stop-inset) + var(--stop-span) * var(--stop-index) / 3);
  border-radius: 50%; transform: translate(-50%, -50%);
}
.annotation-preview-width-selection {
  width: 22px; height: 22px; border: var(--annotation-rail-width) solid var(--annotation-rail-color); background: var(--panel-raised);
  transition: left var(--motion-expand-duration) var(--motion-ease);
}
.annotation-preview-width-dot {
  width: var(--stroke-size); height: var(--stroke-size);
  color: var(--muted); background: currentColor; box-shadow: 0 0 0 3px var(--panel-raised);
}
.annotation-preview-width-dot.is-current { color: var(--text); }
.annotation-preview-widths:has(input:focus-visible) { outline: 1px solid var(--accent); outline-offset: 1px; }
.annotation-preview-widths input {
  position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; padding: 0; border: 0;
  appearance: none; opacity: 0; touch-action: none;
}
.annotation-preview-widths input::-webkit-slider-thumb { appearance: none; width: calc(2 * var(--stop-inset)); height: 26px; }
.annotation-preview-widths input::-moz-range-thumb { width: calc(2 * var(--stop-inset)); height: 26px; border: 0; }
.annotation-preview-palette .annotation-preview-custom-color {
  display: flex; align-items: center; gap: 6px; width: 100%; min-height: 26px; padding: 2px 5px;
  border: 0; border-radius: var(--control-radius); background: transparent; color: var(--muted); font-size: 12px; text-align: left;
}
.annotation-preview-custom-color > span:first-child { flex: 1; }
.annotation-preview-custom-color .annotation-brush-dot { width: 10px; height: 10px; }
.annotation-preview-custom-color svg { transition: transform var(--motion-surface-duration) var(--motion-ease); }
.annotation-preview-custom-color[aria-expanded='true'] svg { transform: rotate(90deg); }
.annotation-preview-color-row { --hue-track-height: 14px; display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 0 4px; }
.annotation-preview-color-row input {
  --thumb-radius: calc(var(--hue-track-height) / 2);
  --annotation-hue-gradient: linear-gradient(90deg in srgb,
    hsl(0 var(--hue-tone)) var(--thumb-radius), hsl(60 var(--hue-tone)), hsl(120 var(--hue-tone)),
    hsl(180 var(--hue-tone)), hsl(240 var(--hue-tone)), hsl(300 var(--hue-tone)), hsl(359 var(--hue-tone)) calc(100% - var(--thumb-radius)));
  width: 100%; height: 25px; padding: 0; margin: 0; appearance: none; border: 0; background: transparent; cursor: pointer; touch-action: none;
}
.annotation-preview-color-row input::-webkit-slider-runnable-track { height: var(--hue-track-height); border-radius: 4px; background: var(--annotation-hue-gradient); }
.annotation-preview-color-row input::-webkit-slider-thumb { appearance: none; box-sizing: border-box;
  width: var(--hue-track-height); height: var(--hue-track-height); border: 0; border-radius: 50%;
  background: var(--brush-color); box-shadow: 0 0 0 2px var(--text), 0 0 0 3px var(--panel-raised); }
.annotation-preview-color-row input::-moz-range-track { height: var(--hue-track-height); border-radius: 4px; background: var(--annotation-hue-gradient); }
.annotation-preview-color-row input::-moz-range-thumb { box-sizing: border-box; width: var(--hue-track-height); height: var(--hue-track-height);
  border: 0; border-radius: 50%; background: var(--brush-color);
  box-shadow: 0 0 0 2px var(--text), 0 0 0 3px var(--panel-raised); }
.annotation-preview-color-row .annotation-brush-dot { width: var(--hue-track-height); height: var(--hue-track-height); }
.annotation-preview-confirm { gap: 8px; }
.annotation-preview-confirm > div { display: flex; justify-content: end; gap: 6px; }
.annotation-preview-confirm button { width: auto; padding: 1px 6px; color: var(--text); font-size: 12px; }
.annotation-preview-map { display: block; width: 100%; height: auto; min-height: 200px; max-height: 510px; background: #10191d; user-select: none; }
.annotation-preview-map.is-drawing { touch-action: none;
  cursor: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='20' height='20' viewBox='0 0 24 24' fill='none' stroke-linejoin='round' stroke-linecap='round'%3E%3Cdefs%3E%3Cpath id='shape' d='M3 21l1.5-5.5L17 3a2.8 2.8 0 0 1 4 4L8.5 19.5 3 21ZM14.5 5.5l4 4'/%3E%3C/defs%3E%3Cuse href='%23shape' stroke='%2310151a' stroke-width='4'/%3E%3Cuse href='%23shape' stroke='white' stroke-width='1.6'/%3E%3C/svg%3E") 3 18, default; }
.annotation-preview-map.is-erasing {
  cursor: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='20' height='20' viewBox='0 0 24 24' fill='none' stroke-linejoin='round' stroke-linecap='round'%3E%3Cdefs%3E%3Cpath id='shape' d='M9 21l-5.5-5.5a2 2 0 0 1 0-2.8l9-9a2 2 0 0 1 2.8 0l5 5a2 2 0 0 1 0 2.8L11 21ZM6 10.2l7.5 7.5'/%3E%3C/defs%3E%3Cuse href='%23shape' stroke='%2310151a' stroke-width='4'/%3E%3Cuse href='%23shape' stroke='white' stroke-width='1.6'/%3E%3C/svg%3E") 8 18, default; }
.annotation-preview-map-labels { pointer-events: none; }
.annotation-preview-map-labels circle { fill: #9ca89b; stroke: #344b49; stroke-width: 3; }
.annotation-preview-map-labels text { fill: #becbc2; font: 13px system-ui, sans-serif; text-anchor: middle; }
.annotation-preview-map :is(.annotation-preview-line, .annotation-preview-hit) {
  fill: none; vector-effect: non-scaling-stroke; stroke-linecap: round; stroke-linejoin: round; }
.annotation-preview-line { pointer-events: none; filter: drop-shadow(0 1px 1px #10151a); }
.annotation-preview-hit { stroke: transparent; stroke-width: 22; pointer-events: stroke; }
.is-erase-target .annotation-preview-line { opacity: .4; }
.annotation-preview-active, .annotation-preview-name { pointer-events: none; }
.annotation-preview-name-offset { transition: transform var(--motion-expand-duration) var(--motion-ease); }
.annotation-preview-name rect { fill: var(--media-toolbar-tint); }
.annotation-preview-name text { font: 12px system-ui, sans-serif; }
.annotation-preview-marker-leave-active { transition: opacity var(--motion-expand-duration) ease; }
.annotation-preview-marker-leave-to { opacity: 0; }
.annotation-preview-remote-footer { display: flex; justify-content: space-between; align-items: center; padding: 8px 10px;
  min-height: 34px; font-size: 12px; border-top: 1px solid var(--border); }
.annotation-preview-remote-footer span { color: var(--muted); }
.is-fading { animation: preview-annotation-fade linear both; }
@keyframes preview-annotation-fade { from { opacity: 1; } to { opacity: 0; } }
@media (min-width: 900px) {
  .annotation-preview.has-teammate-view { grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); align-items: start; }
  .annotation-preview-heading { grid-column: 1 / -1; }
}
@container (max-width: 420px) {
  .is-teammate .annotation-preview-name-label { transform: scale(2); }
}
@container (max-width: 340px) {
  .annotation-preview-toolbar { gap: 3px; padding-inline: 6px; }
  .annotation-preview-tools { gap: 3px; }
  .annotation-preview-tools :deep(.segmented-control > button) { padding-inline: 3px; }
  .annotation-preview-input-mode:has(+ .segmented-control) { margin-left: 2px; }
}
@media (prefers-reduced-motion: reduce) {
  .is-fading { animation: none; }
  .annotation-preview-name-offset, .annotation-preview-marker-leave-active { transition: none; }
}
</style>
