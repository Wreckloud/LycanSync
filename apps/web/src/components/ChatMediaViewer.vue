<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue';
import { Download, Film, Music2, X } from '@lucide/vue';
import { desktopMediaUrl, fetchAttachment, fetchFilePreview, fetchCompatibleVideo, videoPreviewStatus, type ChatAttachment } from '../chat/chatApi';
import { ACCOUNT_CACHE } from '../cache/localCache';
import { CHAT_TRANSFERS } from '../chat/useChatTransfers';
import { chatMediaFormat, formatAttachmentSize, CHAT_IMAGE_CACHE_LIMIT } from '../chat/chatMedia';
import { useLoadingHint } from './useLoadingHint';
import { useBackdropDismiss } from './useBackdropDismiss';
import { keepDialogFocus } from './dialogFocus';
import MediaVideoSurface from './MediaVideoSurface.vue';
import ChatImageSurface from './ChatImageSurface.vue';
import { animateFromBounds } from '../styles/motion';

const props = defineProps<{ groupId: string; attachment: ChatAttachment; imageMessage: boolean; imageOrigin?: HTMLImageElement; previewBlob?: Blob; thumbnail?: boolean; localSource?: string; inlineLoading?: boolean }>();
const emit = defineEmits<{ close: []; progress: [percent: number]; ready: [] }>();
const format = computed(() => chatMediaFormat(props.attachment));
const title = computed(() => props.attachment.fileName || '图片');
const source = ref('');
const error = ref('');
const previewFailed = ref(false);
const videoInterrupted = computed(() => !props.localSource && !source.value && previewFailed.value && format.value?.kind === 'video');
const loading = ref(false);
const transfers = inject(CHAT_TRANSFERS)!;
const cache = inject(ACCOUNT_CACHE, null);
const downloadTask = computed(() => transfers.downloads.get(props.attachment.id));
const downloading = computed(() => Boolean(downloadTask.value?.controller));
const conversion = ref<'idle' | 'checking' | 'offered' | 'starting' | 'processing' | 'loading' | 'ready' | 'failed'>('idle');
const converting = computed(() => ['checking', 'starting', 'processing', 'loading'].includes(conversion.value));
const compatible = computed(() => conversion.value === 'ready');
const dialog = ref<HTMLElement | null>(null);
const closeButton = ref<HTMLButtonElement | null>(null);
const player = ref<HTMLMediaElement | null>(null);
const loadingHint = useLoadingHint(() => loading.value);
const backdropEvents = useBackdropDismiss(close);
let request: AbortController | undefined;
let conversionRequest: AbortController | undefined;
let originalVideoCache: { revision: number; pending?: Blob } | undefined;
let disposed = false;
const original = ref<{ url: string; width: number; height: number }>();
const originalPercent = ref<number>();
const originalFailed = ref(false);
const autoLoadOriginal = computed(() => props.attachment.byteSize > 0 && props.attachment.byteSize <= 10 * 1024 * 1024);
interface OriginalRequest {
  controller: AbortController;
  cachedOnly: boolean;
  task?: Promise<void>;
}
let originalRequest: OriginalRequest | undefined;
const VIDEO_IDLE_MS = 10_000;
const videoStarting = ref(false);
let startupTimer: ReturnType<typeof setTimeout> | undefined;
let automaticRetry = false;

function videoProgress() {
  if (!videoStarting.value) return;
  clearTimeout(startupTimer);
  startupTimer = setTimeout(() => playbackFailed(2), VIDEO_IDLE_MS);
}

function stopStartupTimer() {
  videoStarting.value = false;
  clearTimeout(startupTimer);
}

async function readOriginal(request: OriginalRequest) {
  const { signal } = request.controller;
  const attachment = props.attachment;
  const key = props.imageMessage ? attachment.id : 'file:' + attachment.id;
  const revision = cache?.revision;
  let url = '';
  const releaseUrl = () => {
    if (url) URL.revokeObjectURL(url);
    url = '';
  };
  let cached: Blob | null = null;
  try {
    cached = await cache?.read<Blob>('image', props.groupId, key) ?? null;
    if (signal.aborted || (!cached && request.cachedOnly)) return;
    const progress = (bytes: number) => {
      if (!signal.aborted && attachment.byteSize > 0) originalPercent.value = Math.min(99, Math.floor(bytes * 100 / attachment.byteSize));
    };
    const blob = cached ?? await (props.imageMessage ? fetchAttachment : fetchFilePreview)(props.groupId, attachment.id, signal, progress);
    if (signal.aborted) return;
    url = URL.createObjectURL(blob.slice(0, blob.size, format.value?.contentType || blob.type));
    signal.addEventListener('abort', releaseUrl, { once: true });
    const image = new Image();
    image.src = url;
    await image.decode();
    if (signal.aborted) return;
    original.value = { url, width: image.naturalWidth, height: image.naturalHeight };
    url = '';
    if (!cached && blob.size <= CHAT_IMAGE_CACHE_LIMIT && cache?.revision === revision) void cache?.write('image', props.groupId, blob, key);
  } catch {
    if (signal.aborted) return;
    if (cached) await cache?.discard('image', props.groupId, key);
    if (!signal.aborted && !request.cachedOnly) originalFailed.value = true;
  } finally {
    signal.removeEventListener('abort', releaseUrl);
    releaseUrl();
    if (originalRequest === request) {
      originalPercent.value = undefined;
      originalRequest = undefined;
    }
  }
}

function loadOriginal(cachedOnly = false) {
  if (disposed || original.value) return;
  if (originalRequest) {
    // 大图只预读缓存，点击 HD 或下载时接续同一次读取。
    if (!cachedOnly && originalRequest.cachedOnly) {
      originalRequest.cachedOnly = false;
      originalPercent.value = 0;
    }
    return originalRequest.task;
  }
  originalFailed.value = false;
  if (!cachedOnly) originalPercent.value = 0;
  const request: OriginalRequest = { controller: new AbortController(), cachedOnly };
  originalRequest = request;
  request.task = readOriginal(request);
  return request.task;
}

function release() {
  stopStartupTimer();
  originalRequest?.controller.abort();
  originalRequest = undefined;
  originalPercent.value = undefined;
  if (original.value) URL.revokeObjectURL(original.value.url);
  original.value = undefined;
  originalVideoCache = undefined;
  player.value?.pause();
  player.value?.removeAttribute('src');
  player.value?.load();
  if (source.value.startsWith('blob:') && source.value !== props.localSource) URL.revokeObjectURL(source.value);
  source.value = '';
}

function moveImage(opening: boolean) {
  const origin = props.imageOrigin;
  const image = dialog.value?.querySelector<HTMLImageElement>('.pswp__img:not(.pswp__img--placeholder)');
  const item = image?.closest<HTMLElement>('.pswp__item');
  if (!origin?.isConnected || !origin.naturalWidth || !image || !item) return;
  const from = origin.getBoundingClientRect();
  const list = origin.closest('.message-list')?.getBoundingClientRect();
  if (!list || from.bottom <= list.top || from.top >= list.bottom) return;
  const to = image.getBoundingClientRect();
  if (opening) {
    animateFromBounds(item, from, '--motion-surface-duration', to);
    return;
  }

  // 查看器立即释放原图。只在退场遮罩内复用聊天中仍可见的缩略图。
  const preview = origin.cloneNode(false) as HTMLImageElement;
  preview.className = 'chat-image-return';
  preview.alt = '';
  Object.assign(preview.style, { left: from.left + 'px', top: from.top + 'px', width: from.width + 'px', height: from.height + 'px' });
  dialog.value!.after(preview);
  if (!animateFromBounds(preview, to, '--motion-surface-duration')) preview.remove();
}

function close() {
  if (disposed) return;
  if (props.imageOrigin) moveImage(false);
  disposed = true;
  request?.abort();
  conversionRequest?.abort();
  release();
  emit('close');
}

async function load(mode: 'open' | 'manual' | 'automatic' = 'open') {
  if (disposed) return;
  request?.abort();
  conversionRequest?.abort();
  conversion.value = 'idle';
  const current = request = new AbortController();
  const retrying = previewFailed.value && Boolean(source.value);
  release();
  const refresh = mode !== 'open';
  automaticRetry = mode === 'automatic';
  error.value = '';
  previewFailed.value = false;
  loading.value = true;
  try {
    if (retrying) await nextTick();
    if (current.signal.aborted || disposed) return;
    if (props.localSource) { source.value = props.localSource; return; }
    const streamUrl = format.value?.kind === 'video' || format.value?.kind === 'audio'
      ? desktopMediaUrl(props.groupId, props.attachment.id) : null;
    const watchVideo = format.value?.kind === 'video' && (props.inlineLoading || refresh);
    if (streamUrl) {
      videoStarting.value = Boolean(watchVideo);
      videoProgress();
      source.value = streamUrl;
      return;
    }
    const smallVideo = cache && format.value?.kind === 'video' && props.attachment.byteSize > 0
      && props.attachment.byteSize <= 8 * 1024 * 1024;
    const revision = cache?.revision;
    const cached = smallVideo && !refresh ? await cache.read<Blob>('video', props.groupId, props.attachment.id) : null;
    if (current.signal.aborted || disposed) return;
    const existing = (smallVideo && refresh ? null : props.previewBlob) ?? cached;
    if (!existing && watchVideo) {
      videoStarting.value = true;
      videoProgress();
    }
    const blob = existing ?? (props.imageMessage
      ? await fetchAttachment(props.groupId, props.attachment.id, current.signal)
      : await fetchFilePreview(props.groupId, props.attachment.id, current.signal, watchVideo
        ? bytes => {
          if (current.signal.aborted) return;
          videoProgress();
          emit('progress', Math.min(99, Math.floor(bytes * 100 / (props.attachment.byteSize || 1))));
        }
        : undefined));
    if (disposed || current.signal.aborted || request !== current) return;
    stopStartupTimer();
    if (smallVideo && revision !== undefined && cache.revision === revision && (cached || blob.size === props.attachment.byteSize)) {
      originalVideoCache = { revision, pending: cached ? undefined : blob };
    }
    source.value = URL.createObjectURL(blob.slice(0, blob.size, props.thumbnail ? blob.type : format.value?.contentType || blob.type));
    if (props.thumbnail) void loadOriginal(!autoLoadOriginal.value);
  } catch (reason) {
    if (!current.signal.aborted && !disposed) {
      if (videoStarting.value && reason instanceof TypeError) {
        playbackFailed(2);
        return;
      }
      stopStartupTimer();
      error.value = reason instanceof Error ? reason.message : '无法加载文件，请重试。';
      emit('ready');
    }
  } finally {
    if (request === current) loading.value = false;
  }
}

function videoPlayable() {
  if (disposed || previewFailed.value) return;
  stopStartupTimer();
  const entry = originalVideoCache;
  if (entry?.pending && cache?.revision === entry.revision) {
    void cache.write('video', props.groupId, entry.pending, props.attachment.id);
    entry.pending = undefined;
  }
  emit('ready');
}

async function convertVideo(start: boolean) {
  if (converting.value || disposed) return;
  const current = conversionRequest = new AbortController();
  conversion.value = start ? 'starting' : 'checking';
  error.value = '';
  try {
    let status = await videoPreviewStatus(props.groupId, props.attachment.id, start, current.signal);
    if (disposed || current.signal.aborted || conversionRequest !== current) return;
    if (status.status === 'absent') { conversion.value = 'offered'; return; }
    const deadline = Date.now() + 330_000;
    while (status.status === 'processing') {
      conversion.value = 'processing';
      if (Date.now() > deadline) throw new Error('视频仍在转换，请稍后重新打开。');
      await new Promise<void>((resolve, reject) => {
        const cancel = () => { clearTimeout(timer); reject(current.signal.reason); };
        const timer = setTimeout(() => { current.signal.removeEventListener('abort', cancel); resolve(); }, 1000);
        current.signal.addEventListener('abort', cancel, { once: true });
        if (current.signal.aborted) cancel();
      });
      status = await videoPreviewStatus(props.groupId, props.attachment.id, false, current.signal);
      if (disposed || current.signal.aborted || conversionRequest !== current) return;
    }
    if (status.status !== 'ready') {
      conversion.value = 'failed';
      throw new Error(status.message || (status.status === 'failed' ? '视频转码失败，可重试或下载原文件。' : '兼容预览已清理，请重新转换。'));
    }
    conversion.value = 'loading';
    const url = desktopMediaUrl(props.groupId, props.attachment.id, true);
    const blob = url ? null : await fetchCompatibleVideo(props.groupId, props.attachment.id, current.signal);
    if (disposed || current.signal.aborted || conversionRequest !== current) return;
    release();
    conversion.value = 'ready';
    previewFailed.value = false;
    source.value = url || URL.createObjectURL(blob!);
  } catch (reason) {
    if (disposed || current.signal.aborted || conversionRequest !== current) return;
    conversion.value = conversion.value === 'checking' ? 'idle' : 'failed';
    error.value = reason instanceof Error ? reason.message : '兼容预览暂时不可用，请重试或下载原文件。';
  }
}

let savingImage = false;
async function download() {
  if (downloading.value) return;
  if (props.imageMessage) {
    if (!source.value || savingImage) return;
    if (props.thumbnail) {
      savingImage = true;
      try { await loadOriginal(); } finally { savingImage = false; }
      if (!original.value || disposed) return;
    }
    const link = document.createElement('a');
    link.href = original.value?.url ?? source.value;
    link.download = props.attachment.fileName || `图片.${props.attachment.contentType === 'image/png' ? 'png' : 'jpg'}`;
    link.click();
    return;
  }
  await transfers.download(props.groupId, props.attachment);
}

function playbackFailed(code?: number | Event) {
  if (!disposed) {
    if (code === 2 && videoStarting.value) {
      previewFailed.value = true;
      if (!automaticRetry) {
        emit('progress', 0);
        void load('automatic');
        return;
      }
      request?.abort();
      release();
      loading.value = false;
    }
    stopStartupTimer();
    const entry = originalVideoCache;
    originalVideoCache = undefined;
    if (entry && !entry.pending && cache?.revision === entry.revision && code !== 2) {
      void cache.discard('video', props.groupId, props.attachment.id);
    }
    emit('ready');
    previewFailed.value = true;
    if (props.localSource) { error.value = '此文件暂时无法在应用中预览，仍可作为附件发送。'; return; }
    if (code === 1 || code === 2) {
      error.value = videoInterrupted.value ? '视频加载中断，自动重试未成功。' : '视频加载中断，请重试。';
      return;
    }
    if (format.value?.kind === 'video' && !compatible.value) { void convertVideo(false); return; }
    error.value = '这个文件暂时无法预览，可以下载后打开。';
  }
}
watch(() => props.inlineLoading, async (waiting, previous) => {
  if (!waiting && previous) { await nextTick(); dialog.value?.focus({ preventScroll: true }); }
});
onMounted(() => { closeButton.value?.focus(); void load(); });
onScopeDispose(() => {
  disposed = true;
  request?.abort();
  conversionRequest?.abort();
  release();
});
</script>

<template>
  <div v-show="!inlineLoading" class="dialog-backdrop chat-media-backdrop" :class="{ 'chat-image-backdrop': format?.kind === 'image' }"
    v-on="backdropEvents" @keydown.esc.stop="close">
    <section ref="dialog" class="chat-media-viewer" :class="{ 'media-viewer-shell': !videoInterrupted && (format?.kind === 'image' || format?.kind === 'video'), 'dialog-panel dialog-compact video-interrupted': videoInterrupted }"
      role="dialog" aria-modal="true" :aria-label="title" tabindex="-1" @keydown="keepDialogFocus">
      <header v-if="format?.kind === 'audio' || !source || (previewFailed && format?.kind === 'image')">
        <strong id="chat-media-title" :title="title">{{ title }}</strong>
        <button ref="closeButton" type="button" aria-label="关闭查看器" title="关闭查看器" @click="close"><X :size="18" /></button>
      </header>
      <div v-if="!videoInterrupted" class="chat-media-stage" :aria-busy="loading">
        <ChatImageSurface v-if="source && format?.kind === 'image' && !previewFailed" :source="source" :title="title" :downloadable="!localSource"
          :thumbnail-of="thumbnail ? attachment : undefined" @presented="moveImage(true)"
          :original-label="thumbnail && !autoLoadOriginal ? '查看原图 · ' + formatAttachmentSize(attachment.byteSize) : undefined" :original="original"
          :percent="originalPercent" :original-failed="originalFailed" @original-request="loadOriginal()" @close="close" @download="download" @error="playbackFailed" />
        <MediaVideoSurface v-else-if="source && format?.kind === 'video'" :key="source" :source="source" :downloadable="!localSource" :downloading="downloading"
          :buffer-for-preview="inlineLoading || videoStarting" :autoplay="compatible" @progress="videoProgress" @metadata="videoProgress"
          @buffered="percent => { if (!source.startsWith('blob:')) emit('progress', percent); }" @playable="videoPlayable" @close="close" @download="download" @error="playbackFailed">
          <template #unplayable>
            <div v-if="conversion !== 'idle' && !compatible" class="video-conversion" role="status">
              <Film :size="32" aria-hidden="true" />
              <strong>{{ title }}</strong>
              <span v-if="conversion === 'offered'">当前设备无法播放此视频，可转码播放或下载原文件。</span>
              <span v-else-if="conversion === 'processing'">正在生成兼容版…</span>
              <span v-else-if="conversion === 'starting'">正在请求转码…</span>
              <span v-else-if="conversion === 'checking'">正在检查兼容版…</span>
              <span v-else-if="conversion === 'loading'">正在加载兼容版…</span>
            </div>
          </template>
          <template #tools>
            <span v-if="compatible" class="compatible-label">兼容预览</span>
            <button v-if="['offered', 'failed', 'starting', 'processing'].includes(conversion)" class="convert-action" type="button"
              :disabled="converting" @click="convertVideo(true)">{{ conversion === 'failed' ? '重试转码' : '转码播放' }}</button>
          </template>
        </MediaVideoSurface>
        <div v-else-if="source && format?.kind === 'audio'" class="chat-media-audio">
          <Music2 :size="64" aria-hidden="true" />
          <audio ref="player" :src="source" controls preload="metadata" tabindex="0" @error="playbackFailed" />
        </div>
        <span v-else-if="loadingHint" role="status">正在加载…</span>
      </div>
      <div v-if="!localSource && !videoInterrupted && (format?.kind === 'audio' || !source || (previewFailed && format?.kind === 'image'))" class="media-fallback-tools">
        <button type="button" aria-label="下载文件" title="下载文件" :disabled="downloading || (imageMessage && !source)" @click="download"><Download :size="20" /></button>
      </div>
      <template v-if="videoInterrupted">
        <p v-if="error" role="alert">{{ error }}</p>
        <p v-if="downloadTask?.error" class="download-error" role="alert">{{ downloadTask.error }}</p>
        <footer class="card-actions">
          <button type="button" :disabled="downloading" @click="download">{{ downloading ? '正在下载…' : '下载原文件' }}</button>
          <button type="button" class="confirm-button card-actions-end" @click="load('manual')">重试</button>
        </footer>
      </template>
      <footer v-else-if="error || downloadTask?.error" class="chat-media-feedback">
        <span role="alert">{{ error || downloadTask?.error }}</span>
        <button v-if="error && !localSource && !converting" type="button" @click="load('manual')">{{ conversion === 'failed' ? '重试原片' : '重试' }}</button>
      </footer>
    </section>
  </div>
</template>

<style scoped>
.chat-image-backdrop :deep(.chat-image-return) { position: fixed; z-index: 1; pointer-events: none; object-fit: contain; }
.chat-image-backdrop { background: rgb(8 10 12 / 97%); }
.chat-media-viewer { display: flex; flex-direction: column; width: min(1100px, calc(100vw - 48px)); height: min(780px, calc(100dvh - 48px)); min-width: 0; overflow: hidden; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); }
.chat-media-viewer header { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--border); }
.chat-media-viewer header strong { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
.chat-media-viewer header button { display: grid; place-items: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 5px; background: transparent; color: var(--muted); }
.chat-media-viewer header button:hover { background: var(--panel-raised); color: var(--text); }
.chat-media-stage { display: flex; align-items: center; justify-content: center; flex: 1; min-height: 0; overflow: auto; background: var(--background); color: var(--muted); }
.chat-media-viewer.media-viewer-shell { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; border-radius: 0; background: transparent; }
.chat-media-viewer.media-viewer-shell .chat-media-stage { background: transparent; }
.chat-media-viewer.media-viewer-shell .chat-media-feedback { position: absolute; z-index: 2; bottom: 76px; align-self: center; max-width: calc(100vw - 48px); border: 1px solid var(--border); border-radius: 6px; background: var(--panel); }
.chat-media-audio { display: grid; justify-items: center; gap: 28px; width: min(440px, 90%); }
.chat-media-audio audio { width: 100%; }
.media-fallback-tools { display: flex; justify-content: center; padding: 12px; }
.media-fallback-tools button { display: grid; place-items: center; width: 42px; height: 42px; padding: 0; }
.chat-media-feedback { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-top: 1px solid var(--border); color: var(--danger); font-size: 13px; }
.video-conversion { display: grid; justify-items: center; gap: 10px; text-align: center; color: var(--muted); }
.video-conversion strong { color: var(--text); font-size: 16px; overflow-wrap: anywhere; }
.media-viewer-tools .convert-action, .compatible-label { width: auto; padding: 0 14px; white-space: nowrap; }
.compatible-label { display: grid; place-items: center; background: #171c22cc; color: var(--muted); font-size: 13px; }
.chat-media-feedback button { flex-shrink: 0; }
.chat-media-viewer.video-interrupted { width: min(var(--dialog-width), 100%); height: auto; overflow-y: auto; }
.video-interrupted header { padding: 0; border: none; }
.video-interrupted header strong { font-size: 16px; line-height: 24px; }
.video-interrupted header button { margin: -4px -8px -4px 0; }
.video-interrupted .download-error[role="alert"] { color: var(--danger); font-size: 13px; }
</style>
