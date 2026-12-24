<script setup lang="ts">
import { animateFromBounds, motionDurationMs } from '../styles/motion';
import { computed, inject, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue';
import type { UnwrapNestedRefs } from 'vue';
import type { MediaDiagnosticsSnapshot } from '../diagnostics/mediaDiagnostics';
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, ChevronsUp, ExternalLink, Grid2X2, Maximize2, Minimize2, RectangleHorizontal, X } from '@lucide/vue';
import { Track, VideoQuality, type Room } from 'livekit-client';
import type { useScreenShareLayout, ViewedShare } from '../viewing/useScreenShareLayout';
import { useViewingSize } from '../viewing/useViewingSize';
import ParticipantCard from './ParticipantCard.vue';
import AnnotationBrushPicker from './AnnotationBrushPicker.vue';
import MemberAudioControls from './MemberAudioControls.vue';
import { screenAudioPublication } from '../rtc/applicationAudio';
import ViewingConnectionStatus from './ViewingConnectionStatus.vue';
import HorizontalScroll from './HorizontalScroll.vue';
import { observeWindowLayoutRestore } from '../viewing/windowLayoutRestore';
import { screenAnnotationsKey } from '../rtc/screenAnnotations';

const props = withDefaults(defineProps<{
  view: UnwrapNestedRefs<ReturnType<typeof useScreenShareLayout>>;
  room: Room | null;
  revision: number;
  recordingElapsed?: string;
  snapshot?: MediaDiagnosticsSnapshot | null;
  avatar: (identity: string) => string;
  listening: boolean;
  shareVolume: (identity: string) => number;
  privateControl: (identity: string) => string;
  active?: boolean;
  videoActive?: boolean;
  detached?: boolean;
  hidden?: boolean;
  folded?: boolean;
  stageHidden?: boolean;
  reconnecting: boolean;
}>(), { active: true, videoActive: true });
const emit = defineEmits<{ detach: []; return: []; 'update:folded': [folded: boolean]; 'update:stageHidden': [hidden: boolean]; notice: [message: string];
  toggleShareAudio: [identity: string]; changeShareVolume: [identity: string, volume: number] }>();
const panel = ref<HTMLElement | null>(null);
const stage = ref<HTMLElement | null>(null);
const annotations = inject(screenAnnotationsKey, undefined);
const drawing = ref(false);
const drawingTarget = computed(() => {
  void props.revision;
  if (!props.active || !props.videoActive || props.folded || props.reconnecting || cardsOnly.value || props.view.mode !== 'focus') return;
  const share = props.view.focusedShare;
  const sid = share?.participant.getTrackPublication(Track.Source.ScreenShare)?.trackSid;
  if (share && sid && annotations?.canDraw(share.participant.identity, sid)) return { key: share.key, sid };
});
const framing = ref(false);
let panelAnimation: Animation | undefined;
let modeAnimation: Animation | undefined;
let modeGeneration = 0;
let contentAnimations: Animation[] = [];
let gridAnimations: Animation[] = [];
let panelGeneration = 0;
let motionPreference: MediaQueryList | undefined;
let stopWindowRestore: (() => void) | undefined;
function stopPanelMotion() {
  panelAnimation?.cancel();
  panelAnimation = undefined;
  for (const animation of contentAnimations) animation.cancel();
  contentAnimations = [];
  framing.value = false;
}
function reducePanelMotion() {
  if (motionPreference?.matches) { stopPanelMotion(); stopModeMotion(); stopGridMotion(); }
}
function stopGridMotion() {
  for (const animation of gridAnimations) animation.cancel();
  gridAnimations = [];
}
function stopModeMotion() {
  modeGeneration++;
  modeAnimation?.cancel();
  modeAnimation = undefined;
}
let clock: ReturnType<typeof setInterval> | undefined;
const now = ref(performance.now());
const focus = computed(() => props.view.mode === 'focus');
const singleStage = computed(() => props.view.displayed.length === 1 && (props.detached || props.view.expanded));
const showMembers = computed<boolean>(() => !props.folded && !props.hidden &&
  (cardsOnly.value || !props.active || focus.value && !mini.value && props.view.membersVisible && !props.view.expanded && detachedMembersFit.value));
const { width, height, minimumHeight, maximumHeight, shortDetached, detachedContentHeight, detachedMembersFit, detachedResizing, changeHeight } = useViewingSize(panel, {
  active: () => props.active,
  detached: () => Boolean(props.detached), expanded: () => props.view.expanded && !cardsOnly.value,
  showMembers: () => showMembers.value, preferredHeight: () => props.view.height,
  setHeight: value => { props.view.height = value; },
});
const gridGap = 8;
const gridAspect = 16 / 9;
const compactGridMinWidth = 132;
const compactGridRestoreWidth = 144;

const detachedGrid = computed(() => {
  const count = props.view.displayed.length;
  const availableHeight = detachedContentHeight.value;
  let best = { width: 0, columns: 1 };
  let twoColumns: typeof best | undefined;
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const tileWidth = Math.floor(Math.min((width.value - gridGap * (columns - 1)) / columns,
      (availableHeight - gridGap * (rows - 1)) / rows * gridAspect));
    if (tileWidth > best.width) best = { width: tileWidth, columns };
    if (columns === 2 && (count === 3 || count === 4)) twoColumns = { width: tileWidth, columns };
  }
  // 单排或单列能给每路更多空间时，优先贴合长窗的方向。
  if (best.columns === 1 || best.columns === count) return best;
  // 多行多列的排法接近时，三四路优先维持两列。
  return twoColumns && twoColumns.width >= Math.max(compactGridRestoreWidth, best.width * .94) ? twoColumns : best;
});
const detachedGridTooSmall = computed<boolean>((wasTooSmall) => Boolean(props.detached) && shortDetached.value
  && !focus.value && !singleStage.value
  && detachedGrid.value.width < (wasTooSmall ? compactGridRestoreWidth : compactGridMinWidth));
const manuallyCollapsed = ref(false);
const cardsOnly = computed(() => Boolean(props.detached) && (manuallyCollapsed.value || detachedGridTooSmall.value));
const mini = computed(() => props.detached && singleStage.value && !cardsOnly.value
  && (width.value < 480 || detachedContentHeight.value < 240) && Boolean(panel.value?.ownerDocument.defaultView?.lycanViewerWindow));
watch(mini, (active) => {
  if (active && !focus.value) props.view.select(props.view.displayed[0]!.participant.identity);
});
const videoAspect = ref<{ key: number; ratio: number }>();
function readVideoAspect() {
  if (!props.detached || !singleStage.value) return;
  const share = props.view.displayed[0];
  const video = stage.value?.querySelector<HTMLVideoElement>(`[data-view-key="${share.key}"] video`);
  if (!video?.videoWidth || !video.videoHeight) return;
  videoAspect.value = { key: share.key, ratio: video.videoWidth / video.videoHeight };
}
const watchingAspect = computed(() => {
  if (!singleStage.value || drawing.value || manuallyCollapsed.value) return;
  const share = props.view.displayed[0]!;
  if (videoAspect.value?.key === share.key) return videoAspect.value.ratio;
  const size = share.participant.getTrackPublication(Track.Source.ScreenShare)?.dimensions;
  return size?.width && size.height ? size.width / size.height : 16 / 9;
});

function toggleWatchingSize() {
  if (!props.detached || !watchingAspect.value) return;
  const bridge = panel.value?.ownerDocument.defaultView?.lycanViewerWindow;
  void bridge?.layout('toggle').catch(() => emit('notice', '未能切换观看窗口大小。'));
}
watch(shortDetached, (short) => { if (!short) manuallyCollapsed.value = false; });
const restoringDetachedStage = ref(false);
const outgoingStageHeight = ref<number | null>(null);
const detachedCardsVisible = computed(() => cardsOnly.value || restoringDetachedStage.value);
const watchingMembersMotion = ref(false);
let membersAnimation: Animation | undefined;
watch(showMembers, () => {
  if (props.detached) watchingMembersMotion.value = focus.value && !props.view.expanded
    && !detachedCardsVisible.value && !motionPreference?.matches;
});

function animateWatchingMembers(element: Element, done: () => void) {
  // 主窗口最小化时 Vue 的下一帧可能暂停，让成员栏在小窗自己的时间线上完成过渡。
  membersAnimation?.cancel();
  if (!watchingMembersMotion.value || element.ownerDocument.documentElement.classList.contains('is-restoring-layout')) {
    done();
    return;
  }
  const style = element.ownerDocument.defaultView!.getComputedStyle(element);
  const duration = motionDurationMs(style.getPropertyValue('--motion-layout-duration'));
  if (!duration) { done(); return; }
  const collapsed = { gridTemplateRows: '0fr', opacity: 0 };
  const expanded = { gridTemplateRows: '1fr', opacity: 1 };
  const animation = element.animate(showMembers.value ? [collapsed, expanded] : [expanded, collapsed],
    { duration, easing: style.getPropertyValue('--motion-ease').trim() });
  membersAnimation = animation;
  animation.onfinish = () => {
    if (membersAnimation !== animation) return;
    membersAnimation = undefined;
    done();
  };
}
let stageHandoff: Animation | undefined;
let stageWait: ReturnType<typeof setTimeout> | undefined;

function cancelStageHandoff() {
  clearTimeout(stageWait);
  stageHandoff?.cancel();
  stageHandoff = undefined;
}

function fadeDetachedStage(from: number, to: number, complete: () => void) {
  const element = stage.value;
  const owner = element?.ownerDocument.defaultView;
  const duration = owner && element && !motionPreference?.matches
    ? motionDurationMs(owner.getComputedStyle(element).getPropertyValue('--motion-surface-duration')) : 0;
  if (!element?.animate || !duration) { complete(); return; }
  const animation = element.animate([{ opacity: from }, { opacity: to }], { duration, easing: 'ease', fill: 'both' });
  stageHandoff = animation;
  void animation.finished.then(() => {
    if (stageHandoff !== animation) return;
    stageHandoff = undefined;
    complete();
    animation.cancel();
  }, () => {});
}

function revealDetachedStage() {
  if (!restoringDetachedStage.value || stageHandoff) return;
  clearTimeout(stageWait);
  fadeDetachedStage(0, 1, () => { restoringDetachedStage.value = false; });
}

watch(cardsOnly, (onlyCards) => {
  const opacity = stage.value ? Number(stage.value.ownerDocument.defaultView!.getComputedStyle(stage.value).opacity) : 0;
  const previousHeight = stage.value?.getBoundingClientRect().height ?? 0;
  cancelStageHandoff();
  outgoingStageHeight.value = null;
  restoringDetachedStage.value = !onlyCards;
  if (onlyCards) {
    if (!previousHeight || !opacity || !stage.value?.querySelector('.viewing-grid')) return;
    outgoingStageHeight.value = previousHeight;
    fadeDetachedStage(opacity, 0, () => { outgoingStageHeight.value = null; });
    return;
  }
  // 暂停或网络异常时，短暂等待后交给共享区显示原有占位提示。
  stageWait = setTimeout(revealDetachedStage, 450);
  void nextTick(() => {
    if (stage.value?.querySelector('.viewing-tile:not([inert]) .is-video-ready')) revealDetachedStage();
  });
});
watch(() => drawingTarget.value?.sid, () => { drawing.value = false; }, { flush: 'sync' });
function restoreStage() {
  manuallyCollapsed.value = false;
}

function collapseWatching() {
  const owner = panel.value?.ownerDocument.defaultView;
  if (!owner) return;
  if (!owner.lycanViewerWindow) owner.resizeTo(Math.max(480, owner.outerWidth), 240);
  props.view.expanded = false;
  manuallyCollapsed.value = true;
}
const dragHeight = ref<number | null>(null);
const memberBlend = ref(0);
const stageHeight = computed(() => dragHeight.value ?? height.value);
const foldAction = computed(() => {
  if (props.folded) return { label: '展开成员卡片', direction: 'down' };
  if (props.active) return { label: '收起共享画面', direction: 'up' };
  if (props.stageHidden || props.view.shares.length) return { label: '展开共享画面', direction: 'down' };
  return { label: '向上拖动收起成员卡片', direction: undefined };
});
const resizing = ref(false);
const foldHint = ref<'up' | 'down' | 'flat'>();
let foldIdleTimer: ReturnType<typeof setTimeout> | undefined;
let settleFrame = 0;
defineExpose({ resizing, memberBlend, cardsOnly: detachedCardsVisible, restoreStage });
// 一次手势始终使用同一个屏幕坐标系，吸附和越界都不重设指针原点。
let drag: { id: number; startY: number; pointerY: number; hintY: number; offset: number; baseY: number | null; membersY: number | null; snap: 'min' | 'max' | null;
  folded: boolean; stageHidden: boolean; upward: boolean } | undefined;
let moved = false;
let membersOnlyHeight = 0;
watch(() => props.active, active => {
  if (!active) return;
  // 画面展开前记住纯成员条的自然高度。网格隐藏后手柄会停在这里。
  const members = panel.value?.querySelector<HTMLElement>('.viewing-members-panel');
  if (members?.offsetHeight) membersOnlyHeight = members.offsetHeight;
}, { flush: 'pre' });

function stopMemberSettle() {
  if (settleFrame) cancelAnimationFrame(settleFrame);
  settleFrame = 0;
}
function startPull(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || drag) return;
  stopMemberSettle();
  const handle = event.currentTarget as HTMLElement;
  const offset = event.clientY - handle.getBoundingClientRect().top;
  drag = { id: event.pointerId, startY: event.clientY, pointerY: event.clientY, hintY: event.clientY, offset, baseY: null, membersY: null,
    snap: null, folded: !!props.folded, stageHidden: !!props.stageHidden, upward: false };
  moved = false;
  handle.setPointerCapture(event.pointerId);
}
function movePull(event: PointerEvent) {
  if (!drag || drag.id !== event.pointerId) return;
  drag.pointerY = event.clientY;
  const delta = event.clientY - drag.hintY;
  if (Math.abs(delta) >= 4) {
    drag.hintY = event.clientY;
    drag.upward = delta < 0;
    foldHint.value = delta < 0 ? 'up' : 'down';
    clearTimeout(foldIdleTimer);
    foldIdleTimer = setTimeout(() => { foldHint.value = 'flat'; }, 180);
  }
  if (resizing.value && moved) {
    resizeToPointer(drag.pointerY);
    return;
  }
  const distance = event.clientY - drag.startY;
  if (Math.abs(distance) < 5) return;
  moved = true;
  if (drag.folded || props.view.mode === 'collapsed') return;
  if (drag.stageHidden && distance < 16) return;
  panelGeneration++;
  stopPanelMotion();
  stopModeMotion();
  resizing.value = true;
  if (props.stageHidden) {
    if ((!focus.value || !props.view.membersVisible) && membersOnlyHeight) {
      dragHeight.value = membersOnlyHeight;
      memberBlend.value = 1;
    }
    emit('update:stageHidden', false);
  }
  const current = drag;
  const handle = event.currentTarget as HTMLElement;
  // 先取消过渡并展开正在拖动的布局，再按实际顶边校准一次抓点。
  void nextTick(() => {
    if (drag !== current) return;
    const stage = panel.value!.querySelector<HTMLElement>('.viewing-stage')!;
    const conversation = handle.closest('.group-main')?.querySelector('.group-conversation');
    current.baseY = handle.getBoundingClientRect().top + current.offset - stage.getBoundingClientRect().height;
    if (conversation && membersOnlyHeight) {
      current.membersY = conversation.getBoundingClientRect().top + membersOnlyHeight + current.offset;
    }
    resizeToPointer(current.pointerY);
  });
}
function resizeToPointer(y: number) {
  if (!drag || drag.baseY === null) return;
  const desired = y - drag.baseY;
  const min = minimumHeight.value, max = maximumHeight.value;
  const maxBand = Math.min(24, (max - min) / 4);
  const hideAt = drag.membersY === null ? min - 24 : Math.min(max - maxBand - 32, drag.membersY - drag.baseY + 4);
  if (membersOnlyHeight && (!focus.value || !props.view.membersVisible) && desired < hideAt + 48) {
    // 在同一块空间交接舞台与成员条，松手前保留原视频节点。
    memberBlend.value = Math.min(1, (hideAt + 48 - desired) / 48);
    drag.snap = desired <= hideAt ? 'min' : null;
    const memberEdge = drag.membersY === null ? membersOnlyHeight : drag.membersY - drag.baseY;
    dragHeight.value = drag.snap === 'min' ? memberEdge : Math.max(memberEdge, desired);
    return;
  }
  memberBlend.value = 0;
  if (desired <= hideAt || drag.snap === 'min' && desired < hideAt + 16) {
    drag.snap = 'min';
    dragHeight.value = 0;
    if (!props.stageHidden) emit('update:stageHidden', true);
    return;
  }
  if (props.stageHidden) emit('update:stageHidden', false);
  if (desired >= max - maxBand || drag.snap === 'max' && desired >= max - maxBand - 12) {
    drag.snap = 'max';
    dragHeight.value = max;
  } else {
    drag.snap = null;
    dragHeight.value = Math.max(min, Math.min(max, desired));
  }
}
async function finishPull(event: PointerEvent) {
  if (!drag || drag.id !== event.pointerId) return;
  if (moved && !resizing.value && (drag.folded || drag.stageHidden || props.view.mode === 'collapsed')) {
    const distance = event.clientY - drag.startY;
    if (Math.abs(distance) >= 16) {
      if (distance < 0) emit('update:folded', true);
      else expandNext();
    }
  } else if (moved) movePull(event);
  const settledAtMembers = drag.snap === 'min' || moved && drag.upward && memberBlend.value > 0;
  if (drag.snap === 'max') {
    changeHeight(maximumHeight.value);
    props.view.height = 'max';
    if (drag.baseY !== null && event.clientY - drag.baseY >= maximumHeight.value + 96) props.view.expanded = true;
  } else if (moved && !settledAtMembers && dragHeight.value !== null) changeHeight(dragHeight.value);
  const memberEdge = drag.membersY !== null && drag.baseY !== null ? drag.membersY - drag.baseY : membersOnlyHeight;
  drag = undefined;
  clearTimeout(foldIdleTimer);
  foldHint.value = moved ? 'flat' : undefined;
  // 交接区内松手时，从当前透明度和高度继续收拢，避免先闪回完整画面。
  if (settledAtMembers && memberBlend.value > 0 && memberBlend.value < 1 && dragHeight.value !== null) {
    const startHeight = dragHeight.value, startBlend = memberBlend.value;
    const duration = motionDurationMs(getComputedStyle(panel.value!).getPropertyValue('--motion-feedback-duration'));
    if (duration > 0 && !motionPreference?.matches) {
      const start = performance.now();
      const advance = (now: number) => {
        const remaining = Math.max(0, 1 - Math.max(0, now - start) / duration) ** 2;
        dragHeight.value = memberEdge + (startHeight - memberEdge) * remaining;
        memberBlend.value = 1 - (1 - startBlend) * remaining;
        if (remaining > 0) settleFrame = requestAnimationFrame(advance);
        else void endResize(true);
      };
      settleFrame = requestAnimationFrame(advance);
      return;
    }
  }
  await endResize(settledAtMembers);
}
async function endResize(settledAtMembers: boolean) {
  settleFrame = 0;
  if (settledAtMembers) emit('update:stageHidden', true);
  memberBlend.value = 0;
  dragHeight.value = null;
  await nextTick();
  if (!drag) resizing.value = false;
}
function cancelPull(restore = false) {
  stopMemberSettle();
  clearTimeout(foldIdleTimer);
  if (drag) {
    foldHint.value = 'flat';
    moved = true;
    if (restore) {
      emit('update:folded', drag.folded);
      emit('update:stageHidden', drag.stageHidden);
    }
  }
  drag = undefined;
  memberBlend.value = 0;
  dragHeight.value = null;
  resizing.value = false;
}
function expandNext() {
  if (props.folded) emit('update:folded', false);
  else if (props.stageHidden) emit('update:stageHidden', false);
  else if (props.view.shares[0]) props.view.select(props.view.shares[0].participant.identity);
}
function clickHandle(event: MouseEvent) {
  if (!moved || event.detail === 0) {
    if (foldAction.value.direction === 'up') emit('update:stageHidden', true);
    else if (foldAction.value.direction === 'down') expandNext();
  }
  moved = false;
}
function nudgeHeight(event: KeyboardEvent, delta: number) {
  event.preventDefault();
  if (props.active && !props.folded) changeHeight(height.value + delta);
  else if (delta > 0) expandNext();
  else if (!props.folded) emit('update:folded', true);
}
watch(() => [props.view.mode, props.view.focused, props.view.expanded, props.hidden, props.room], () => cancelPull());
watch(() => [props.active, props.view.expanded, props.room], stopModeMotion);

const sizing = computed(() => {
  const maxHeight = Math.max(0, stageHeight.value);
  const count = props.view.displayed.length;
  if (props.detached && !focus.value && !singleStage.value && detachedGrid.value.width >= compactGridMinWidth) {
    return detachedGrid.value;
  }
  let fitted: { width: number; columns: number } | undefined;
  for (let rows = 1; rows <= Math.min(count, props.detached || props.view.expanded ? 3 : 2); rows++) {
    const columns = Math.ceil(count / rows);
    const tileWidth = Math.floor(Math.min((width.value - gridGap * (columns - 1)) / columns,
      (maxHeight - gridGap * (rows - 1)) / rows * gridAspect));
    // 三、四路优先使用两列，浅窗口里单排明显更大时再采用单排。
    if ((count === 3 || count === 4) && columns === 2 && tileWidth >= 210 && (!fitted || tileWidth >= fitted.width * .85)) {
      return { width: tileWidth, columns };
    }
    if (tileWidth >= 210 && (!fitted || tileWidth > fitted.width)) fitted = { width: tileWidth, columns };
  }
  if (fitted) return fitted;
  const rows = count > 2 && maxHeight >= 322 ? 2 : 1;
  // 空间不足时保留横向浏览，只在垂直方向受限时缩小卡片。
  return { width: Math.floor(Math.min((maxHeight - gridGap * (rows - 1)) / rows * gridAspect, Math.max(180, width.value - 56))),
    columns: Math.max(1, Math.ceil(count / rows)) };
});
const gridStyle = computed(() => ({
  '--view-grid-width': `${sizing.value.columns * (sizing.value.width + gridGap) - gridGap}px`,
  '--view-grid-tracks': sizing.value.columns * 2,
  '--view-grid-gap': `${gridGap}px`,
  '--view-tile-height': `${sizing.value.width / gridAspect}px`,
}));
const detachedGridColumns = computed(() => props.detached && props.active && !props.folded && !cardsOnly.value
  && !focus.value && !singleStage.value ? sizing.value.columns : 0);
watch(detachedGridColumns, async (columns, previous, onCleanup) => {
  const element = stage.value;
  if (!element || !columns || !previous || !detachedResizing.value || motionPreference?.matches
      || element.ownerDocument.documentElement.classList.contains('is-restoring-layout')) {
    stopGridMotion();
    return;
  }
  const tiles = [...element.querySelectorAll<HTMLElement>('.viewing-tile:not([inert])')];
  const before = tiles.map(tile => tile.getBoundingClientRect());
  stopGridMotion();
  let superseded = false;
  onCleanup(() => { superseded = true; });
  await nextTick();
  if (superseded || !element.isConnected || motionPreference?.matches
      || element.ownerDocument.documentElement.classList.contains('is-restoring-layout')) return;
  const style = element.ownerDocument.defaultView!.getComputedStyle(element);
  const duration = motionDurationMs(style.getPropertyValue('--motion-feedback-duration'));
  if (!duration) return;
  const after = tiles.map(tile => tile.getBoundingClientRect());
  tiles.forEach((tile, index) => {
    if (!tile.isConnected || tile.inert) return;
    const from = before[index]!;
    const to = after[index]!;
    const x = from.left + (from.width - to.width) / 2 - to.left;
    const y = from.top + (from.height - to.height) / 2 - to.top;
    const distance = Math.hypot(x, y);
    if (distance < 1) return;
    // 换列只衔接一小段位置，格子的尺寸仍随窗口立即更新。
    const offset = Math.min(1, 24 / distance);
    gridAnimations.push(tile.animate([{ translate: `${x * offset}px ${y * offset}px` }, { translate: '0px 0px' }],
      { duration, easing: style.getPropertyValue('--motion-ease').trim() }));
  });
});
const narrowGrid = computed(() => !focus.value && !singleStage.value && sizing.value.width <= 640);
function qualityForShare(share: ViewedShare) {
  if (focus.value || singleStage.value) return VideoQuality.HIGH;
  if (!narrowGrid.value) return VideoQuality.MEDIUM;
  if (share.key !== props.view.focused) return VideoQuality.LOW;
  const layers = share.participant.getTrackPublication(Track.Source.ScreenShare)?.trackInfo?.layers;
  // 双层共享的主层也可能标为 MEDIUM，只有同时发布 HIGH 才能在窄网格保留中层。
  return layers?.some(layer => layer.quality === VideoQuality.HIGH)
    && layers.some(layer => layer.quality === VideoQuality.MEDIUM) ? VideoQuality.MEDIUM : VideoQuality.LOW;
}

function tileStyle(index: number) {
  if (focus.value || singleStage.value) return {
    width: `${width.value}px`, height: props.detached ? '100%' : `${stageHeight.value}px`,
  };
  const { width: tileWidth, columns } = sizing.value;
  const remaining = props.view.displayed.length % columns;
  // 不满一行时，两边各留半列宽。卡片顺序仍按行从左到右。
  const start = remaining && index === props.view.displayed.length - remaining ? columns - remaining + 1 : undefined;
  return { width: `${tileWidth}px`, height: `${tileWidth / gridAspect}px`, gridColumnStart: start };
}

function elapsed(share: ViewedShare) {
  const seconds = Math.max(0, Math.floor((now.value - share.observedAt) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, '0');
  return (hours ? hours + ':' : '') + minutes + ':' + String(seconds % 60).padStart(2, '0');
}

function toggleExpanded() {
  props.view.expanded = !props.view.expanded;
}

function toggleMembers() {
  props.view.membersVisible = props.view.expanded || !props.view.membersVisible;
  props.view.expanded = false;
}

function select(share: ViewedShare) {
  if (props.view.mode !== 'focus' && !props.view.select(share.participant.identity)) return;
  props.view.membersVisible = false;
  props.view.height = 'max';
}

function stepFocus(direction: -1 | 1) {
  const { shares, focused } = props.view;
  const current = shares.findIndex(share => share.key === focused);
  if (current < 0 || shares.length < 2) return;
  const next = shares[(current + direction + shares.length) % shares.length];
  props.view.select(next.participant.identity);
}

let lastLayoutWheelAt = -Infinity;
function layoutWheel(event: WheelEvent) {
  if (drawing.value || (event.target as Element).closest('.member-audio-controls, .annotation-brush-panel')) return;
  if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
  const now = performance.now();
  if (now - lastLayoutWheelAt >= 160) {
    if (!focus.value || props.view.shares.length < 2) return;
    if (mini.value) stepFocus(event.deltaY > 0 ? 1 : -1);
    else props.view.grid();
  }
  lastLayoutWheelAt = now;
  event.preventDefault();
  event.stopPropagation();
}

function onWindowKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat) return;
  // 弹窗隔离了背景时，焦点即使落回页面也不能操作观看区。
  if (panel.value?.closest('[inert]')) return;
  escape(event);
}

function escape(event: KeyboardEvent) {
  if (drawing.value) {
    drawing.value = false;
    // 退出绘制后让键盘回到画面，否则画笔按钮的焦点会使下沿一直展开。
    if (props.detached) stage.value?.querySelector<HTMLElement>('.viewing-tile:not([inert]) .viewing-surface')?.focus({ preventScroll: true });
  } else if (props.view.expanded) props.view.expanded = false;
  else if (props.detached) collapseWatching();
  else props.view.collapse();
  event.preventDefault();
}

function trapFocus(event: KeyboardEvent) {
  if (!props.view.expanded || cardsOnly.value || !panel.value) return;
  const elements = [...panel.value.querySelectorAll<HTMLElement>('button:not(:disabled), [tabindex="0"]')]
    .filter(element => element.getClientRects().length > 0);
  const next = event.shiftKey ? elements.at(-1) : elements[0];
  const edge = event.shiftKey ? elements[0] : elements.at(-1);
  if (next && panel.value.ownerDocument.activeElement === edge) { next.focus(); event.preventDefault(); }
}

// 只在同一共享从成员卡进入观看区或返回时衔接画面。视频仍由 ParticipantCard 绑定和释放。
const canMovePicture = computed(() => props.videoActive && !props.detached && !props.view.expanded && !props.folded
  && !props.hidden && !props.reconnecting && !resizing.value && !drawing.value);
const pictureState = [() => props.view.mode, () => props.view.focused, () => props.room, canMovePicture] as const;
watch(pictureState, async ([mode, key, room, allowed], [previous, oldKey, oldRoom], onCleanup) => {
  const root = panel.value;
  if (!root || !allowed || room !== oldRoom || motionPreference?.matches || mode === previous && key === oldKey) return;
  const moves: { id: string; key: number; from: DOMRect; entering: boolean }[] = [];
  const tile = (id: number) => root.querySelector<HTMLElement>(`.viewing-tile[data-view-key="${id}"]:not([inert])`);
  const card = (id: string) => root.querySelector<HTMLElement>(`.member-card[data-scroll-key="${CSS.escape(id)}"]`);
  for (const share of props.view.shares) {
    const wasOnStage = previous === 'grid' || previous === 'focus' && share.key === oldKey;
    const entering = mode === 'grid' || mode === 'focus' && share.key === key;
    if (entering === wasOnStage) continue;
    const source = entering ? card(share.participant.identity) : tile(share.key);
    const from = source?.querySelector('video.is-video-ready')?.getBoundingClientRect();
    if (from?.width && from.height && from.right > 0 && from.left < root.ownerDocument.documentElement.clientWidth) {
      moves.push({ id: share.participant.identity, key: share.key, from, entering });
    }
  }
  if (!moves.length) return;
  let cancelled = false;
  const animations = new Set<Animation>();
  onCleanup(() => {
    cancelled = true;
    for (const animation of animations) animation.cancel();
  });
  await nextTick();
  if (cancelled || !root.isConnected) return;
  const duration = previous === mode ? '--motion-expand-duration' : '--motion-layout-duration';
  for (const { id, key, from, entering } of moves) {
    const target = entering ? tile(key) : card(id);
    const video = target?.querySelector<HTMLVideoElement>('.participant-media:not(.is-remote-control) video');
    if (!video) continue;
    const animation = animateFromBounds(video, from, duration);
    if (!animation) continue;
    animations.add(animation);
    const release = () => animations.delete(animation);
    void animation.finished.then(release, release);
  }
});

watch(() => props.view.mode, async (mode, previous) => {
  // 小窗切换直接落到目标布局，由画面淡入衔接。
  if (props.detached) return;
  const element = panel.value;
  const tile = props.active && mode !== 'collapsed' && previous !== 'collapsed' && props.view.shares.length > 1
    ? element?.querySelector<HTMLElement>(`.viewing-tile[data-view-key="${props.view.focused}"]`) : undefined;
  // 折返时以画面当前可见的坐标为起点，视频按原比例显示。
  const from = tile?.getBoundingClientRect();
  stopModeMotion();
  const current = modeGeneration;
  if (!element || !tile || !from || motionPreference?.matches) return;
  await nextTick();
  if (current !== modeGeneration || !tile.isConnected || tile.inert || props.view.mode !== mode
      || motionPreference?.matches || element.ownerDocument.documentElement.classList.contains('is-restoring-layout')) return;
  const to = tile.getBoundingClientRect();
  const x = from.left + from.width / 2 - to.left - to.width / 2;
  const y = from.top + from.height / 2 - to.top - to.height / 2;
  const style = element.ownerDocument.defaultView!.getComputedStyle(element);
  const duration = motionDurationMs(style.getPropertyValue('--motion-layout-duration'));
  if (!duration || !from.width || !from.height || !to.width || !to.height) return;
  const fromFrame: Keyframe = { translate: `${x}px ${y}px` };
  const toFrame: Keyframe = { translate: '0px 0px' };
  // 占满窗口常态关闭尺寸过渡，手动切换模式时才补上同一段宽高变化。
  if (props.view.expanded) {
    Object.assign(fromFrame, { width: `${from.width}px`, height: `${from.height}px` });
    Object.assign(toFrame, { width: `${to.width}px`, height: `${to.height}px` });
  } else if (Math.abs(x) < 1 && Math.abs(y) < 1) return;
  const animation = tile.animate([fromFrame, toFrame],
    { duration, easing: style.getPropertyValue('--motion-ease').trim() });
  modeAnimation = animation;
  void animation.finished.then(() => { if (modeAnimation === animation) modeAnimation = undefined; }, () => {});
}, { flush: 'pre' });

watch(() => props.active, (active) => {
  if (clock) clearInterval(clock);
  now.value = performance.now();
  if (active) clock = setInterval(() => { now.value = performance.now(); }, 1000);
}, { immediate: true });
watch(() => props.view.expanded, async () => {
  const element = panel.value;
  const before = element?.getBoundingClientRect();
  const surfaces = element ? [...element.querySelectorAll<HTMLElement>('.viewing-stage, .viewing-tile')]
    .map(surface => ({ surface, bounds: surface.getBoundingClientRect() })) : [];
  stopPanelMotion();
  const generation = ++panelGeneration;
  if (!element || !before || !props.active) return;
  framing.value = true;
  await nextTick();
  if (generation !== panelGeneration || !element.isConnected) return;
  const owner = element.ownerDocument.defaultView!;
  const after = element.getBoundingClientRect();
  const style = owner.getComputedStyle(element);
  if (motionPreference?.matches || element.ownerDocument.documentElement.classList.contains('is-restoring-layout')
    || typeof element.animate !== 'function' || Math.abs(before.top - after.top) < 1 && Math.abs(before.height - after.height) < 1) {
    framing.value = false;
    return;
  }
  const top = Number.parseFloat(style.top) || 0;
  // 外框负责高度，单画面的横向衔接留在内部，避免触发面板自身的尺寸观察器。
  const active = element.animate([
    { top: `${top + before.top - after.top}px`, height: `${before.height}px` },
    { top: `${top}px`, height: `${after.height}px` },
  ], { duration: motionDurationMs(style.getPropertyValue('--motion-layout-duration')),
    easing: style.getPropertyValue('--motion-ease').trim() });
  panelAnimation = active;
  const frames = surfaces.filter(item => item.surface.isConnected).map(({ surface, bounds }) => {
    const end = surface.getBoundingClientRect();
    const startFrame: Keyframe = { height: `${bounds.height}px` };
    const endFrame: Keyframe = { height: `${end.height}px` };
    if (focus.value && Math.abs(bounds.width - end.width) >= 1) {
      startFrame.width = `${bounds.width}px`;
      endFrame.width = `${end.width}px`;
      if (surface === stage.value) {
        startFrame.left = `${bounds.left - end.left}px`;
        endFrame.left = '0px';
      }
    }
    return { surface, startFrame, endFrame };
  });
  contentAnimations = frames.map(({ surface, startFrame, endFrame }) => surface.animate([startFrame, endFrame],
    { duration: motionDurationMs(style.getPropertyValue('--motion-layout-duration')),
      easing: style.getPropertyValue('--motion-ease').trim() }));
  active.finished.then(() => { if (panelAnimation === active) stopPanelMotion(); }, () => {});
}, { flush: 'pre' });
onMounted(() => {
  const owner = panel.value!.ownerDocument.defaultView!;
  // 让菜单和聊天先处理 Esc，主窗和弹出的观看窗各自只接收本窗口剩下的按键。
  watch(() => props.active && props.videoActive && !cardsOnly.value, (watching, _, onCleanup) => {
    if (!watching) return;
    owner.addEventListener('keydown', onWindowKeydown);
    onCleanup(() => owner.removeEventListener('keydown', onWindowKeydown));
  }, { immediate: true });
  if (props.detached) {
    stopWindowRestore = observeWindowLayoutRestore(owner).stop;
    const bridge = owner.lycanViewerWindow;
    if (bridge) {
      // 从网格聚焦会复用现有视频，此时不一定再触发视频的 resize 事件。
      watch(singleStage, readVideoAspect, { immediate: true, flush: 'post' });
      watch([manuallyCollapsed, watchingAspect], ([cards, aspect]) => {
        void bridge.layout(cards ? 'cards' : aspect ? 'single' : 'regular', aspect).catch(() => {
          if (owner.closed) return;
          if (cards) manuallyCollapsed.value = false;
          emit('notice', '未能调整观看窗口，请拖动窗框调整。');
        });
      }, { immediate: true });
    }
  }
  motionPreference = owner.matchMedia('(prefers-reduced-motion: reduce)');
  motionPreference.addEventListener('change', reducePanelMotion);
});
onScopeDispose(() => {
  membersAnimation?.cancel();
  cancelStageHandoff();
  stopMemberSettle();
  clearTimeout(foldIdleTimer);
  stopWindowRestore?.();
  panelGeneration++;
  stopPanelMotion();
  stopModeMotion();
  stopGridMotion();
  if (clock) clearInterval(clock);
  motionPreference?.removeEventListener('change', reducePanelMotion);
});
</script>

<template>
  <section ref="panel" :id="detached ? undefined : 'inline-call-view'" class="call-viewing-panel" :class="{ 'is-detached': detached, 'is-expanded': active && view.expanded && !cardsOnly, 'is-resizing': resizing, 'is-detached-resizing': detachedResizing, 'is-collapsed': !active, 'is-framing': framing, 'is-cards-only': cardsOnly, 'is-stage-restoring': restoringDetachedStage }"
    :aria-label="active ? '共享观看区' : undefined" @keydown.tab="trapFocus">
    <div ref="stage" class="viewing-stage" @wheel.capture="layoutWheel" @resize.capture="readVideoAspect" :class="{ 'is-focus-stage': focus && (!cardsOnly || outgoingStageHeight !== null), 'is-single-stage': singleStage }"
      :style="{ height: (outgoingStageHeight ?? (active && !folded && !cardsOnly ? stageHeight : 0)) + 'px', opacity: memberBlend ? 1 - memberBlend : undefined,
        '--annotation-panel-height': `max(0px, ${stageHeight - 38}px)` }" :inert="!active || folded || detachedCardsVisible"
      :aria-hidden="detachedCardsVisible || undefined">
      <span v-if="reconnecting && !cardsOnly" class="viewing-reconnecting" role="status">正在重连…</span>
      <HorizontalScroll label="共享画面网格">
        <TransitionGroup v-if="active && (!cardsOnly || outgoingStageHeight !== null)" name="view-tile" tag="div" class="viewing-grid"
          :class="{ 'is-focus': focus, 'is-single': singleStage, 'is-multiple': view.displayed.length > 1 }" :style="gridStyle"
          @before-leave="($event as HTMLElement).inert = true">
          <div v-for="(share, index) in view.displayed" :key="share.key" class="viewing-tile" :data-view-key="share.key" :style="tileStyle(index)"
            :class="{ 'is-annotating': drawing && drawingTarget?.key === share.key }">
            <div class="viewing-surface" role="button" tabindex="0"
              :aria-label="focus ? '放大聚焦画面' : '聚焦' + share.participant.name"
              @click="select(share)" @dblclick="toggleWatchingSize" @keydown.enter.self.prevent="select(share)" @keydown.space.self.prevent="select(share)">
              <ParticipantCard :participant="share.participant" :revision="revision" variant="viewer"
                :view-active="videoActive"
                :avatar="avatar(share.participant.identity)" :is-local="share.participant === room?.localParticipant"
                :recording-elapsed="recordingElapsed"
                :is-listening="listening" :input-blocked="true" :show-fullscreen="false"
                :private-control="privateControl(share.participant.identity)" :view-quality="qualityForShare(share)"
                :view-quality-under-limit="narrowGrid ? VideoQuality.LOW : undefined"
                :annotation-mode="drawing && drawingTarget?.key === share.key"
                @video-ready="revealDetachedStage"
                @notice="emit('notice', $event)" />
            </div>
            <slot v-if="focus && !detached" name="control" :identity="share.participant.identity" />
            <div class="viewing-actions keep-hover-motion">
              <span class="viewing-caption"><span :title="share.participant.name">{{ share.participant.name || share.participant.identity }}</span>
                <time v-if="!mini" aria-label="本次共享时长">{{ elapsed(share) }}</time>
                <ViewingConnectionStatus v-if="!mini && (detached || share.participant !== room?.localParticipant)" :compact="!detached" :participant="share.participant" :local="share.participant === room?.localParticipant"
                  :revision="revision" :snapshot="snapshot" :active="videoActive && !folded && !reconnecting" />
              </span>
              <button v-if="!mini && focus && !view.expanded && detachedMembersFit" type="button" class="viewing-expand-members"
                :aria-label="view.membersVisible ? '收起成员' : '展开成员'" :aria-expanded="view.membersVisible"
                @click="toggleMembers"><ChevronDown :size="16" /></button>
              <div class="viewing-action-buttons">
                <slot v-if="focus && detached && !mini" name="control" :identity="share.participant.identity" />
                <AnnotationBrushPicker v-if="!mini && drawingTarget?.key === share.key" above :drawing="drawing"
                  :owner="share.participant.identity" :sid="drawingTarget.sid"
                  @toggle="drawing = !drawing" />
                <MemberAudioControls v-if="focus && listening && share.participant !== room?.localParticipant && screenAudioPublication(share.participant)?.track"
                  :name="share.participant.name || share.participant.identity"
                  :media="{ kind: 'share', volume: shareVolume(share.participant.identity) }"
                  @toggle-media="emit('toggleShareAudio', share.participant.identity)" @change-media="emit('changeShareVolume', share.participant.identity, $event)" />
                <button v-if="mini" type="button" aria-label="放大观看窗口" title="放大观看窗口" @click="toggleWatchingSize"><Maximize2 :size="15" /></button>
                <button v-else type="button" :aria-label="focus ? '查看全部共享画面' : '返回聚焦画面'"
                  :title="focus ? '点击查看全部共享画面' : '返回聚焦画面'" :disabled="!focus && !view.focusedShare"
                  @click="focus ? view.grid() : view.focusedShare && view.select(view.focusedShare.participant.identity)">
                  <Grid2X2 v-if="focus" :size="15" /><RectangleHorizontal v-else :size="15" />
                </button>
                <button v-if="!detached" type="button" :aria-label="view.expanded ? '恢复观看布局' : '占满窗口'"
                  :title="view.expanded ? '恢复观看布局' : '占满窗口'" :aria-pressed="view.expanded" @click="toggleExpanded"><Minimize2 v-if="view.expanded" :size="15" /><Maximize2 v-else :size="15" /></button>
                <button type="button" :aria-label="detached ? '返回主界面' : '弹出观看区'" :title="detached ? '返回主界面' : '弹出观看区'"
                  @click="detached ? emit('return') : emit('detach')"><ArrowLeft v-if="detached" :size="15" /><ExternalLink v-else :size="15" /></button>
                <button v-if="detached" type="button" :aria-label="mini ? '查看成员卡片' : '收起共享画面'" :title="mini ? '查看成员卡片' : '收起共享画面'"
                  @click="collapseWatching"><ChevronsUp :size="15" /></button>
                <button v-else type="button" aria-label="退出观看" title="退出观看" @click="view.collapse()"><X :size="15" /></button>
              </div>
            </div>
          </div>
        </TransitionGroup>
      </HorizontalScroll>
      <template v-if="active && !cardsOnly && focus && !reconnecting && view.shares.length > 1">
        <button class="viewing-step is-previous" type="button" aria-label="上一个共享画面" @click="stepFocus(-1)"><ChevronLeft :size="18" /></button>
        <button class="viewing-step is-next" type="button" aria-label="下一个共享画面" @click="stepFocus(1)"><ChevronRight :size="18" /></button>
      </template>
    </div>
    <Transition name="layout-reveal" :css="!detached && !resizing"
      :on-enter="detached ? animateWatchingMembers : undefined" :on-leave="detached ? animateWatchingMembers : undefined"
      @before-enter="($event as HTMLElement).inert = false" @before-leave="($event as HTMLElement).inert = true"
      @after-enter="watchingMembersMotion = false" @after-leave="watchingMembersMotion = false">
      <div v-show="showMembers || restoringDetachedStage || memberBlend > 0" class="layout-reveal" :class="{ 'is-blending-members': memberBlend > 0 }"
        :style="memberBlend ? { opacity: memberBlend } : undefined" :inert="memberBlend > 0">
        <div class="layout-reveal-inner">
          <div class="viewing-members-panel">
            <slot :previews-mounted="showMembers || restoringDetachedStage || watchingMembersMotion" />
          </div>
        </div>
      </div>
    </Transition>
  </section>
  <template v-if="!hidden && !detached && !view.expanded">
    <button type="button" class="viewing-fold" aria-controls="inline-call-view"
      :aria-label="foldAction.label" :aria-expanded="!folded" :data-hover-direction="foldAction.direction ?? 'up'" :data-direction="foldHint"
      @pointerenter="!drag && (foldHint = undefined)" @focus="!drag && (foldHint = undefined)"
      @pointerdown="startPull" @pointermove="movePull" @pointerup="finishPull" @pointercancel="cancelPull(true)" @lostpointercapture="drag && cancelPull(true)"
      @click="clickHandle" @keydown.up="nudgeHeight($event, -20)" @keydown.down="nudgeHeight($event, 20)">
      <svg width="22" height="10" viewBox="0 0 22 10" aria-hidden="true"><path d="M2 5 L11 5 L20 5" /></svg>
    </button>
    <span class="viewing-fold-strip" aria-hidden="true" :class="{ 'is-under-focus': active && focus && !showMembers && !folded }"
      :style="memberBlend ? { '--member-blend': memberBlend * 100 + '%' } : undefined" />
  </template>
</template>
