<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import ConnectionSignal from './ConnectionSignal.vue';
import { Track, type Participant } from 'livekit-client';
import type { MediaDiagnosticsSnapshot } from '../diagnostics/mediaDiagnostics';
import { roomLatency } from '../rtc/roomLatency';
import { readTrackStats, readVideoLayers, type VideoLayerStats } from '../rtc/mediaStats';

const props = defineProps<{ participant: Participant; revision: number; active: boolean; local: boolean;
  compact?: boolean; subject?: string; voiceOnly?: boolean; snapshot?: MediaDiagnosticsSnapshot | null }>();
const indicator = ref<HTMLElement | null>(null);
const latency = computed(() => roomLatency(props.participant));
const picture = ref('');
const hovered = ref(false);
const focused = ref(false);
const detail = computed(() => [
  '延迟：' + (latency.value === undefined ? '暂无数据' : latency.value + ' ms'),
  picture.value,
].filter(Boolean).join('\n'));
const visible = ref(false);
let observer: IntersectionObserver | undefined;
let page: Document | undefined;
let inView = false;
function visibilityChanged() { visible.value = inView && !page?.hidden; }
onMounted(() => {
  const element = indicator.value!;
  page = element.ownerDocument;
  page.addEventListener('visibilitychange', visibilityChanged);
  observer = new page.defaultView!.IntersectionObserver(entries => {
    inView = entries[entries.length - 1]!.isIntersecting;
    visibilityChanged();
  });
  observer.observe(element);
});
onScopeDispose(() => {
  observer?.disconnect();
  page?.removeEventListener('visibilitychange', visibilityChanged);
});
const quality = computed(() => {
  void props.revision;
  return props.participant.connectionQuality;
});
const sampling = computed(() => props.active && visible.value && (!props.compact || hovered.value || focused.value));
watch(() => {
  void props.revision;
  if (sampling.value && !props.voiceOnly) return props.participant.getTrackPublication(Track.Source.ScreenShare)?.track;
}, (track, _, cleanup) => {
  picture.value = '';
  if (!track) return;
  const previous: Parameters<typeof readVideoLayers>[2] = new Map();
  const trackId = track?.mediaStreamTrack?.id;
  let timer: ReturnType<typeof setTimeout>;
  let stopped = false;
  cleanup(() => { stopped = true; clearTimeout(timer); });
  const sample = async () => {
    try {
      const snapshot = props.snapshot;
      const time = snapshot ? Date.parse(snapshot.time) : 0;
      const stream = Date.now() - time < 4000 && snapshot?.streams.find(item =>
        item.identity === props.participant.identity && (props.local ? item.sessionKey?.startsWith(trackId + ':') : item.sessionKey === trackId));
      let layers: VideoLayerStats[] = [];
      if (stream) layers = stream.layers;
      else {
        const report = await readTrackStats(track);
        if (stopped) return;
        if (report && trackId) layers = readVideoLayers(report, props.local ? 'outbound-rtp' : 'inbound-rtp', previous, trackId);
      }
      if (stopped) return;
      const layer = layers.find(item => (item.bitrateKbps ?? 0) > 0) ?? layers[0];
      const metrics = layer && [layer.size === '未知' ? '' : layer.size, layer.fps == null ? '' : layer.fps + ' fps'].filter(Boolean).join(' · ');
      picture.value = metrics ? '画面：' + metrics : '';
    } catch {
      if (!stopped) picture.value = '';
    } finally {
      if (!stopped) timer = setTimeout(sample, 2000);
    }
  };
  void sample();
}, { immediate: true });
</script>

<template>
  <span ref="indicator" class="viewing-connection" @pointerenter="hovered = true" @pointerleave="hovered = false"
    @focusin="focused = true" @focusout="focused = false">
    <ConnectionSignal :quality="quality" :subject="subject ?? (local ? '我的' : '主播')" :detail="detail" :embedded="voiceOnly" />
    <span v-if="!compact" class="latency">{{ latency === undefined ? '- -' : latency + ' ms' }}</span>
  </span>
</template>

<style scoped>
.latency { width: 7ch; font-variant-numeric: tabular-nums; }
</style>
