<script setup lang="ts">
import { computed, inject, ref, useId, watch } from 'vue';
import { Check, Pencil } from '@lucide/vue';
import RadialColorPicker from '@radial-color-picker/vue-color-picker';
import { DEFAULT_ANNOTATION_COLOR } from '../rtc/annotationBrush';
import { screenAnnotationsKey } from '../rtc/screenAnnotations';

const props = defineProps<{ above?: boolean; drawing: boolean }>();
const emit = defineEmits<{ toggle: [] }>();
const brush = inject(screenAnnotationsKey, undefined)?.brush;
const toggleLabel = computed(() => props.drawing ? (props.above ? '退出画笔' : '返回键鼠') : '画笔');
const swatches = [
  { label: '黄色', color: '#fff0a3' },
  { label: '红色', color: '#ff737e' },
  { label: '橙色', color: '#ffab63' },
  { label: '绿色', color: '#75dda6' },
  { label: '蓝色', color: '#77bcff' },
  { label: '紫色', color: '#cf9dff' },
];
const panelId = useId();
const root = ref<HTMLElement>();
const trigger = ref<HTMLButtonElement>();
const open = ref(false);
const draftHue = ref<number>();
const wheelSaturation = 80;
const wheelLightness = 66;
const avatarColor = computed(() => brush?.avatarColor.value ?? DEFAULT_ANNOTATION_COLOR);
const hue = computed(() => draftHue.value ?? hueOf(avatarColor.value));
const previewColor = computed(() => draftHue.value === undefined ? avatarColor.value : colorAtHue(draftHue.value));
const keyboardSelection = ref(false);

function togglePalette() {
  draftHue.value = undefined;
  keyboardSelection.value = false;
  open.value = !open.value;
}

watch(open, (visible, _, onCleanup) => {
  if (!visible || !root.value) return;
  const owner = root.value.ownerDocument;
  const closeOutside = (event: PointerEvent) => {
    if (!event.composedPath().includes(root.value!)) open.value = false;
  };
  owner.addEventListener('pointerdown', closeOutside, true);
  onCleanup(() => owner.removeEventListener('pointerdown', closeOutside, true));
});

function choose(color?: string) {
  brush?.select(color);
  open.value = false;
  trigger.value?.focus();
}

function hueOf(color: string) {
  const red = parseInt(color.slice(1, 3), 16);
  const green = parseInt(color.slice(3, 5), 16);
  const blue = parseInt(color.slice(5, 7), 16);
  const brightest = Math.max(red, green, blue);
  const range = brightest - Math.min(red, green, blue);
  if (!range) return 0;
  const sector = brightest === red ? (green - blue) / range
    : brightest === green ? 2 + (blue - red) / range : 4 + (red - green) / range;
  return (Math.round(sector * 60) + 360) % 360;
}

function colorAtHue(angle: number) {
  const lightness = wheelLightness / 100;
  const chroma = (wheelSaturation / 100) * Math.min(lightness, 1 - lightness);
  return '#' + [0, 8, 4].map((offset) => {
    const sector = (offset + angle / 30) % 12;
    const channel = lightness - chroma * Math.max(-1, Math.min(sector - 3, 9 - sector, 1));
    return Math.round(channel * 255).toString(16).padStart(2, '0');
  }).join('');
}

function commitWheel() {
  if (open.value) choose(draftHue.value === undefined ? undefined : previewColor.value);
}

function escape(event: KeyboardEvent) {
  if (!open.value) return;
  event.preventDefault();
  event.stopPropagation();
  open.value = false;
  trigger.value?.focus();
}
</script>

<template>
  <div v-if="brush" ref="root" class="annotation-brush" :class="{ 'opens-above': above }" @keydown.esc="escape">
    <button type="button" class="annotation-brush-toggle" :class="{ 'viewer-action is-labeled': !above, 'is-active': drawing }"
      :aria-pressed="drawing" :aria-label="toggleLabel" :title="drawing ? toggleLabel + ' · Esc' : toggleLabel"
      @click="open = false; emit('toggle')">
      <Pencil :size="15" aria-hidden="true" /><template v-if="!above">{{ toggleLabel }}</template>
    </button>
    <button ref="trigger" type="button" class="annotation-brush-trigger"
      aria-label="画笔颜色" title="画笔颜色" :aria-expanded="open" :aria-controls="open ? panelId : undefined" @click="togglePalette">
      <span class="annotation-brush-dot" :style="{ '--brush-color': open && draftHue !== undefined ? previewColor : brush.current.value }" aria-hidden="true"></span>
    </button>
    <div v-if="open" :id="panelId" class="annotation-brush-panel" role="group" aria-label="选择画笔颜色">
      <button type="button" class="annotation-automatic-color" :aria-pressed="!brush.selected.value" @click="choose()">
        <span class="annotation-brush-dot" :style="{ '--brush-color': brush.avatarColor.value }" aria-hidden="true"></span>
        <span>使用头像色</span>
        <Check v-if="!brush.selected.value" :size="13" aria-hidden="true" />
      </button>
      <div class="annotation-presets">
        <button v-for="swatch in swatches" :key="swatch.color" type="button" :aria-label="swatch.label" :title="swatch.label"
          :aria-pressed="brush.selected.value === swatch.color" @click="choose(swatch.color)">
          <span class="annotation-brush-dot" :style="{ '--brush-color': swatch.color }" aria-hidden="true"></span>
        </button>
      </div>
      <RadialColorPicker class="annotation-color-wheel" variant="persistent" :step="5" :hue="hue"
        :saturation="wheelSaturation" :luminosity="wheelLightness" aria-label="画笔色环" aria-roledescription="色相滑块"
        :aria-valuetext="draftHue === undefined ? '头像色' : `色相 ${Math.round(hue)} 度`" aria-label-color-well="当前画笔颜色"
        :style="{ '--brush-preview': previewColor, '--brush-wheel-tone': `${wheelSaturation}% ${wheelLightness}%` }"
        @input="draftHue = $event" @change="!keyboardSelection && commitWheel()" @select="commitWheel"
        @keydown.capture="keyboardSelection = true" @pointerdown.capture="keyboardSelection = false" />
    </div>
  </div>
</template>
