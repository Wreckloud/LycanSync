<script setup lang="ts">
import { computed, inject, onMounted, onScopeDispose, ref, watch } from 'vue';
import { chatMediaFrameStyle, CHAT_IMAGE_CACHE_LIMIT, CHAT_STICKER_SIZE } from '../chat/chatMedia';
import { ACCOUNT_CACHE } from '../cache/localCache';
import { Download } from '@lucide/vue';
import ChatMediaProgress from './ChatMediaProgress.vue';
import { fetchAttachment, fetchChatThumbnail, fetchFilePreview } from '../chat/chatApi';
import { ApiRequestError } from '../auth/authApi';

declare const __CHAT_STICKER_DIGESTS__: Record<string, string[] | undefined>;

const props = defineProps<{ groupId: string; attachmentId: string; width: number; height: number; byteSize: number; alt: string; fileContentType?: string }>();
const emit = defineEmits<{ preview: [blob: Blob, thumbnail?: boolean]; unpreviewable: [] }>();
const cache = inject(ACCOUNT_CACHE, null);
const frame = ref<HTMLElement | null>(null);
const source = ref('');
const thumbnail = ref(false);
const sticker = ref(false);
const error = ref('');
const loaded = ref<number | null>(null);
const stickerDigests = computed(() => props.fileContentType ? undefined
  : __CHAT_STICKER_DIGESTS__[`${props.width}x${props.height}:${props.byteSize}`]);
// 读取前先按贴纸预留方框；原图指纹不匹配时仍按普通图片展示和预览。
const stickerFrame = computed(() => sticker.value || (!source.value && !!stickerDigests.value));
const frameStyle = computed(() => stickerFrame.value
  ? chatMediaFrameStyle(CHAT_STICKER_SIZE, CHAT_STICKER_SIZE) : chatMediaFrameStyle(props.width, props.height));
const cacheId = computed(() => props.fileContentType ? `file:${props.attachmentId}` : props.attachmentId);
let activeUrl = '';
let activeBlob: Blob | undefined;
let controller: AbortController | null = null;
let observer: IntersectionObserver | null = null;
let retentionObserver: IntersectionObserver | null = null;
let prefetchVisible = false;
let nearby = true;
let disposed = false;
let cachedSource = false;
const originalAction = computed(() => props.byteSize > CHAT_IMAGE_CACHE_LIMIT ? '临时查看原图' : '加载原图');
const previewState = ref<'ready' | 'retryOnEntry' | 'unavailable'>('ready');
const canLoadOriginal = computed(() => previewState.value !== 'ready' && loaded.value === null && !error.value);
let transientFailures = 0;
let openedOriginal = false;

function clearSource() {
  if (activeUrl) URL.revokeObjectURL(activeUrl);
  activeUrl = '';
  activeBlob = undefined;
  source.value = '';
  thumbnail.value = false;
  sticker.value = false;
}

async function load(skipCache = false, previewOnly = false) {
  if (disposed) return;
  if (!previewOnly) openedOriginal = true;
  controller?.abort();
  const currentController = new AbortController();
  controller = currentController;
  error.value = '';
  loaded.value = previewOnly ? null : 0;
  const cacheRevision = cache?.revision;
  const current = () => !currentController.signal.aborted && controller === currentController;
  try {
    const groupId = props.groupId;
    const attachmentId = props.attachmentId;
    const fileType = props.fileContentType;
    const originalKey = cacheId.value;
    let cached = cache && !skipCache ? await cache.read<Blob>('image', groupId, originalKey) : null;
    if (!current()) return;
    // 缩略图会重新编码，只有尺寸与字节数都匹配内置素材时才用原图核验。
    const digests = stickerDigests.value;
    const isThumbnail = !(cached instanceof Blob) && previewOnly && !digests;
    if (isThumbnail && cache && !skipCache) {
      cached = await cache.read<Blob>('image', groupId, `thumb:${originalKey}`);
      if (!current()) return;
    }
    let blob = cached;
    if (isThumbnail) {
      if (!(blob instanceof Blob)) {
        blob = await fetchChatThumbnail(groupId, attachmentId, currentController.signal, fileType ? 'file' : 'image');
        if (current() && !blob) previewState.value = 'unavailable';
        if (current() && blob && cache?.revision === cacheRevision) void cache?.write('image', groupId, blob, `thumb:${originalKey}`);
      }
    } else if (!(blob instanceof Blob)) {
      const progress = previewOnly ? undefined : (bytes: number) => { if (current()) loaded.value = bytes; };
      blob = fileType ? await fetchFilePreview(groupId, attachmentId, currentController.signal, progress)
        : await fetchAttachment(groupId, attachmentId, currentController.signal, progress);
      if (fileType) blob = blob.slice(0, blob.size, fileType);
      if (current() && blob.size <= CHAT_IMAGE_CACHE_LIMIT && cache?.revision === cacheRevision) {
        void cache?.write('image', groupId, blob, originalKey);
      }
    }
    if (!current() || !(blob instanceof Blob)) return;
    let isSticker = false;
    if (digests && blob.size === props.byteSize) {
      const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      if (!current()) return;
      isSticker = digests.includes(btoa(String.fromCharCode(...new Uint8Array(digest))));
    }
    previewState.value = 'ready';
    transientFailures = 0;
    clearSource();
    cachedSource = cached instanceof Blob;
    sticker.value = isSticker;
    thumbnail.value = isThumbnail;
    activeUrl = URL.createObjectURL(blob);
    activeBlob = blob;
    source.value = activeUrl;
  } catch (reason) {
    if (!current()) return;
    if (previewOnly) {
      const transient = !(reason instanceof ApiRequestError) || reason.status === 408 || reason.status === 429 || reason.status >= 500;
      transientFailures++;
      previewState.value = transient && transientFailures === 1 ? 'retryOnEntry' : 'unavailable';
      // 断网前发出的长轮询仍可能送来新附件，可见图片不必等用户滚出再滚回。
      if (previewState.value === 'retryOnEntry' && !navigator.onLine) {
        window.addEventListener('online', retryAfterReconnect, { once: true });
      }
    } else {
      error.value = reason instanceof Error ? reason.message : '图片加载失败';
    }
  } finally {
    if (controller === currentController) { controller = null; loaded.value = null; }
  }
}

function openImage() {
  if (activeBlob) emit('preview', activeBlob, thumbnail.value);
  else void load();
}

async function imageFailed(failedSource?: string) {
  if (failedSource && failedSource !== activeUrl) return;
  const wasThumbnail = thumbnail.value;
  const retry = cachedSource;
  // 坏缓存会自动补取缩略图，补取期间仍然只显示占位。
  if (wasThumbnail && !retry) previewState.value = 'unavailable';
  cachedSource = false;
  clearSource();
  if (!wasThumbnail && (openedOriginal || !retry)) error.value = '图片加载失败';
  const groupId = props.groupId;
  const key = cacheId.value;
  await cache?.discard('image', groupId, wasThumbnail ? `thumb:${key}` : key);
  if (disposed || controller || source.value || groupId !== props.groupId || key !== cacheId.value) return;
  if (wasThumbnail) {
    // 服务端返回的缩略图也无法解码时，保留手动加载原图的入口。
    if (!retry) return;
    if (nearby && prefetchVisible) await load(true, true);
    return;
  }
  if (retry && (openedOriginal || nearby)) await load(true, !openedOriginal);
  else if (props.fileContentType) emit('unpreviewable');
}

function observeFrame() {
  if (disposed || !frame.value) return;
  observer?.disconnect();
  retentionObserver?.disconnect();
  prefetchVisible = false;
  nearby = true;
  const currentObserver = new IntersectionObserver((entries) => {
    // disconnect 不撤回已排队的回调；旧观察器不能重开请求或断开新的观察器。
    if (disposed || observer !== currentObserver) return;
    const visible = entries.at(-1)?.isIntersecting === true;
    if (visible && !prefetchVisible && previewState.value === 'retryOnEntry') previewState.value = 'ready';
    prefetchVisible = visible;
    loadIfNeeded();
  }, { root: frame.value.closest('.message-list'), rootMargin: '180px 0px' });
  const currentRetentionObserver = new IntersectionObserver((entries) => {
    if (disposed || retentionObserver !== currentRetentionObserver) return;
    nearby = entries.at(-1)?.isIntersecting === true;
    if (nearby) { loadIfNeeded(); return; }
    // 保留邻近图片避免滚动抖动；远离视口后解除 Blob 和图片引用，不改变消息尺寸。
    controller?.abort();
    controller = null;
    loaded.value = null;
    clearSource();
  }, { root: frame.value.closest('.message-list'), rootMargin: '1200px 0px' });
  observer = currentObserver;
  retentionObserver = currentRetentionObserver;
  currentObserver.observe(frame.value);
  currentRetentionObserver.observe(frame.value);
}

function retryAfterReconnect() {
  if (previewState.value !== 'retryOnEntry' || !prefetchVisible || !nearby) return;
  previewState.value = 'ready';
  loadIfNeeded();
}

function loadIfNeeded() {
  if (nearby && prefetchVisible && !source.value && !controller && !error.value && previewState.value === 'ready') void load(false, true);
}

watch(() => [props.groupId, props.attachmentId, props.fileContentType], () => {
  window.removeEventListener('online', retryAfterReconnect);
  observer?.disconnect();
  observer = null;
  retentionObserver?.disconnect();
  retentionObserver = null;
  controller?.abort();
  controller = null;
  previewState.value = 'ready';
  transientFailures = 0;
  openedOriginal = false;
  clearSource();
  error.value = '';
  loaded.value = null;
  observeFrame();
});
onMounted(observeFrame);
onScopeDispose(() => {
  disposed = true;
  window.removeEventListener('online', retryAfterReconnect);
  observer?.disconnect();
  observer = null;
  retentionObserver?.disconnect();
  retentionObserver = null;
  controller?.abort();
  clearSource();
});
</script>

<template>
  <div ref="frame" class="chat-image-frame" :class="{ 'is-sticker': stickerFrame }" :style="frameStyle">
    <span v-if="!source" class="chat-media-placeholder" aria-hidden="true" />
    <img v-if="sticker" class="chat-image" :src="source" :alt="alt" draggable="false" @error="imageFailed(($event.currentTarget as HTMLImageElement).src)" />
    <button v-else-if="source || canLoadOriginal" type="button" class="chat-image-open" :aria-label="source ? '查看图片' : originalAction"
      :disabled="loaded !== null || !!error" @click="openImage">
      <img v-if="source" :key="source" class="chat-image" :src="source" :alt="alt" @error="imageFailed(($event.currentTarget as HTMLImageElement).src)" />
      <span v-else class="chat-media-play chat-image-download"
        :class="{ 'chat-image-temporary': byteSize > CHAT_IMAGE_CACHE_LIMIT }"><template v-if="byteSize > CHAT_IMAGE_CACHE_LIMIT">{{ originalAction }}</template><Download v-else :size="20" /></span>
    </button>
    <ChatMediaProgress v-if="loaded !== null" :percent="byteSize ? Math.min(99, Math.floor(100 * loaded / byteSize)) : undefined" label="原图加载进度"><Download :size="20" /></ChatMediaProgress>
    <button v-else-if="error" class="chat-image-error" type="button" @click="load(true)">图片加载失败，点击重试</button>
  </div>
</template>
