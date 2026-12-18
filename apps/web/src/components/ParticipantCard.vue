<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import { Circle, Fullscreen, HeadphoneOff, Headphones, LoaderCircle, MicOff } from '@lucide/vue';
import { Track, VideoQuality, type Participant, type RemoteTrackPublication } from 'livekit-client';
import ViewingConnectionStatus from './ViewingConnectionStatus.vue';
import type { MediaDiagnosticsSnapshot } from '../diagnostics/mediaDiagnostics';
import MemberAudioControls from './MemberAudioControls.vue';
import VoiceLevelMic from './VoiceLevelMic.vue';
import { observeLocalScreenPreview } from '../rtc/localScreenPreview';
import { setNativeScreenPreviewDemand } from '../rtc/nativeScreenVideo';
import { observeScreenShareView } from '../rtc/screenShareViewing';
import { observeFrameTiming } from '../diagnostics/videoFrameTiming';
import { mapRemotePointerToScreen, RemoteInputPresses, remoteKeyFromCode, type RemoteControlInput } from '../rtc/remoteControl';
import type { AnnotationWidth } from '../rtc/annotationBrush';
import { screenAnnotationsKey, type AnnotationDelivery, type AnnotationPoint, type AnnotationStrokeDetails,
  type AnnotationTarget } from '../rtc/screenAnnotations';
import ScreenAnnotationLayer from './ScreenAnnotationLayer.vue';

const props = withDefaults(defineProps<{
  participant: Participant;
  revision: number;
  speakerRevision?: number;
  isLocal: boolean;
  recordingElapsed?: string;
  isListening: boolean | null;
  localMicrophoneEnabled?: boolean;
  localMicrophoneTransition?: 'starting' | 'stopping';
  localSpeaking?: boolean;
  avatar?: string;
  variant?: 'card' | 'viewer';
  inputBlocked?: boolean;
  viewActive?: boolean;
  snapshot?: MediaDiagnosticsSnapshot | null;
  previewMounted?: boolean;
  pauseRemotePreview?: boolean;
  focused?: boolean;
  watchingElsewhere?: boolean;
  shareAudio?: boolean;
  shareVolume?: number;
  shareAudioListening?: boolean;
  playbackVolume?: number;
  remoteControlAvailable?: boolean;
  remoteControlPending?: boolean;
  remoteControlActive?: boolean;
  annotationMode?: boolean;
  remoteControlName?: string;
  privateControl?: string;
  showFullscreen?: boolean;
  viewQuality?: VideoQuality;
  viewQualityUnderLimit?: VideoQuality;
}>(), { variant: 'card', playbackVolume: 1, shareVolume: 1, showFullscreen: true, viewActive: true, previewMounted: true });
const emit = defineEmits<{
  select: [];
  toggleShareAudio: [];
  changeShareVolume: [volume: number];
  changeVoiceVolume: [volume: number];
  notice: [message: string];
  toggleAudio: [];
  toggleMicrophone: [];
  toggleListening: [];
  requestControl: [];
  cancelControl: [];
  stopControl: [];
  remoteInput: [input: RemoteControlInput];
  videoReady: [];
}>();
const videoElement = ref<HTMLVideoElement | null>(null);
const cardElement = ref<HTMLElement | null>(null);
const inputArmed = ref(false);
const videoReady = ref(false);
const waitingForResumedFrame = ref(false);
const networkPreviewPaused = ref(false);
const ownerDocument = computed(() => cardElement.value?.ownerDocument);
const annotations = inject(screenAnnotationsKey, undefined);
let ownerWindow: Window | null = null;
const heldRemoteInputs = new RemoteInputPresses();

// SDK 实例不作深层代理；事件版本变化时重新读取轨道和展示字段。
const media = computed(() => {
  void props.revision;
  const publication = props.participant.getTrackPublication(Track.Source.ScreenShare);
  const microphone = props.isLocal ? props.localMicrophoneEnabled === true
    : props.isListening !== false && props.participant.isMicrophoneEnabled;
  return {
    publication: props.privateControl ? undefined : publication,
    track: props.privateControl ? undefined : publication?.track,
    muted: publication?.isMuted,
    sharing: Boolean(props.privateControl) || props.participant.isScreenShareEnabled,
    microphone,
    name: props.participant.name || props.participant.identity,
  };
});
const sharePaused = computed(() => media.value.muted || waitingForResumedFrame.value);
const remoteInputAllowed = computed(() => props.variant === 'viewer' && props.remoteControlActive
  && !props.annotationMode && !props.inputBlocked && !props.privateControl && !sharePaused.value && videoReady.value);
const speaking = computed(() => {
  if (props.isLocal) return media.value.microphone && props.localSpeaking === true;
  void props.speakerRevision;
  return media.value.microphone && props.participant.isSpeaking;
});
const annotationStrokes = computed(() => annotations
  ? annotations.strokes.value.filter(stroke => stroke.owner === props.participant.identity && stroke.sid === media.value.publication?.trackSid)
  : []);
const inkInVideo = computed(() => {
  const sid = media.value.publication?.trackSid;
  return Boolean(sid && annotations?.inkInVideo(props.participant.identity, sid));
});
const previewFrame = ref(0);
const estimatedVideoDelayMs = 100;
const nextHandoff = computed(() => {
  let next = Infinity;
  if (inkInVideo.value) {
    for (const { previewUntil } of annotationStrokes.value) {
      if (previewUntil && previewUntil > previewFrame.value) next = Math.min(next, previewUntil);
    }
  }
  return next;
});
const annotationKey = computed(() => {
  const sid = media.value.publication?.trackSid;
  if (sid) return annotations?.drawingKey(props.participant.identity, sid);
});

function annotate(id: string, points: AnnotationPoint[], delivery: AnnotationDelivery, color: string, details: AnnotationStrokeDetails) {
  const sid = media.value.publication?.trackSid;
  if (sid && (props.annotationMode || delivery === 'complete')) annotations?.draw(props.participant.identity, sid, id, points, delivery, color, details);
}

function canEraseAnnotation(author: string) {
  const sid = media.value.publication?.trackSid;
  return Boolean(sid && props.annotationMode && annotations?.canErase(props.participant.identity, sid, author));
}

function eraseAnnotations(targets: AnnotationTarget[], operationId: string) {
  const sid = media.value.publication?.trackSid;
  if (sid && props.annotationMode) annotations?.erase(props.participant.identity, sid, targets, operationId);
}

function undoAnnotation() {
  const sid = media.value.publication?.trackSid;
  if (sid && props.annotationMode) annotations?.undo(props.participant.identity, sid);
}

function changeAnnotationWidth(width: AnnotationWidth) {
  if (annotations) annotations.brush.width.value = width;
}
const audioStatusId = useId();
const showAudioStatus = computed(() => props.variant === 'card' && !props.isLocal && !media.value.microphone);
const remoteAudioLabel = computed(() => {
  if (props.playbackVolume === 0) return `${media.value.name}已取消收听，点击恢复收听`;
  const microphoneState = !media.value.microphone ? '已闭麦' : speaking.value ? '正在说话' : '麦克风已开启';
  return `${media.value.name}${microphoneState}，点击取消收听`;
});
const selectable = computed(() => props.variant !== 'viewer' && media.value.sharing && !props.privateControl);
const focusedPreview = computed(() => selectable.value && props.focused);
const fullscreenAvailable = computed(() => Boolean(ownerDocument.value?.fullscreenEnabled || ownerDocument.value?.defaultView?.lycanViewerWindow));
const viewingQuality = computed(() => props.viewQuality ?? (props.variant === 'viewer' ? VideoQuality.HIGH : VideoQuality.LOW));

watch([videoElement, () => media.value.track, () => media.value.publication, () => props.isLocal], ([element, track, publication, isLocal], _, onCleanup) => {
  videoReady.value = false;
  if (!element || !track) return;
  const loaded = () => {
    if (videoReady.value) return;
    videoReady.value = true;
    emit('videoReady');
  };
  element.addEventListener('loadeddata', loaded);
  element.addEventListener('resize', loaded);
  let lastPresentedMediaTime: number | undefined;
  let frameRequest: number | undefined;
  const timing = isLocal ? undefined : observeFrameTiming(element);
  const onVideoFrame: VideoFrameRequestCallback = (now, metadata) => {
    const { mediaTime } = metadata;
    if (mediaTime !== lastPresentedMediaTime && !media.value.muted) {
      timing?.record(metadata);
      // 等播放器实际呈现新帧后交接，卡帧期间不按定时器撤掉本地笔迹。
      if (nextHandoff.value !== Infinity) {
        // 独立观看窗和主窗口的时间原点可能不同，只用帧回调自身的时差估算视频延迟。
        const delay = metadata.captureTime !== undefined && Number.isFinite(metadata.captureTime) && metadata.captureTime <= now
          ? now - metadata.captureTime : estimatedVideoDelayMs;
        const captured = performance.now() - delay;
        if (captured >= nextHandoff.value) previewFrame.value = captured;
      }
    }
    // LiveKit 重新绑定视频后，浏览器可能先重绘上一次的帧，时间戳相同。
    if (waitingForResumedFrame.value && !media.value.muted && mediaTime !== lastPresentedMediaTime) {
      waitingForResumedFrame.value = false;
    }
    lastPresentedMediaTime = mediaTime;
    frameRequest = element.requestVideoFrameCallback(onVideoFrame);
  };
  if (typeof element.requestVideoFrameCallback === 'function') {
    frameRequest = element.requestVideoFrameCallback(onVideoFrame);
  }
  // 本地仅绑定采集轨道，远端由观看需求统一选择层；不创建第二份订阅。
  track.attach(element);
  let localPreviewVisible = false;
  const updateLocalPreviewDemand = () => {
    if (isLocal) setNativeScreenPreviewDemand(track.mediaStreamTrack, element, localPreviewVisible && viewingQuality.value === VideoQuality.HIGH);
  };
  const preview = isLocal
    ? observeLocalScreenPreview(element, () => emit('notice', '无法播放自己的共享预览，请重新打开观看窗口。'),
      (visible) => { localPreviewVisible = visible; updateLocalPreviewDemand(); }, props.viewActive)
    : undefined;
  const viewing = !isLocal && publication
    ? observeScreenShareView(publication as RemoteTrackPublication, element,
      viewingQuality.value, props.viewActive, props.variant === 'card'
        ? paused => { networkPreviewPaused.value = paused; } : undefined, props.viewQualityUnderLimit)
    : undefined;
  const stopQualityWatch = watch([viewingQuality, () => props.viewQualityUnderLimit], ([quality, qualityUnderLimit]) => {
    viewing?.setQuality(quality, qualityUnderLimit);
    updateLocalPreviewDemand();
  });
  const stopVisibilityWatch = watch(() => props.viewActive, active => {
    preview?.setActive(active);
    viewing?.setActive(active);
  }, { flush: 'sync' });
  // 只解除当前元素的绑定，其他主画面或缩略图仍可使用同一轨道。
  onCleanup(() => {
    if (frameRequest !== undefined) element.cancelVideoFrameCallback(frameRequest);
    timing?.stop();
    element.removeEventListener('loadeddata', loaded);
    element.removeEventListener('resize', loaded);
    videoReady.value = false;
    networkPreviewPaused.value = false;
    stopVisibilityWatch();
    preview?.stop();
    stopQualityWatch();
    viewing?.stop();
    track.detach(element);
  });
}, { flush: 'post' });

watch([() => media.value.publication, () => media.value.muted],
  ([publication, muted], [previousPublication]) => {
    if (publication !== previousPublication) waitingForResumedFrame.value = false;
    if (muted) waitingForResumedFrame.value = true;
    else if (typeof globalThis.HTMLVideoElement?.prototype.requestVideoFrameCallback !== 'function') waitingForResumedFrame.value = false;
  }, { immediate: true });

async function openFullscreen() {
  const card = cardElement.value;
  try {
    releaseHeldRemoteInputs();
    const bridge = card?.ownerDocument.defaultView?.lycanViewerWindow;
    if (bridge) await bridge.toggleFullscreen();
    else if (card?.ownerDocument.fullscreenElement) await card.ownerDocument.exitFullscreen();
    else if (card?.ownerDocument.documentElement.requestFullscreen) await card.ownerDocument.documentElement.requestFullscreen();
    else emit('notice', '当前浏览器不支持窗口全屏。');
  } catch { emit('notice', '无法切换全屏，请再次点击或检查浏览器权限。'); }
}

function selectFromKeyboard(event: KeyboardEvent) {
  if (!selectable.value || (event.key !== 'Enter' && event.key !== ' ')) return;
  event.preventDefault();
  emit('select');
}

function handleRemoteClick(event: MouseEvent) {
  if (remoteInputAllowed.value) { event.preventDefault(); event.stopPropagation(); return; }
  if (selectable.value) emit('select');
}

function sendRemotePointer(event: PointerEvent, activate = false) {
  if (!remoteInputAllowed.value || (!inputArmed.value && !activate) || !videoElement.value) return null;
  const bounds = videoElement.value.getBoundingClientRect();
  const mapped = mapRemotePointerToScreen(event.clientX, event.clientY, bounds,
    { width: videoElement.value.videoWidth, height: videoElement.value.videoHeight });
  if (mapped) {
    if (activate) inputArmed.value = true;
    emit('remoteInput', { kind: 'move', ...mapped });
  }
  return mapped;
}

function remotePointerDown(event: PointerEvent) {
  if (!remoteInputAllowed.value || (event.button !== 0 && event.button !== 2)) return;
  event.preventDefault();
  event.stopPropagation();
  const mapped = sendRemotePointer(event, true);
  if (!mapped) { releaseHeldRemoteInputs(); return; }
  (event.currentTarget as HTMLElement).focus();
  const button: 'left' | 'right' = event.button === 0 ? 'left' : 'right';
  heldRemoteInputs.pressButton(button, mapped.x, mapped.y).forEach((input) => emit('remoteInput', input));
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
}

function remotePointerMove(event: PointerEvent) {
  if (!remoteInputAllowed.value || !inputArmed.value) return;
  event.preventDefault();
  event.stopPropagation();
  const mapped = sendRemotePointer(event);
  if (mapped) heldRemoteInputs.moveButtons(mapped);
}

function remotePointerUp(event: PointerEvent) {
  if (!remoteInputAllowed.value || !inputArmed.value) return;
  event.preventDefault();
  event.stopPropagation();
  const button = event.button === 0 ? 'left' : event.button === 2 ? 'right' : null;
  if (!button) return;
  const mapped = sendRemotePointer(event) ?? undefined;
  heldRemoteInputs.releaseButton(button, mapped).forEach((input) => emit('remoteInput', input));
}

function remoteWheel(event: WheelEvent) {
  if (!remoteInputAllowed.value || !inputArmed.value) return;
  event.preventDefault();
  event.stopPropagation();
  emit('remoteInput', { kind: 'wheel', delta: Math.max(-1200, Math.min(1200, Math.round(-event.deltaY))) });
}

function remoteKey(event: KeyboardEvent, pressed: boolean) {
  if (props.variant === 'viewer' && props.remoteControlActive && !props.annotationMode && event.code === 'Escape' && pressed) {
    event.preventDefault(); event.stopPropagation(); stopRemoteControl(); return;
  }
  if (!remoteInputAllowed.value || !inputArmed.value) {
    if (pressed && props.variant === 'card') selectFromKeyboard(event);
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  const key = remoteKeyFromCode(event.code);
  if (!key) return;
  const inputs = pressed ? heldRemoteInputs.pressKey(event.code, key) : heldRemoteInputs.releaseKey(event.code);
  inputs.forEach((input) => emit('remoteInput', input));
}

function releaseHeldRemoteInputs() {
  inputArmed.value = false;
  heldRemoteInputs.releaseAll().forEach((input) => emit('remoteInput', input));
}

function stopRemoteControl() {
  releaseHeldRemoteInputs();
  emit('stopControl');
}

watch(remoteInputAllowed, (allowed) => { if (!allowed) releaseHeldRemoteInputs(); }, { flush: 'sync' });
onMounted(() => {
  ownerWindow = cardElement.value?.ownerDocument.defaultView ?? null;
  ownerWindow?.addEventListener('blur', releaseHeldRemoteInputs);
  ownerWindow?.addEventListener('lycan-viewer-disarm', releaseHeldRemoteInputs);
});
onBeforeUnmount(() => {
  ownerWindow?.removeEventListener('blur', releaseHeldRemoteInputs);
  ownerWindow?.removeEventListener('lycan-viewer-disarm', releaseHeldRemoteInputs);
  releaseHeldRemoteInputs();
});
</script>

<template>
  <article ref="cardElement" class="participant-card" :class="[`is-${variant}`, { 'is-speaking': variant === 'card' && speaking }]"
    :data-testid="variant === 'viewer' ? 'viewer-screen' : 'participant-card'">
    <div class="participant-media" :class="{ 'is-selectable': selectable, 'is-remote-control': remoteInputAllowed }"
      :role="selectable ? 'button' : undefined" :tabindex="remoteInputAllowed || selectable ? 0 : undefined"
      :aria-label="selectable ? watchingElsewhere ? '打开观看窗口' : '观看' + media.name + '的共享画面' : undefined"
      :aria-describedby="selectable && showAudioStatus ? audioStatusId : undefined"
      @click="handleRemoteClick"
      @keydown="remoteKey($event, true)" @keyup="remoteKey($event, false)"
      @blur="releaseHeldRemoteInputs"
      @pointerdown="remotePointerDown" @pointermove="remotePointerMove" @pointerup="remotePointerUp"
      @pointercancel="releaseHeldRemoteInputs" @wheel="remoteWheel"
      @contextmenu="remoteControlActive && $event.preventDefault()">
      <span v-if="privateControl" class="video-placeholder private-control-placeholder" role="status">{{ privateControl }}<small>画面未公开</small></span>
      <span v-else-if="focusedPreview" class="video-placeholder" role="status">{{ watchingElsewhere ? '已在观看窗口聚焦' : '已聚焦' }}</span>
      <template v-else-if="media.sharing">
        <span v-if="previewMounted && pauseRemotePreview" class="video-placeholder">连接恢复中，已暂停预览</span>
        <template v-else-if="previewMounted">
          <video ref="videoElement" :class="{ 'is-video-ready': videoReady && !sharePaused && !networkPreviewPaused }" autoplay muted playsinline :aria-label="media.name + '的共享画面'" />
          <ScreenAnnotationLayer v-if="videoElement && videoReady && !sharePaused && !networkPreviewPaused && (annotationMode || annotationStrokes.length)"
            :ink-in-video="inkInVideo" :preview-frame="previewFrame"
            :video="videoElement" :drawing="Boolean(annotationMode)" :strokes="annotationStrokes"
            :brush-color="annotations?.brush.current.value" :brush-width="annotations?.brush.width.value"
            :brush-mode="annotations?.brush.mode.value" :brush-tool="annotations?.brush.tool.value"
            :drawing-key="annotationKey" :local-author="annotations?.localAuthor()"
            :author-for="annotations?.authorFor" :can-erase="canEraseAnnotation"
            @stroke="annotate" @erase="eraseAnnotations" @undo="undoAnnotation" @brush-width="changeAnnotationWidth" />
          <span v-if="media.muted || (waitingForResumedFrame && !networkPreviewPaused)" class="video-placeholder share-pause-placeholder" role="status">
            <span class="share-pause-content">
              <span class="share-pause-title">共享画面已暂停</span>
              <small>{{ isLocal ? '共享窗口恢复后继续共享' : '等待对方恢复画面' }}</small>
            </span>
          </span>
          <span v-else-if="networkPreviewPaused" class="video-placeholder">网络波动，已暂停预览</span>
          <span v-else-if="!videoReady || !media.track" class="video-placeholder">等待共享画面…</span>
        </template>
      </template>
      <div v-else class="large-avatar" aria-hidden="true">
        <img v-if="avatar" :src="avatar" alt="" />
        <template v-else>{{ media.name.slice(0, 1) }}</template>
      </div>
      <slot name="accompaniment" :screen="media.sharing" />
      <span v-if="isLocal && recordingElapsed" class="recording-indicator" :aria-label="'正在录制 ' + recordingElapsed" title="正在录制">
        <Circle :size="10" fill="currentColor" aria-hidden="true" /><time>{{ recordingElapsed }}</time>
      </span>
      <span v-if="showAudioStatus" :id="audioStatusId" class="member-audio-status" role="img" :aria-label="isListening === false ? '已停止接收声音' : '麦克风已关闭'">
        <HeadphoneOff v-if="isListening === false" :size="13" aria-hidden="true" /><MicOff v-else :size="13" aria-hidden="true" />
      </span>
    </div>
    <div class="participant-meta">
      <span class="participant-name">
        <strong :title="media.name">{{ media.name }}{{ isLocal ? '（你）' : '' }}</strong>
        <ViewingConnectionStatus v-if="variant === 'card' && !isLocal" class="member-signal" compact :local="false"
          :participant="participant" :subject="media.name" :revision="revision" :active="viewActive && !privateControl"
          :snapshot="snapshot" />
      </span>
      <button v-if="variant === 'viewer' && showFullscreen" type="button" class="viewer-action"
        :aria-label="'切换全屏观看' + media.name + '的共享画面'" :disabled="!media.track || sharePaused || !fullscreenAvailable"
        @click="openFullscreen"><Fullscreen :size="16" /></button>
      <button v-if="variant === 'viewer' && !isLocal && remoteControlAvailable" type="button" class="viewer-action remote-control-action"
        :aria-label="remoteControlActive ? '退出远程控制' : remoteControlPending ? '取消远程控制申请' : '申请远程控制'"
        @click="remoteControlActive ? stopRemoteControl() : remoteControlPending ? emit('cancelControl') : emit('requestControl')">
        <span>{{ remoteControlActive ? '退出控制' : remoteControlPending ? '取消申请' : '申请控制' }}</span>
      </button>
      <small v-if="variant === 'viewer' && remoteControlActive" class="remote-control-status" :class="{ 'is-annotating': annotationMode }">
        <template v-if="annotationMode">画笔模式 · Esc 返回键鼠</template>
        <template v-else>正在控制 {{ remoteControlName || media.name }} · {{ inputBlocked ? '操作已暂停' : !videoReady ? '等待画面就绪' : inputArmed ? 'Esc 退出' : '点击画面开始操作' }}</template>
      </small>
      <button v-if="variant === 'card' && isLocal" type="button" class="participant-state participant-state-button"
        :class="{ 'is-off': !media.microphone && localMicrophoneTransition !== 'starting' }"
        :disabled="localMicrophoneTransition === 'stopping'"
        :aria-label="localMicrophoneTransition === 'starting' ? '取消开麦' : media.microphone ? '关闭自己的麦克风' : '开启自己的麦克风'" @click="emit('toggleMicrophone')">
        <LoaderCircle v-if="localMicrophoneTransition === 'starting'" class="microphone-starting" :size="14" aria-hidden="true" />
        <VoiceLevelMic v-else-if="media.microphone" :size="14" :level="speaking ? 1 : 0" :steps="1" /><MicOff v-else :size="14" />
      </button>
      <MemberAudioControls v-else-if="variant === 'card'" :name="media.name" :share-audio="Boolean(shareAudio && shareAudioListening)"
        :share-volume="shareVolume" :voice="{ volume: playbackVolume, label: remoteAudioLabel, speaking }"
        @toggle-media="emit('toggleShareAudio')" @change-media="emit('changeShareVolume', $event)"
        @toggle-voice="emit('toggleAudio')" @change-voice="emit('changeVoiceVolume', $event)" />
      <button v-if="variant === 'card' && isLocal" type="button" class="participant-state participant-state-button"
        :class="{ 'is-off': isListening === false }"
        :aria-label="isListening ? '停止接收所有成员声音' : '恢复接收所有成员声音'" @click="emit('toggleListening')">
        <HeadphoneOff v-if="isListening === false" :size="14" /><Headphones v-else :size="14" />
      </button>
    </div>
  </article>
</template>

<style scoped>
.member-signal { margin-left: 0; align-items: center; }
.member-audio-status {
  position: absolute; right: 7px; bottom: 6px; z-index: 3; pointer-events: none;
  display: grid; place-items: center; width: 22px; height: 22px; border-radius: 5px;
  color: #d8dfe6; background: #0b0f14b8;
}
.recording-indicator { position: absolute; top: 8px; right: 8px; z-index: 1; display: inline-flex; align-items: center; gap: 5px; padding: 3px 6px; border-radius: 4px; background: #0b0f14cc; color: var(--text); font-size: 12px; font-variant-numeric: tabular-nums; line-height: 16px; pointer-events: none; }
.recording-indicator svg { color: var(--danger); flex-shrink: 0; }
.private-control-placeholder { display: flex; flex-direction: column; justify-content: center; gap: 6px; padding: 12px; text-align: center; }
.private-control-placeholder small { font-size: 12px; }
</style>
