<script setup lang="ts">
import { annotationPath, type StrokePoint, type StrokeStyle } from '../rtc/annotationGeometry';

const examples: { label: string; strokes: StrokePoint[][] }[] = [
  { label: '圆', strokes: [[
    [48, 12], [54, 12], [59, 14], [64, 17], [68, 22], [69, 28], [71, 34], [69, 39], [68, 45],
    [63, 49], [60, 53], [53, 55], [48, 54], [42, 56], [36, 53], [33, 50], [28, 46],
    [26, 40], [25, 35], [26, 29], [28, 24], [30, 19], [35, 16], [41, 13], [48, 12],
  ]] },
  { label: '箭头', strokes: [
    [[14, 43], [22, 41], [29, 41], [37, 38], [45, 37], [53, 37], [59, 34], [67, 34], [80, 31]],
    [[60, 18], [64, 20], [70, 25], [74, 27], [80, 31], [74, 35], [69, 41], [64, 44], [60, 49]],
  ] },
  { label: '小字', strokes: [
    [[30, 21], [30, 26], [31, 31], [30, 36], [31, 42], [29, 45], [25, 45], [22, 42]],
    [[22, 28], [21, 33], [18, 36], [17, 40]], [[38, 27], [39, 31], [42, 35], [44, 39]],
    [[57, 31], [57, 35], [55, 38], [54, 41]], [[62, 28], [61, 34], [63, 39], [66, 43], [71, 44], [76, 43], [78, 39]],
    [[69, 22], [71, 26], [73, 29]], [[80, 27], [82, 30], [85, 35]],
  ] },
];
const styles: { id: StrokeStyle; label: string }[] = [
  { id: 'original', label: '原版' }, { id: 'smooth', label: '轻度平滑' },
];
const groups = styles.map(style => ({
  ...style,
  samples: examples.map(example => ({
    label: example.label,
    paths: example.strokes.map(stroke => annotationPath(stroke, style.id)),
  })),
}));
</script>

<template>
  <section class="annotation-stroke-comparison" aria-label="同轨迹对照">
    <h3>同轨迹对照</h3>
    <div class="annotation-stroke-pair">
      <div v-for="group in groups" :key="group.id" class="annotation-stroke-example" :data-stroke-style="group.id">
        <h4>{{ group.label }}</h4>
        <div class="annotation-stroke-samples">
          <figure v-for="sample in group.samples" :key="sample.label">
            <svg viewBox="0 0 96 68" aria-hidden="true">
              <path v-for="path in sample.paths" :key="path" :d="path" />
            </svg>
            <figcaption>{{ sample.label }}</figcaption>
          </figure>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.annotation-stroke-comparison { display: grid; gap: 8px; grid-column: 1 / -1; min-width: 0; }
.annotation-stroke-comparison h3 { margin: 0; font-size: 14px; font-weight: 600; }
.annotation-stroke-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.annotation-stroke-example { display: grid; gap: 8px; padding: 10px; border: 1px solid var(--border);
  border-radius: var(--control-radius); background: var(--panel); }
.annotation-stroke-example h4 { margin: 0; color: var(--text); font-size: 12px; font-weight: 500; }
.annotation-stroke-samples { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.annotation-stroke-samples figure { margin: 0; text-align: center; }
.annotation-stroke-samples svg { display: block; width: 100%; height: clamp(66px, 8vw, 94px);
  border: 1px solid var(--border); border-radius: var(--control-radius); background: var(--background); }
.annotation-stroke-samples path { fill: none; stroke: #9dcaff; stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; }
.annotation-stroke-samples figcaption { margin-top: 5px; color: var(--muted); font-size: 12px; }
@media (max-width: 600px) { .annotation-stroke-pair { grid-template-columns: minmax(0, 1fr); } }
</style>
