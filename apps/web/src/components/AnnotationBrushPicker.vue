<script setup lang="ts">
import { computed, inject, ref, useId, watch } from 'vue';
import { ChevronRight, Eraser, MousePointer2, Palette, Pencil, Trash2, Undo2 } from '@lucide/vue';
import {
  ANNOTATION_HUE_LIGHTNESS, ANNOTATION_HUE_SATURATION, ANNOTATION_WIDTHS, annotationColorAtHue, annotationColorHue,
  ANNOTATION_MODES, DEFAULT_ANNOTATION_COLOR, type AnnotationMode,
} from '../rtc/annotationBrush';
import { screenAnnotationsKey } from '../rtc/screenAnnotations';
import ExpandSection from './ExpandSection.vue';
import SegmentedControl from './SegmentedControl.vue';

const props = defineProps<{ owner: string; sid: string; above?: boolean; drawing: boolean }>();
const emit = defineEmits<{ toggle: [] }>();
const annotations = inject(screenAnnotationsKey, undefined);
const brush = annotations?.brush;
const inputs = [{ id: 'brush', label: '画笔' }, { id: 'pointer', label: '鼠标' }] as const;
const swatches = [
  { label: '黄色', color: DEFAULT_ANNOTATION_COLOR }, { label: '红色', color: '#ff737e' },
  { label: '橙色', color: '#ffab63' }, { label: '绿色', color: '#75dda6' },
  { label: '蓝色', color: '#77bcff' }, { label: '紫色', color: '#cf9dff' },
  { label: '白色', color: '#f5f7fa' },
];

const root = ref<HTMLElement>();
const paletteTrigger = ref<HTMLButtonElement>();
const paletteOpen = ref(false);
const customOpen = ref(false);
const draftHue = ref<number>();
const paletteId = useId();
const customColorId = useId();
const menuMotion = computed(() => props.above ? 'surface-panel' : 'group-menu');
const canClear = computed(() => annotations?.canClear(props.owner, props.sid) ?? false);
const canUndo = computed(() => annotations?.canUndo(props.owner, props.sid) ?? false);
const toolIcon = computed(() => brush?.tool.value === 'eraser' ? Eraser : Pencil);
const switchToolIcon = computed(() => brush?.tool.value === 'eraser' ? Pencil : Eraser);
const customColor = computed(() => !!brush?.selected.value && !swatches.some(swatch => swatch.color === brush.selected.value));
const selectedHue = computed(() => annotationColorHue(brush?.current.value ?? DEFAULT_ANNOTATION_COLOR) ?? 0);
const hue = computed(() => draftHue.value ?? selectedHue.value);
const previewColor = computed(() => annotationColorAtHue(hue.value));
const hueTone = `${ANNOTATION_HUE_SATURATION}% ${ANNOTATION_HUE_LIGHTNESS}%`;
const widthIndex = computed(() => ANNOTATION_WIDTHS.indexOf(brush?.width.value ?? 5));

function setPalette(open = false) {
  paletteOpen.value = open;
  customOpen.value = false;
  draftHue.value = undefined;
}

watch(paletteOpen, (visible, _, onCleanup) => {
  if (!visible || !root.value) return;
  const ownerDocument = root.value.ownerDocument;
  const closeOutside = (event: PointerEvent) => {
    if (!event.composedPath().includes(root.value!)) setPalette();
  };
  ownerDocument.addEventListener('pointerdown', closeOutside, true);
  onCleanup(() => ownerDocument.removeEventListener('pointerdown', closeOutside, true));
});
watch(() => props.drawing, (drawing) => { if (!drawing) setPalette(); });

function selectInput(input: typeof inputs[number]['id']) {
  if ((input === 'brush') === props.drawing) return;
  setPalette();
  emit('toggle');
}

function selectMode(mode: AnnotationMode) {
  annotations?.setMode(props.owner, props.sid, mode);
  setPalette();
}

function toggleEraser() {
  if (!brush) return;
  brush.tool.value = brush.tool.value === 'eraser' ? 'brush' : 'eraser';
  setPalette();
}

function choose(color?: string) {
  draftHue.value = undefined;
  brush?.select(color);
}

function commitHue() {
  if (draftHue.value !== undefined) choose(previewColor.value);
}

function setWidth(event: Event) {
  if (!brush) return;
  const width = ANNOTATION_WIDTHS[(event.target as HTMLInputElement).valueAsNumber];
  if (width !== undefined) brush.width.value = width;
}

function clearMarks() {
  setPalette();
  if (canClear.value) annotations?.clear(props.owner, props.sid);
}

function undoMark() {
  setPalette();
  if (canUndo.value) annotations?.undo(props.owner, props.sid);
}

function escape(event: KeyboardEvent) {
  if (!paletteOpen.value) return;
  event.preventDefault();
  event.stopPropagation();
  setPalette();
  paletteTrigger.value?.focus();
}
</script>

<template>
  <div v-if="brush" ref="root" class="annotation-brush" :class="{ 'opens-above': above, 'is-drawing': drawing }" @keydown.esc="escape">
    <button v-if="above" type="button" class="annotation-brush-tool"
      :aria-pressed="drawing" :aria-label="drawing ? '退出绘制' : '开启画笔'" :title="drawing ? '退出绘制 · Esc' : '开启画笔'"
      @click="selectInput(drawing ? 'pointer' : 'brush')">
      <component :is="toolIcon" :size="16" aria-hidden="true" />
    </button>
    <SegmentedControl v-else class="annotation-brush-input" :model-value="drawing ? 'brush' : 'pointer'"
      label="远控输入" :options="inputs" @update:model-value="selectInput">
      <template #default="{ option }">
        <component :is="option.id === 'brush' ? toolIcon : MousePointer2" :size="14" aria-hidden="true" />
        {{ option.label }}
      </template>
    </SegmentedControl>

    <template v-if="drawing">
      <SegmentedControl :model-value="brush.mode.value" label="绘制模式" :options="ANNOTATION_MODES" @update:model-value="selectMode" />
      <button ref="paletteTrigger" type="button" class="annotation-brush-tool" aria-label="画笔颜色" title="画笔颜色"
        :aria-expanded="paletteOpen" :aria-controls="paletteOpen ? paletteId : undefined" @click="setPalette(!paletteOpen)">
        <span class="annotation-brush-swatch" :style="{ '--brush-color': draftHue !== undefined ? previewColor : brush.current.value }" aria-hidden="true">
          <Palette :size="16" />
          <span class="annotation-brush-ink" />
        </span>
      </button>
      <button type="button" class="annotation-brush-tool" :aria-label="brush.tool.value === 'eraser' ? '切换画笔' : '橡皮'"
        :title="brush.tool.value === 'eraser' ? '切回画笔 · 当前左键擦除，右键绘制' : '切换橡皮 · 当前左键绘制，右键擦除'"
        @click="toggleEraser">
        <component :is="switchToolIcon" :size="16" aria-hidden="true" />
      </button>
      <button type="button" class="annotation-brush-tool" aria-label="清屏" title="清空自己的笔迹 · Ctrl+Z 撤销"
        :disabled="!canClear" @click="clearMarks">
        <Trash2 :size="16" aria-hidden="true" />
      </button>
      <button type="button" class="annotation-brush-tool" aria-label="撤销" title="撤销上一步 · Ctrl+Z"
        :disabled="!canUndo" @click="undoMark">
        <Undo2 :size="16" aria-hidden="true" />
      </button>
    </template>

    <Transition :name="menuMotion" @before-leave="($event as HTMLElement).inert = true">
      <div v-if="drawing && paletteOpen" :id="paletteId" class="annotation-brush-panel" role="group" aria-label="画笔粗细和颜色">
        <div class="annotation-brush-width">
          <span class="annotation-brush-width-ring" :data-stop="widthIndex"
            :style="{ '--stop-index': widthIndex, '--stroke-size': `${brush.width.value}px` }" aria-hidden="true" />
          <span v-for="(size, index) in ANNOTATION_WIDTHS" :key="size" class="annotation-brush-width-dot" :class="{ 'is-current': brush.width.value === size }"
            :data-stop="index" :style="{ '--stroke-size': `${size}px`, '--stop-index': index }" aria-hidden="true" />
          <input type="range" min="0" :max="ANNOTATION_WIDTHS.length - 1" step="1" :value="widthIndex" aria-label="画笔粗细"
            :aria-valuetext="`${brush.width.value} 像素`" title="画笔粗细" @input="setWidth" />
        </div>
        <div class="annotation-presets">
          <button type="button" aria-label="头像色" title="头像色" :aria-pressed="draftHue === undefined && !brush.selected.value" @click="choose()">
            <span class="annotation-brush-dot" :style="{ '--brush-color': brush.avatarColor.value }" aria-hidden="true" />
          </button>
          <button v-for="swatch in swatches" :key="swatch.color" type="button" :aria-label="swatch.label" :title="swatch.label"
            :aria-pressed="draftHue === undefined && brush.selected.value === swatch.color" @click="choose(swatch.color)">
            <span class="annotation-brush-dot" :style="{ '--brush-color': swatch.color }" aria-hidden="true" />
          </button>
        </div>
        <button type="button" class="annotation-brush-custom" :aria-expanded="customOpen" :aria-controls="customColorId"
          @click="customOpen = !customOpen; draftHue = undefined">
          <span>自定义颜色</span>
          <span v-if="customColor && !customOpen" class="annotation-brush-dot" :style="{ '--brush-color': brush.current.value }" aria-hidden="true" />
          <ChevronRight :size="13" aria-hidden="true" />
        </button>
        <ExpandSection :open="customOpen" :id="customColorId">
          <div class="annotation-brush-hue" :style="{ '--brush-color': previewColor, '--hue-tone': hueTone }">
            <input type="range" min="0" max="359" :value="hue" aria-label="画笔色带"
              @input="draftHue = ($event.target as HTMLInputElement).valueAsNumber" @change="commitHue" @pointercancel="draftHue = undefined" />
            <span class="annotation-brush-dot" role="img" aria-label="当前预览色" />
          </div>
        </ExpandSection>
      </div>
    </Transition>
  </div>
</template>
