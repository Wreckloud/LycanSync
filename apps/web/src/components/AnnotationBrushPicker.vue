<script setup lang="ts">
import { computed, inject, ref, useId, watch } from 'vue';
import { Check, Pencil } from '@lucide/vue';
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

function changeCustom(event: Event) {
  choose((event.currentTarget as HTMLInputElement).value);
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
      aria-label="画笔颜色" title="画笔颜色" :aria-expanded="open" :aria-controls="open ? panelId : undefined" @click="open = !open">
      <span class="annotation-brush-dot" :style="{ '--brush-color': brush.current.value }" aria-hidden="true"></span>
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
      <label class="annotation-custom-color">
        <span>自定义颜色</span>
        <input type="color" :value="brush.current.value" @change="changeCustom" />
      </label>
    </div>
  </div>
</template>
