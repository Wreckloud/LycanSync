import { VideoQuality, type RemoteTrackPublication } from 'livekit-client';

interface ViewDemand { element: HTMLVideoElement; reason: 'visible' | 'inactive' | 'window-hidden' | 'offscreen' | null; quality: VideoQuality;
  qualityUnderLimit?: VideoQuality; onNetworkPause?: (paused: boolean) => void }
interface ViewingState { demands: Set<ViewDemand>; revision: number; pausePreviews?: boolean; limit?: VideoQuality; recoveryRefreshes?: number }
const viewingDemands = new WeakMap<RemoteTrackPublication, ViewingState>();
const qualityNames = { [VideoQuality.LOW]: 'low', [VideoQuality.MEDIUM]: 'medium', [VideoQuality.HIGH]: 'high' } as const;

function visibleQuality(visible: ViewDemand[], limit?: VideoQuality) {
  return visible.reduce<VideoQuality | null>((highest, demand) => {
    const quality = limit === undefined ? demand.quality
      : Math.min(demand.quality, demand.qualityUnderLimit ?? limit, limit) as VideoQuality;
    return highest === null || quality > highest ? quality : highest;
  }, null);
}

function updateViewing(publication: RemoteTrackPublication, state: ViewingState) {
  state.revision++;
  const visible = [...state.demands].filter((demand) => isForwarded(demand, state));
  const quality = visibleQuality(visible, state.limit);
  if (quality !== null) publication.setVideoQuality(quality);
  // 保留订阅及轨道；SDK 重连时会重发此设置，dynacast 按全房间需求暂停发送层。
  publication.setEnabled(visible.length > 0);
  for (const demand of state.demands) demand.onNetworkPause?.(demand.reason === 'visible' && Boolean(state.pausePreviews));
}

function isForwarded(demand: ViewDemand, state: ViewingState) {
  return demand.reason === 'visible' && !(state.pausePreviews && demand.onNetworkPause);
}

export function screenShareViewRevision(publication: RemoteTrackPublication) {
  return viewingDemands.get(publication)?.revision;
}

export function screenShareViewKinds(publication: RemoteTrackPublication) {
  const visible = [...(viewingDemands.get(publication)?.demands ?? [])].filter(demand => demand.reason === 'visible');
  return { primary: visible.some(demand => !demand.onNetworkPause), preview: visible.some(demand => demand.onNetworkPause) };
}

export function limitScreenShareReceiving(publication: RemoteTrackPublication, pausePreviews: boolean, limit?: VideoQuality) {
  let state = viewingDemands.get(publication);
  if (!state) { state = { demands: new Set(), revision: 0 }; viewingDemands.set(publication, state); }
  const pauseChanged = Boolean(state.pausePreviews) !== pausePreviews;
  if (!pauseChanged && state.limit === limit) return;
  state.pausePreviews = pausePreviews;
  state.limit = limit;
  // 最低层仍按原画质接收，保留停帧恢复观察。新打开的主画面会读取已保存的上限。
  if (!pauseChanged && [...state.demands].every(demand => demand.reason !== 'visible' || demand.quality === VideoQuality.LOW)) return;
  updateViewing(publication, state);
}

export function syncScreenShareViewing(publication: RemoteTrackPublication) {
  let state = viewingDemands.get(publication);
  if (!state) { state = { demands: new Set(), revision: 0 }; viewingDemands.set(publication, state); }
  updateViewing(publication, state);
}

export function refreshVisibleScreenShare(publication: RemoteTrackPublication, signal: AbortSignal) {
  const state = viewingDemands.get(publication);
  if (signal.aborted || !state || !publication.isEnabled
    || ![...state.demands].some(demand => isForwarded(demand, state))) return false;
  const revision = state.revision;
  const finish = () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', finish);
    // 布局或可见性变化已重新应用观看需求，旧刷新不能覆盖它。
    if (state.revision === revision) updateViewing(publication, state);
  };
  const timer = setTimeout(finish, 170);
  signal.addEventListener('abort', finish, { once: true });
  state.recoveryRefreshes = (state.recoveryRefreshes ?? 0) + 1;
  publication.setEnabled(false);
  return true;
}

/** 读取已有观看需求，不创建订阅；计数不包含窗口标题、账号或来源标识。 */
export function readScreenShareViewing(publication: object) {
  const state = viewingDemands.get(publication as RemoteTrackPublication);
  if (!state) return null;
  const demands = [...state.demands];
  const visible = demands.filter(demand => demand.reason === 'visible');
  const forwarded = visible.filter(demand => isForwarded(demand, state));
  const quality = visibleQuality(forwarded, state.limit);
  return { revision: state.revision, registeredViews: demands.length, visibleViews: visible.length,
    inactiveViews: demands.filter(demand => demand.reason === 'inactive').length,
    hiddenWindowViews: demands.filter(demand => demand.reason === 'window-hidden').length,
    offscreenViews: demands.filter(demand => demand.reason === 'offscreen').length,
    requestedQuality: quality === null ? null : qualityNames[quality],
    ...(state.recoveryRefreshes !== undefined ? { recoveryRefreshes: state.recoveryRefreshes } : {}),
    ...(state.pausePreviews ? { networkPausedViews: visible.length - forwarded.length } : {}),
    ...(state.limit !== undefined ? { networkQualityLimit: qualityNames[state.limit] } : {}) };
}

export function isScreenShareViewVisible(publication: object, element: HTMLVideoElement) {
  const state = viewingDemands.get(publication as RemoteTrackPublication);
  if (!state) return null;
  return [...state.demands].some(demand => demand.element === element && isForwarded(demand, state));
}

export function observeScreenShareView(publication: RemoteTrackPublication, element: HTMLVideoElement,
  quality: VideoQuality, initiallyActive = true, onNetworkPause?: (paused: boolean) => void, qualityUnderLimit?: VideoQuality) {
  const page = element.ownerDocument;
  const viewWindow = page.defaultView;
  if (!viewWindow) throw new Error('screenShareViewWindowUnavailable');
  let disposed = false;
  let active = initiallyActive;
  let intersecting = element.getClientRects().length > 0;
  const demand: ViewDemand = { element, reason: null, quality, qualityUnderLimit, onNetworkPause };
  let state = viewingDemands.get(publication);
  if (!state) { state = { demands: new Set(), revision: 0 }; viewingDemands.set(publication, state); }
  const currentState = state;
  currentState.demands.add(demand);
  function updateVisibility() {
    if (disposed) return;
    const reason = !active ? 'inactive' : page.visibilityState === 'hidden' ? 'window-hidden' : !intersecting ? 'offscreen' : 'visible';
    if (demand.reason === reason) return;
    demand.reason = reason;
    updateViewing(publication, currentState);
  }
  // 每个观看位置使用所属窗口，主窗口隐藏不能暂停仍可见的独立窗。
  const observer = new viewWindow.IntersectionObserver((entries) => {
    // 此观察器只跟踪一个元素，同批通知以最后一次位置变化为准。
    const entry = entries.at(-1);
    if (disposed || entry?.target !== element) return;
    intersecting = entry.isIntersecting;
    updateVisibility();
  });
  observer.observe(element);
  page.addEventListener('visibilitychange', updateVisibility);
  viewWindow.addEventListener('pagehide', stop);
  updateVisibility();
  function stop() {
    if (disposed) return;
    disposed = true;
    observer.disconnect();
    page.removeEventListener('visibilitychange', updateVisibility);
    viewWindow!.removeEventListener('pagehide', stop);
    currentState.demands.delete(demand);
    // 隐藏窗口也会保留绑定。最后一个可见位置解绑时，等同轮新位置接手再决定是否暂停。
    if ([...currentState.demands].some(view => isForwarded(view, currentState))) {
      updateViewing(publication, currentState);
    } else {
      const revision = currentState.revision;
      queueMicrotask(() => {
        if (currentState.revision === revision) updateViewing(publication, currentState);
      });
    }
  }
  return {
    setActive(enabled: boolean) {
      if (disposed || active === enabled) return;
      active = enabled;
      updateVisibility();
    },
    setQuality(next: VideoQuality, nextUnderLimit?: VideoQuality) {
      if (disposed || (demand.quality === next && demand.qualityUnderLimit === nextUnderLimit)) return;
      demand.quality = next;
      demand.qualityUnderLimit = nextUnderLimit;
      updateViewing(publication, currentState);
    },
    stop,
  };
}
