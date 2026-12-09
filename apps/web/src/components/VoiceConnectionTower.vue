<script setup lang="ts">
import { ref, watch } from 'vue';

const props = defineProps<{ status: 'idle' | 'joining' | 'connected' | 'reconnecting' | 'leaving' }>();
const tower = ref<SVGSVGElement>();
const inner = ref<SVGGElement>();
const outer = ref<SVGGElement>();

watch(() => props.status, (status, previous, onCleanup) => {
  if (status !== 'connected' || previous !== 'joining') return;
  const svg = tower.value;
  const view = svg?.ownerDocument.defaultView;
  if (!svg || !view?.matchMedia('(prefers-reduced-motion: no-preference)').matches) return;

  // 在样式切到已连接之前接住当前帧，状态文字无需等待动效。
  const style = view.getComputedStyle(svg);
  const timing = { duration: 220, easing: 'ease-out', fill: 'backwards' } as const;
  const animations = [svg.animate({ color: [style.color, style.getPropertyValue('--good').trim()] }, timing)];
  for (const wave of [inner.value, outer.value]) {
    if (wave) animations.push(wave.animate({ opacity: [view.getComputedStyle(wave).opacity, '1'] }, timing));
  }
  onCleanup(() => animations.forEach(animation => animation.cancel()));
});
</script>

<template>
  <svg ref="tower" class="voice-connection-tower" :data-status="status" width="17" height="17"
    viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true">
    <g ref="outer" class="outer-wave">
      <path d="M4.9 16.1C1 12.2 1 5.8 4.9 1.9" /><path d="M19.1 1.9a9.96 9.96 0 0 1 0 14.1" />
    </g>
    <g ref="inner" class="inner-wave">
      <path d="M7.8 4.7a6.14 6.14 0 0 0-.8 7.5" /><path d="M16.2 4.8c2 2 2.26 5.11.8 7.47" />
    </g>
    <circle cx="12" cy="9" r="2" />
    <path d="M9.5 18h5" /><path d="m8 22 4-11 4 11" />
  </svg>
</template>

<style scoped>
.voice-connection-tower { color: var(--muted); }
.voice-connection-tower[data-status="connected"] { color: var(--good); }
@media (prefers-reduced-motion: no-preference) {
  [data-status="joining"] .inner-wave { animation: voice-tower-inner 1.65s ease-in-out infinite; }
  [data-status="joining"] .outer-wave { animation: voice-tower-outer 1.65s ease-in-out infinite; }
}
@keyframes voice-tower-inner {
  0%, 8%, 100% { opacity: .25; }
  25%, 75% { opacity: 1; }
}
@keyframes voice-tower-outer {
  0%, 33%, 100% { opacity: .25; }
  52%, 75% { opacity: 1; }
}
</style>
