<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import { Check, Eraser, Pencil, PenLine, Trash2 } from '@lucide/vue';
import SegmentedControl from '../components/SegmentedControl.vue';
import '../viewing/viewer.css';

const layouts = [{ id: 'focus', label: '聚焦' }, { id: 'remote', label: '远控' }] as const;
const modes = [{ id: 'fade', label: '渐隐' }, { id: 'keep', label: '留痕' }] as const;
const authors = [{ id: 'me', label: '我' }, { id: 'teammate', label: '队友' }, { id: 'host', label: '共享者' }] as const;
type Layout = typeof layouts[number]['id'];
type Mode = typeof modes[number]['id'];
type Author = typeof authors[number]['id'];
type Point = [x: number, y: number];
type Stroke = { id: number; author: Author; mode: Mode; color: string; points: Point[] };

const names: Record<Author, string> = { me: '维克罗德', teammate: '归芒', host: 'Airthead' };
const avatarColors: Record<Author, { color: string; hue: number }> = {
  me: { color: '#75c89d', hue: 149 }, teammate: { color: '#9cb5df', hue: 217 }, host: { color: '#c7a1e6', hue: 273 },
};
const presets = [
  { label: '黄色', color: '#fff0a3', hue: 50 }, { label: '红色', color: '#ff737e', hue: 355 },
  { label: '橙色', color: '#ffab63', hue: 28 }, { label: '绿色', color: '#75dda6', hue: 148 },
  { label: '蓝色', color: '#77bcff', hue: 209 }, { label: '紫色', color: '#cf9dff', hue: 271 },
];
const layout = ref<Layout>('focus');
const mode = ref<Mode>('fade');
const author = ref<Author>('me');
const drawing = ref(true);
const tool = ref<'brush' | 'eraser'>('brush');
const palette = ref(false);
const confirmClear = ref(false);
const picked = ref<Partial<Record<Author, { color: string; hue: number }>>>({});
const draftHue = ref<number>();
const brush = computed(() => picked.value[author.value] ?? avatarColors[author.value]);
const swatch = computed(() => draftHue.value === undefined ? brush.value.color : hueColor(draftHue.value));
const strokes = ref<Stroke[]>([]);
const canvas = ref<SVGSVGElement>();
const activeStroke = ref<Stroke>();
const erasingId = ref<number>();
const tip = computed(() => activeStroke.value?.points.at(-1));
const eligible = (stroke: Stroke) => stroke.mode === 'keep' && (author.value === 'host' || stroke.author === author.value);
const canClear = computed(() => strokes.value.some(eligible));
const expiry = new Set<number>();
let nextStroke = 0;
let pointerId: number | undefined;

function hueColor(hue: number) { return `hsl(${hue} 80% 66%)`; }

function pick(color?: { color: string; hue: number }, close = true) {
  picked.value[author.value] = color;
  draftHue.value = undefined;
  if (close) palette.value = false;
}

function commitHue(event: Event) {
  const hue = Number((event.target as HTMLInputElement).value);
  pick({ hue, color: hueColor(hue) }, false);
}

function dismissMenus() {
  palette.value = false;
  confirmClear.value = false;
  draftHue.value = undefined;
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
}

function mapPoint(event: PointerEvent): Point | undefined {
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

function start(event: PointerEvent) {
  dismissMenus();
  if (!drawing.value || !event.isPrimary || event.button !== 0 || pointerId !== undefined) return;
  const point = mapPoint(event);
  if (!point) return;
  (event.currentTarget as SVGSVGElement).setPointerCapture(event.pointerId);
  pointerId = event.pointerId;
  if (tool.value === 'eraser') {
    erasingId.value = hitStroke(event);
    return;
  }
  activeStroke.value = { id: ++nextStroke, author: author.value, mode: mode.value, color: brush.value.color, points: [point] };
}

function move(event: PointerEvent) {
  if (!drawing.value || !event.isPrimary) return;
  if (tool.value === 'eraser') {
    erasingId.value = hitStroke(event);
    return;
  }
  const stroke = activeStroke.value;
  if (!stroke || event.pointerId !== pointerId) return;
  const point = mapPoint(event);
  if (point) stroke.points.push(point);
}

function cancel(event: PointerEvent) {
  if (pointerId === event.pointerId) discardGesture();
}

function discardGesture() {
  const captured = pointerId;
  pointerId = undefined;
  activeStroke.value = undefined;
  erasingId.value = undefined;
  if (captured !== undefined && canvas.value?.hasPointerCapture(captured)) canvas.value.releasePointerCapture(captured);
}

function finish(event: PointerEvent) {
  if (pointerId !== event.pointerId) return;
  if (tool.value === 'eraser') {
    const hit = hitStroke(event);
    strokes.value = strokes.value.filter(stroke => stroke.id !== hit || !eligible(stroke));
  } else if (activeStroke.value) {
    move(event);
    const stroke = activeStroke.value;
    strokes.value.push(stroke);
    if (stroke.mode === 'fade') {
      const timer = window.setTimeout(() => {
        strokes.value = strokes.value.filter(item => item.id !== stroke.id);
        expiry.delete(timer);
      }, 5000);
      expiry.add(timer);
    }
  }
  cancel(event);
}

function pathPoints(points: Point[]) {
  const visible = points.length === 1 ? [...points, points[0]!] : points;
  return visible.map(point => point.join(',')).join(' ');
}

watch([layout, mode, author, tool, drawing], discardGesture, { flush: 'sync' });
onMounted(() => window.addEventListener('blur', discardGesture));
onScopeDispose(() => {
  window.removeEventListener('blur', discardGesture);
  expiry.forEach(timer => window.clearTimeout(timer));
});
</script>

<template>
  <section class="preview-content annotation-preview" aria-label="画面标记预览" @keydown.esc="dismissMenus">
    <div class="annotation-preview-heading">
      <div class="preview-section-heading">
        <h2>画面标记</h2>
        <p>按住鼠标在地图上画一笔。切换身份试多人留痕，切换布局对照工具的位置。</p>
      </div>
      <div class="annotation-preview-selectors">
        <SegmentedControl v-model="layout" label="观看布局" :options="layouts" @update:model-value="dismissMenus" />
        <SegmentedControl v-model="author" label="模拟身份" :options="authors" @update:model-value="dismissMenus" />
      </div>
    </div>
    <div class="annotation-preview-window" :class="{ 'is-remote': layout === 'remote' }">
      <div :class="layout === 'remote' ? 'viewer-toolbar' : 'viewing-actions'" class="annotation-preview-toolbar">
        <span class="annotation-preview-caption">Airthead 的共享画面</span>
        <div class="annotation-preview-tools">
          <template v-if="drawing">
            <SegmentedControl :model-value="mode" label="绘制模式" :options="modes" @update:model-value="selectMode" />
            <template v-if="mode === 'keep'">
              <button type="button" class="annotation-preview-tool" title="持续画笔" aria-label="持续画笔"
                :aria-pressed="tool === 'brush'" @click="selectTool('brush')"><PenLine :size="14" /></button>
              <button type="button" class="annotation-preview-tool" title="擦除整笔" aria-label="擦除整笔"
                :aria-pressed="tool === 'eraser'" @click="selectTool('eraser')"><Eraser :size="15" /></button>
              <div class="annotation-preview-clear">
                <button type="button" class="annotation-preview-tool" aria-label="清屏" title="清屏"
                  :disabled="!canClear" :aria-expanded="confirmClear"
                  @click="palette = false; confirmClear = !confirmClear"><Trash2 :size="14" /></button>
                <div v-if="confirmClear" class="annotation-brush-panel annotation-preview-confirm">
                  <span>{{ author === 'host' ? '清空这路画面的全部留痕？' : '清空自己的留痕？' }}</span>
                  <div>
                    <button type="button" @click="confirmClear = false">取消</button>
                    <button type="button" @click="clearMarks">清空</button>
                  </div>
                </div>
              </div>
            </template>
          </template>
          <div class="annotation-brush" :class="{ 'opens-above': layout === 'focus' }">
            <button type="button" class="annotation-brush-toggle annotation-preview-toggle" :class="{ 'is-active': drawing }"
              :aria-pressed="drawing" @click="drawing = !drawing; dismissMenus()"
              :title="drawing ? (layout === 'remote' ? '返回键鼠' : '退出绘制') : '开启画笔'">
              <Pencil :size="15" aria-hidden="true" />
              <span v-if="layout === 'remote'">{{ drawing ? '返回键鼠' : '画笔' }}</span>
              <span v-else class="annotation-preview-sr">{{ drawing ? '退出绘制' : '开启画笔' }}</span>
            </button>
            <button type="button" class="annotation-brush-trigger" aria-label="画笔颜色" title="画笔颜色"
              :aria-expanded="palette" @click="draftHue = undefined; confirmClear = false; palette = !palette">
              <span class="annotation-brush-dot" :style="{ '--brush-color': swatch }" aria-hidden="true" />
            </button>
            <div v-if="palette" class="annotation-brush-panel" role="group" aria-label="选择画笔颜色">
              <button type="button" class="annotation-automatic-color" :aria-pressed="!picked[author]" @click="pick()">
                <span class="annotation-brush-dot" :style="{ '--brush-color': avatarColors[author].color }" aria-hidden="true" />
                <span>使用头像色</span>
                <Check v-if="!picked[author]" :size="13" aria-hidden="true" />
              </button>
              <div class="annotation-presets">
                <button v-for="preset in presets" :key="preset.color" type="button" :aria-label="preset.label" :title="preset.label"
                  :aria-pressed="picked[author]?.color === preset.color" @click="pick(preset)">
                  <span class="annotation-brush-dot" :style="{ '--brush-color': preset.color }" aria-hidden="true" />
                </button>
              </div>
              <div class="annotation-preview-color-row">
                <input type="range" min="0" max="359" :value="draftHue ?? brush.hue" aria-label="画笔色带"
                  @input="draftHue = Number(($event.target as HTMLInputElement).value)" @change="commitHue" />
                <span class="annotation-brush-dot" :style="{ '--brush-color': swatch }" role="img" aria-label="当前预览色" />
              </div>
            </div>
          </div>
        </div>
      </div>
      <svg ref="canvas" class="annotation-preview-map" :class="{ 'is-drawing': drawing, 'is-erasing': drawing && tool === 'eraser' }"
        viewBox="0 0 760 400" aria-label="共享画面练习区" @pointerdown="start" @pointermove="move" @pointerup="finish"
        @pointercancel="cancel" @lostpointercapture="cancel" @pointerleave="erasingId = undefined">
        <defs>
          <pattern id="annotation-preview-map-grid" width="30" height="30" patternUnits="userSpaceOnUse">
            <path d="M30 0H0V30" fill="none" stroke="#27353a" stroke-width="1" />
          </pattern>
        </defs>
        <rect width="760" height="400" fill="#19272b" />
        <path d="M0 5L215 0 336 118 301 236 148 292 0 240ZM760 121L611 100 560 181 631 221 560 400H760Z" fill="#223b36" />
        <path d="M462 0Q420 96 490 175T386 400" fill="none" stroke="#34515a" stroke-width="46" />
        <rect width="760" height="400" fill="url(#annotation-preview-map-grid)" />
        <path d="M148 286L273 224 382 264 570 141M273 224L254 114 375 78 570 141M382 264L563 317" fill="none"
          stroke="#71847a" stroke-width="2" stroke-dasharray="5 7" />
        <g class="annotation-preview-map-labels">
          <circle cx="148" cy="286" r="6" /><text x="148" y="312">营地</text>
          <circle cx="254" cy="114" r="6" /><text x="254" y="96">林地</text>
          <circle cx="382" cy="264" r="6" /><text x="382" y="291">渡口</text>
          <circle cx="570" cy="141" r="6" /><text x="570" y="121">山口</text>
          <circle cx="563" cy="317" r="6" /><text x="563" y="344">遗迹</text>
        </g>
        <g v-for="stroke in strokes" :key="stroke.id" :class="{ 'is-fading': stroke.mode === 'fade', 'is-erase-target': erasingId === stroke.id }">
          <polyline class="annotation-preview-line" :points="pathPoints(stroke.points)" :stroke="stroke.color" />
          <polyline v-if="drawing && tool === 'eraser' && eligible(stroke)" class="annotation-preview-hit"
            :points="pathPoints(stroke.points)" :data-eraser-hit="stroke.id" />
        </g>
        <g v-if="activeStroke && tip" class="annotation-preview-active">
          <polyline class="annotation-preview-line" :points="pathPoints(activeStroke.points)" :stroke="activeStroke.color" />
          <circle :cx="tip[0]" :cy="tip[1]" r="4.5" :fill="activeStroke.color" />
          <g :transform="`translate(${Math.min(tip[0] + 9, 685)} ${tip[1] < 29 ? tip[1] + 8 : tip[1] - 26})`">
            <rect width="65" height="22" rx="4" />
            <text x="32.5" y="15" :fill="activeStroke.color">{{ names[activeStroke.author] }}</text>
          </g>
        </g>
      </svg>
      <div v-if="layout === 'remote'" class="annotation-preview-remote-footer">Airthead <span>{{ drawing ? '画笔模式' : '键鼠模式预览' }}</span></div>
    </div>
  </section>
</template>

<style scoped>
.annotation-preview { gap: 14px; padding-bottom: 32px; }
.annotation-preview-heading { display: flex; align-items: end; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
.annotation-preview-selectors { display: flex; flex-wrap: wrap; gap: 8px; }
.annotation-preview-window { position: relative; isolation: isolate; display: flex; flex-direction: column; overflow: hidden;
  border: 1px solid var(--border); border-radius: var(--control-radius); background: var(--panel); }
.annotation-preview-toolbar { position: relative; z-index: 2; display: flex; justify-content: space-between; align-items: center; gap: 8px;
  min-height: 42px; padding: 4px 10px; color: var(--muted); font-size: 12px; }
.annotation-preview-toolbar.viewing-actions { position: absolute; inset: auto 0 0; transform: none; opacity: 1; pointer-events: auto; }
.annotation-preview-caption { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.annotation-preview-tools { display: flex; flex-shrink: 0; align-items: center; gap: 4px; }
.annotation-preview-tools :deep(.segmented-control > button) { width: auto; min-height: 22px; height: 22px; padding: 0 6px; font-size: 12px; }
.annotation-preview-tool, .annotation-preview-toolbar .annotation-preview-toggle {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-width: 26px; min-height: 26px;
  padding: 0 6px; font-size: 12px; color: var(--muted); border: 0; background: transparent; }
.annotation-preview-toggle svg { flex: none; }
.is-remote .annotation-preview-toggle { border: 1px solid var(--border); white-space: nowrap; }
.annotation-preview-tool[aria-pressed=true], .annotation-preview-toggle[aria-pressed=true] { color: var(--accent); background: var(--panel-soft); }
.annotation-preview-tool:hover:not(:disabled), .annotation-preview-toggle:hover { background: var(--panel-soft); color: var(--text); }
.viewing-actions .annotation-brush-panel button { height: auto; }
.annotation-preview-toolbar .annotation-presets button { min-height: 25px; }
.annotation-brush { --annotation-panel-height: calc(100dvh - 120px); }
.annotation-preview-color-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 0 4px; }
.annotation-preview-color-row input {
  --annotation-hue-gradient: linear-gradient(90deg, hsl(0 80% 66%), hsl(60 80% 66%), hsl(120 80% 66%), hsl(180 80% 66%), hsl(240 80% 66%), hsl(300 80% 66%), hsl(360 80% 66%));
  width: 100%; height: 25px; padding: 0; margin: 0; appearance: none; border: 0; background: transparent; cursor: pointer; touch-action: none;
}
.annotation-preview-color-row input::-webkit-slider-runnable-track { height: 12px; border-radius: 4px;
  background: var(--annotation-hue-gradient); }
.annotation-preview-color-row input::-webkit-slider-thumb { appearance: none; width: 12px; height: 12px; border: 2px solid var(--text);
  border-radius: 50%; box-shadow: 0 0 0 1px var(--background); background: var(--panel); }
.annotation-preview-color-row input::-moz-range-track { height: 12px; border-radius: 4px;
  background: var(--annotation-hue-gradient); }
.annotation-preview-color-row input::-moz-range-thumb { width: 8px; height: 8px; border: 2px solid var(--text); border-radius: 50%; background: var(--panel); }
.annotation-preview-color-row .annotation-brush-dot { width: 15px; height: 15px; }
.annotation-preview-clear { position: relative; }
.annotation-preview-confirm { bottom: calc(100% + 9px); top: auto; gap: 8px; }
.is-remote .annotation-preview-confirm { bottom: auto; top: calc(100% + 9px); }
.annotation-preview-confirm > div { display: flex; justify-content: end; gap: 6px; }
.annotation-preview-confirm button { width: auto; padding: 1px 6px; color: var(--text); font-size: 12px; }
.annotation-preview-map { display: block; width: 100%; height: auto; min-height: 200px; max-height: 510px; background: #10191d; user-select: none; }
.annotation-preview-map.is-drawing { cursor: crosshair; touch-action: none; }
.annotation-preview-map.is-erasing { cursor: cell; }
.annotation-preview-map-labels { pointer-events: none; }
.annotation-preview-map-labels circle { fill: #9ca89b; stroke: #344b49; stroke-width: 3; }
.annotation-preview-map-labels text { fill: #becbc2; font: 13px system-ui, sans-serif; text-anchor: middle; }
.annotation-preview-map :is(.annotation-preview-line, .annotation-preview-hit) {
  fill: none; vector-effect: non-scaling-stroke; stroke-linecap: round; stroke-linejoin: round; }
.annotation-preview-line { stroke-width: 3; pointer-events: none; filter: drop-shadow(0 1px 1px #10151a); }
.annotation-preview-hit { stroke: transparent; stroke-width: 22; pointer-events: stroke; }
.is-erase-target .annotation-preview-line { opacity: .4; }
.annotation-preview-active { pointer-events: none; }
.annotation-preview-active rect { fill: var(--media-toolbar-tint); }
.annotation-preview-active text { text-anchor: middle; font: 12px system-ui, sans-serif; }
.annotation-preview-remote-footer { display: flex; justify-content: space-between; align-items: center; padding: 8px 10px;
  min-height: 34px; font-size: 12px; border-top: 1px solid var(--border); }
.annotation-preview-remote-footer span { color: var(--muted); }
.annotation-preview-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.is-fading { animation: preview-annotation-fade 5s linear both; }
@keyframes preview-annotation-fade { 0%, 80% { opacity: 1; } 100% { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .is-fading { animation: none; } }
</style>
