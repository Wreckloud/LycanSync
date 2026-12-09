<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import ConnectionSignal from './ConnectionSignal.vue';
import { Track, type Participant, type Room } from 'livekit-client';
import type { MediaDiagnosticsSnapshot } from '../diagnostics/mediaDiagnostics';
import { createRoomLatencySampler, readVideoLayers, type VideoLayerStats } from '../rtc/mediaStats';

const props = defineProps<{ participant: Participant; revision: number; active: boolean; local: boolean;
  compact?: boolean; subject?: string; room?: Room | null; snapshot?: MediaDiagnosticsSnapshot | null }>();
const indicator = ref<HTMLElement | null>(null);
const latency = ref<number>();
const measuredRoomLatency = ref(false);
const picture = ref('');
const hovered = ref(false);
const focused = ref(false);
const detail = computed(() => [
  props.room
    ? latency.value !== undefined ? '到语音服务器的延迟：' + latency.value + ' ms'
      : measuredRoomLatency.value ? '暂未收到新的延迟数据' : '正在测量到语音服务器的延迟'
    : '延迟：' + (latency.value === undefined ? '暂无数据' : latency.value + ' ms'),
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
watch([() => sampling.value ? props.room : undefined, () => {
  void props.revision;
  if (sampling.value && !props.room) return props.participant.getTrackPublication(Track.Source.ScreenShare)?.track;
}], ([room, track], _, cleanup) => {
  latency.value = undefined;
  measuredRoomLatency.value = false;
  picture.value = '';
  if (!room && !track) return;
  const sampleRoomLatency = room && createRoomLatencySampler(room);
  const previous: Parameters<typeof readVideoLayers>[2] = new Map();
  const trackId = track?.mediaStreamTrack?.id;
  let timer: ReturnType<typeof setTimeout>;
  let stopped = false;
  let lastLatencyAt = 0;
  cleanup(() => { stopped = true; clearTimeout(timer); });
  async function sample() {
    try {
      if (sampleRoomLatency) {
        const milliseconds = await sampleRoomLatency();
        if (!stopped && milliseconds !== null) {
          latency.value = Math.round(milliseconds);
          measuredRoomLatency.value = true;
          lastLatencyAt = Date.now();
        }
        return;
      }
      const snapshot = props.snapshot;
      const time = snapshot ? Date.parse(snapshot.time) : 0;
      const stream = Date.now() - time < 4000 && snapshot?.streams.find(item =>
        item.identity === props.participant.identity && (props.local ? item.sessionKey?.startsWith(trackId + ':') : item.sessionKey === trackId));
      let layers: VideoLayerStats[] = [];
      if (stream) layers = stream.layers;
      else {
        const report = await track?.getRTCStatsReport?.();
        if (stopped) return;
        if (report && trackId) layers = readVideoLayers(report, props.local ? 'outbound-rtp' : 'inbound-rtp', previous, trackId);
      }
      if (stopped) return;
      const layer = layers.find(item => (item.bitrateKbps ?? 0) > 0) ?? layers[0];
      const metrics = layer && [layer.size === '未知' ? '' : layer.size, layer.fps == null ? '' : layer.fps + ' fps'].filter(Boolean).join(' · ');
      picture.value = metrics ? '画面：' + metrics : '';
      if (layer?.transportRoundTripMs != null) {
        latency.value = layer.transportRoundTripMs;
        lastLatencyAt = stream ? time : Date.now();
      }
    } catch {
      if (!stopped) picture.value = '';
      // 暂留最近一次有效采样，超过有效期时统一清空。
    } finally {
      if (!stopped) {
        if (Date.now() - lastLatencyAt > 12000) latency.value = undefined;
        timer = setTimeout(sample, 2000);
      }
    }
  }
  void sample();
}, { immediate: true });
</script>

<template>
  <span ref="indicator" class="viewing-connection" @pointerenter="hovered = true" @pointerleave="hovered = false"
    @focusin="focused = true" @focusout="focused = false">
    <ConnectionSignal :quality="quality" :subject="subject ?? (local ? '我的' : '主播')" :detail="detail" />
    <span v-if="!compact" class="latency">{{ latency === undefined ? '- -' : latency + ' ms' }}</span>
  </span>
</template>

<style scoped>
.latency { width: 7ch; font-variant-numeric: tabular-nums; }
</style>
