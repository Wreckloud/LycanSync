<script setup lang="ts">
import { onMounted, onScopeDispose, ref, watch } from 'vue';
import { Download, Hd, ZoomIn, ZoomOut } from '@lucide/vue';
import AppProgress from './AppProgress.vue';
import { useLoadingHint } from './useLoadingHint';
import type PhotoSwipe from 'photoswipe';
import 'photoswipe/style.css';

const props = defineProps<{
  source: string; title: string; downloadable?: boolean;
  thumbnailOf?: { width?: number; height?: number };
  originalLabel?: string; original?: { url: string; width: number; height: number };
  percent?: number; originalFailed?: boolean;
}>();
const emit = defineEmits<{ presented: []; close: []; download: []; originalRequest: []; error: [] }>();
const host = ref<HTMLElement | null>(null);
let viewer: PhotoSwipe | undefined;
let disposed = false;
const image = new Image();
const loadingHint = useLoadingHint(() => props.percent !== undefined);
let duration = 0;
function zoom(factor: number) {
  const slide = viewer?.currSlide;
  if (slide) viewer!.zoomTo(Math.max(slide.zoomLevels.min, Math.min(slide.zoomLevels.max, slide.currZoomLevel * factor)), undefined, duration);
}
function requestOriginal() {
  // 加载时按钮会移除，把焦点留在查看器内，让 Esc 仍可关闭。
  viewer?.element?.focus({ preventScroll: true });
  emit('originalRequest');
}
watch(() => props.original, original => {
  const content = viewer?.currSlide?.content;
  if (!original || !(content?.element instanceof HTMLImageElement)) return;
  // 原图已解码，只换图源。重建幻灯片会丢失正在进行的缩放和拖动。
  content.data.src = original.url;
  content.element.src = original.url;
});

onMounted(async () => {
  try {
    image.src = props.source;
    const [module] = await Promise.all([import('photoswipe'), image.decode()]);
    if (disposed || !host.value) return;
    const dimensions = props.original ?? props.thumbnailOf;
    const knownSize = dimensions?.width && dimensions.height
      ? { width: dimensions.width, height: dimensions.height } : undefined;
    const { width, height } = knownSize ?? { width: image.naturalWidth, height: image.naturalHeight };
    // 文件消息可能缺少尺寸。只有触及服务端缩略图边界时才按比例铺到可用区域。
    const fitThumbnail = props.thumbnailOf && !knownSize && (width >= 420 || height >= 340);
    duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 180;
    viewer = new module.default({
      dataSource: [{ src: props.original?.url ?? props.source, width, height, alt: props.title }],
      appendToEl: host.value, mainClass: 'chat-photo-viewer',
      wheelToZoom: true,
      initialZoomLevel: zoom => fitThumbnail && zoom.panAreaSize
        ? Math.min(zoom.panAreaSize.x / width, zoom.panAreaSize.y / height) : zoom.fit,
      secondaryZoomLevel: zoom => fitThumbnail && zoom.initial >= 1 ? zoom.initial * 2 : 1,
      maxZoomLevel: zoom => Math.max(1, zoom.initial) * 5,
      paddingFn: viewport => ({ top: viewport.x < 1000 ? 100 : 64, bottom: 76,
        left: Math.min(72, viewport.x * 0.06), right: Math.min(72, viewport.x * 0.06) }),
      allowPanToNext: false,
      counter: false, arrowPrev: false, arrowNext: false, zoom: false,
      closeTitle: '关闭图片', showHideAnimationType: 'none',
      showAnimationDuration: duration, hideAnimationDuration: duration,
      trapFocus: false, returnFocus: false, escKey: false,
      imageClickAction: false, doubleTapAction: 'zoom',
    });
    viewer.on('destroy', () => { if (!disposed) emit('close'); });
    viewer.on('bindEvents', () => viewer?.element?.focus({ preventScroll: true }));
    viewer.init();
    emit('presented');
  } catch { if (!disposed) emit('error'); }
});
onScopeDispose(() => { disposed = true; viewer?.destroy(); image.removeAttribute('src'); });
</script>

<template>
  <div ref="host" class="chat-image-surface" />
  <div class="chat-photo-tools" role="group" aria-label="图片工具">
    <button type="button" aria-label="缩小图片" title="缩小图片" @click="zoom(1 / 1.5)"><ZoomOut :size="22" /></button>
    <button type="button" aria-label="放大图片" title="放大图片" @click="zoom(1.5)"><ZoomIn :size="22" /></button>
    <button v-if="originalFailed" type="button" class="chat-photo-retry" @click="requestOriginal">原图加载失败，重试</button>
    <button v-else-if="originalLabel && !original && percent === undefined" type="button" :aria-label="originalLabel" :title="originalLabel"
      @click="requestOriginal"><Hd :size="20" /></button>
    <button v-if="downloadable !== false" type="button" aria-label="下载图片" title="下载图片" @click="emit('download')"><Download :size="20" /></button>
    <div v-if="percent !== undefined && (originalLabel || loadingHint)" class="chat-photo-progress">
      <span>正在加载原图</span><span>{{ percent }}%</span>
      <AppProgress :percent="percent" label="原图加载进度" />
    </div>
  </div>
</template>

<style>
/* 外层 dialog-backdrop 已经压暗聊天背景。 */
.chat-photo-viewer { position: absolute; inset: 0; z-index: 1; --pswp-bg: transparent; --pswp-icon-color: #e1e6eb; }
.chat-photo-viewer .pswp__item { clip-path: inset(64px min(72px, 6vw) 76px round 8px); }
.chat-photo-viewer .pswp__img { cursor: pointer !important; object-fit: contain; }
.chat-photo-viewer .pswp__top-bar { padding: calc(var(--titlebar-height) + 8px) 12px 0; }
.chat-photo-viewer .pswp__button { display: grid; place-items: center; width: 42px; height: 42px; margin: 0; border-radius: 50%; background: #171c22ed; color: #e1e6eb; box-shadow: 0 0 0 1px #ffffff1f; }
.chat-photo-viewer .pswp__button--close .pswp__icn { width: 28px; height: 28px; top: 7px; left: 7px; }
.chat-photo-tools { position: absolute; z-index: 2; bottom: 20px; left: 50%; transform: translateX(-50%); display: flex; border-radius: 8px; background: #171c22ed; color: #e1e6eb; box-shadow: 0 0 0 1px #ffffff1f, 0 4px 16px #0003; }
.chat-photo-tools button { display: grid; place-items: center; width: 42px; height: 42px; border: 0; border-radius: 0; padding: 0; background: transparent; color: inherit; cursor: pointer; }
.chat-photo-tools svg { stroke-width: 1.6; }
.chat-photo-tools button:first-of-type { border-radius: 8px 0 0 8px; }
.chat-photo-tools button:last-of-type { border-radius: 0 8px 8px 0; }
.chat-photo-tools button:hover, .chat-photo-viewer .pswp__button:hover { background: #252e39ee; }
.chat-photo-tools .chat-photo-retry { width: auto; padding: 0 10px; color: var(--link); font-size: 13px; white-space: nowrap; }
.chat-photo-progress { position: absolute; bottom: calc(100% + 8px); left: 50%; transform: translateX(-50%); padding: 8px 12px; border-radius: 6px; background: #171c22ed; font-size: 12px;
  width: 156px; box-sizing: border-box; display: grid; grid-template-columns: 1fr auto; gap: 5px; font-variant-numeric: tabular-nums; }
.chat-photo-progress .app-progress { grid-column: 1 / -1; }
@media (width < 1000px) {
  .chat-photo-viewer .pswp__item { clip-path: inset(100px 6vw 76px round 8px); }
}
</style>
