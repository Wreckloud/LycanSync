<script setup lang="ts">
import { ref, watch, watchEffect } from 'vue';

const props = defineProps<{ track?: MediaStreamTrack; context?: AudioContext | null }>();
const surface = ref<HTMLElement>();
const visible = ref(false);
const showBaseline = ref(false);
let baselineFramesLeft = 0;
const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
const bands = Array.from({ length: 21 }, () => ({ height: 0, peak: 0, hold: 0 }));

watch(surface, (element, _, onCleanup) => {
  if (!element) return;
  let inView = false;
  const refresh = () => { visible.value = inView && !document.hidden && !motion.matches; };
  const observer = new IntersectionObserver(entries => { inView = entries[0].isIntersecting; refresh(); });
  observer.observe(element);
  document.addEventListener('visibilitychange', refresh);
  motion.addEventListener('change', refresh);
  onCleanup(() => {
    observer.disconnect();
    document.removeEventListener('visibilitychange', refresh);
    motion.removeEventListener('change', refresh);
    visible.value = false;
  });
}, { flush: 'post' });

watchEffect(onCleanup => {
  const element = surface.value;
  if (!element) return;
  const bars = Array.from(element.children) as HTMLElement[];
  if (!visible.value) {
    bands.forEach((band, i) => {
      band.height = band.peak = band.hold = 0;
      bars[i].style.removeProperty('--level');
      bars[i].style.removeProperty('--peak');
    });
    baselineFramesLeft = 0;
    showBaseline.value = false;
    return;
  }

  const { context, track } = props;
  const targets = new Uint8Array(bands.length);
  let sample: (() => void) | undefined;
  if (track && context && context.state !== 'closed') {
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    analyser.minDecibels = -78;
    analyser.maxDecibels = -18;
    analyser.smoothingTimeConstant = .4;
    const input = context.createMediaStreamSource(new MediaStream([track]));
    input.connect(analyser);
    onCleanup(() => { input.disconnect(); analyser.disconnect(); });
    const bins = new Uint8Array(analyser.frequencyBinCount);
    const edges = Array.from({ length: bands.length + 1 }, (_, i) =>
      Math.min(bins.length, Math.round(65 * (16000 / 65) ** (i / bands.length) * analyser.fftSize / context.sampleRate)));
    sample = () => {
      analyser.getByteFrequencyData(bins);
      for (let i = 0; i < targets.length; i++) {
        let level = 0;
        for (let bin = edges[i]; bin < Math.max(edges[i] + 1, edges[i + 1]); bin++) level = Math.max(level, bins[bin] ?? 0);
        // 弱频段压低一些，让同一帧的强弱差更清楚。
        targets[i] = Math.round((level / 255) ** 1.5 * 82);
      }
    };
  }

  // 停止分享后不再读取声音，已有峰值继续落到底部。
  function draw() {
    sample?.();
    const sounding = targets.some(level => level > 0);
    let remaining = false;
    bands.forEach((band, i) => {
      const height = sounding ? targets[i] + 4 : 0;
      // 柱体的 4px 底座不托高峰值，无能量频段与整路静音落在同一底线。
      const peakHeight = targets[i] > 0 ? height : 0;
      const previousPeak = band.peak;
      if (peakHeight > 0 && peakHeight >= band.peak) { band.peak = peakHeight; band.hold = 3; }
      else if (band.hold > 0) band.hold--;
      else band.peak = Math.max(peakHeight, band.peak - 5);
      if (height !== band.height) bars[i].style.setProperty('--level', height + 'px');
      if (band.peak !== previousPeak) bars[i].style.setProperty('--peak', band.peak + 'px');
      band.height = height;
      remaining ||= band.peak > 0;
    });
    // 分享期间的静音保留峰值底线。结束时最后一条峰值落下后再停留 320 ms。
    const show = remaining || baselineFramesLeft > 0 || !!sample;
    baselineFramesLeft = remaining ? 4 : Math.max(0, baselineFramesLeft - 1);
    showBaseline.value = show;
    return show;
  }

  if (draw() || sample) {
    const timer = window.setInterval(() => {
      if (!draw() && !sample) window.clearInterval(timer);
    }, 80);
    onCleanup(() => window.clearInterval(timer));
  }
}, { flush: 'post' });
</script>

<template>
  <div v-if="(track && context) || showBaseline" ref="surface" class="spectrum" :class="{ 'has-baseline': showBaseline, 'peaks-only': !track }" aria-hidden="true"><i v-for="i in bands.length" :key="i" /></div>
</template>

<style scoped>
.spectrum { position: absolute; inset: 0 5px; display: grid; grid-template-columns: repeat(21, minmax(0, 8px)); align-items: end; justify-content: center; gap: 2px; overflow: hidden; opacity: .3; pointer-events: none; }
:global(.participant-media:has(.spectrum) .large-avatar) { z-index: 1; }
.spectrum i { position: relative; height: var(--level, 0px); background: var(--muted); }
.spectrum.peaks-only i { height: 0; }
.spectrum.has-baseline i::after { content: ''; position: absolute; inset-inline: 0; bottom: max(0px, calc(var(--peak, 0px) - 2px)); height: 2px; background: var(--text); }
</style>
