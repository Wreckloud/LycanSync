<script setup lang="ts">
import { onMounted, onScopeDispose, ref, watch } from 'vue';
import { LayoutGrid, Maximize, Minimize, Scan, Volume2, VolumeX, X } from '@lucide/vue';
import { androidVoice, type AndroidVoiceMember } from '../androidChat';
import IconButton from './IconButton.vue';

const props = defineProps<{
  groupId: string;
  screens: AndroidVoiceMember[];
  focus?: AndroidVoiceMember;
  grid: boolean;
  full: boolean;
  blocked: boolean;
  covered: boolean;
  name: (identity: string, fallback: string) => string;
}>();
const emit = defineEmits<{ select: [screen: string]; grid: []; full: []; close: [] }>();
const muted = defineModel<boolean>('muted', { required: true });
const stage = ref<HTMLElement>();
let resize: ResizeObserver | undefined;
let overlays: MutationObserver | undefined;
let frame = 0;
let previous = '';

// 原生视频位于 WebView 上方，只交付可见矩形，不把工具栏和弹窗盖住。
function align() {
  frame = 0;
  // 抽屉临时挡住原生图层，保留所选共享。设置、后台与退房仍停止接收。
  const visible = !props.blocked && !document.hidden
    && (props.covered || !document.querySelector('dialog[open], [role="dialog"]:not([inert])'));
  const targets = [];
  if (visible && stage.value) {
    for (const tile of stage.value.querySelectorAll<HTMLElement>('[data-screen]')) {
      const { left, top, right, bottom, height, width } = tile.getBoundingClientRect();
      if (height < 1 || width < 1 || (!props.covered && !tile.contains(document.elementFromPoint(left + width / 2, top + height / 2)))) continue;
      targets.push([tile.dataset.screen, Math.max(0, left / innerWidth), Math.max(0, top / innerHeight),
        Math.min(1, right / innerWidth), Math.min(1, bottom / innerHeight)]);
    }
  }
  const layout = JSON.stringify(targets);
  const audio = !muted.value && props.focus?.audio ? props.focus.screen ?? '' : '';
  const state = layout + audio + (props.covered ? ':covered' : ':visible');
  if (previous === state) return;
  previous = state;
  androidVoice?.watch(props.groupId, layout, audio, props.covered);
}
function schedule() {
  if (!frame) frame = requestAnimationFrame(align);
}
function resume() {
  previous = '';
  schedule();
}
watch(() => [props.screens, props.grid, props.full, props.blocked, props.covered, props.focus, muted.value], schedule, { flush: 'post' });
watch(() => props.full, full => androidVoice?.fullscreen(full));
onMounted(() => {
  resize = new ResizeObserver(schedule);
  resize.observe(stage.value!);
  overlays = new MutationObserver(schedule);
  overlays.observe(document.body, { childList: true, subtree: true, attributeFilter: ['open', 'inert'] });
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('lycan:resume', resume);
  window.addEventListener('resize', schedule);
  schedule();
});
onScopeDispose(() => {
  resize?.disconnect();
  overlays?.disconnect();
  document.removeEventListener('visibilitychange', resume);
  window.removeEventListener('lycan:resume', resume);
  window.removeEventListener('resize', schedule);
  cancelAnimationFrame(frame);
  androidVoice?.watch(props.groupId, '[]', '', false);
  if (props.full) androidVoice?.fullscreen(false);
});
</script>

<template>
  <Teleport to="body" :disabled="!full">
    <section class="screen-stage" :class="{ fullscreen: full }" aria-label="观看共享画面">
      <header>
        <strong>{{ grid ? '网格' : '' }}{{ focus && (!grid || focus.audio && !muted) ? (grid ? ' · ' : '') + name(focus.identity, focus.name) : '' }}</strong>
        <IconButton v-if="grid || screens.length > 1" :label="grid ? '返回聚焦' : '网格观看'" @click="emit('grid')">
          <Scan v-if="grid" :size="17" /><LayoutGrid v-else :size="17" />
        </IconButton>
        <IconButton v-if="focus?.audio" :label="muted ? '打开共享声音' : '关闭共享声音'" @click="muted = !muted">
          <VolumeX v-if="muted" :size="18" /><Volume2 v-else :size="18" />
        </IconButton>
        <IconButton :label="full ? '退出全屏' : '全屏观看'" @click="emit('full')">
          <Minimize v-if="full" :size="17" /><Maximize v-else :size="17" />
        </IconButton>
        <IconButton label="停止观看" @click="emit('close')"><X :size="18" /></IconButton>
      </header>
      <div ref="stage" class="screen-tiles" :style="{ '--columns': grid ? Math.ceil(Math.sqrt(screens.length)) : 1 }">
        <button v-for="person in grid ? screens : focus ? [focus] : []" :key="person.screen"
          type="button" class="screen-tile" :data-screen="person.screen"
          :aria-label="'聚焦' + name(person.identity, person.name)" @click="person.screen && emit('select', person.screen)">
          {{ name(person.identity, person.name) }} · 等待画面
        </button>
      </div>
    </section>
  </Teleport>
</template>

<style scoped>
.screen-stage { display: flex; flex-direction: column; height: 100%; background: #050608; }
.fullscreen { position: fixed; inset: 0; z-index: 15; }
header { display: flex; align-items: center; background: var(--panel-sidebar); padding-inline: 14px 6px; }
header strong { flex: 1; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.icon-button { width: 44px; height: 44px; background: transparent; border: 0; }
.screen-tiles { display: grid; flex: 1; min-height: 0; gap: 2px; grid-template-columns: repeat(var(--columns), minmax(0,1fr)); grid-auto-rows: minmax(0,1fr); }
.screen-tile { min-width: 0; overflow: hidden; padding: 0; border: 0; background: #080c11; color: var(--muted); font-size: 13px; }
</style>
