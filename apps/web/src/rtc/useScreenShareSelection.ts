import { computed, nextTick, onScopeDispose, ref, watch, type Ref } from 'vue';
import { createNativeVideoSourceSelection, type NativeScreenSourceSelection } from '../components/nativeVideoSourceSelection';
import { DEFAULT_CUSTOM_SCREEN_SHARE_QUALITY, readScreenShareQuality, saveScreenShareQuality,
  type CustomScreenShareQuality, type ScreenShareQualityId } from './screenShareQuality';
import { canSelectNativeSource,
  resolveNativeScreenAudioCapability, shouldShareAudioInNativeSelection, type NativeScreenAudioMode } from './nativeScreenAudioMode';
import { readScreenSharePreferences, type ScreenSharePreferences } from '../settings/screenSharePreferences';

type SelectionDesktop = Pick<NonNullable<Window['lycanDesktop']>, 'listNativeVideoSources' | 'getNativeVideoSourceThumbnails'
  | 'cancelNativeVideoSourceThumbnails' | 'prepareNativeVideoSource' | 'reportCapturePickerTiming' | 'getCurrentActivity'>;
type NativeCapabilities = Promise<Record<string, { available: boolean; reason: string }>>;

interface ScreenShareSelectionOptions {
  desktop?: SelectionDesktop;
  sourcesElement(): HTMLElement | null | undefined;
  room(): object | null;
  sharing(): boolean;
  activity(): DetectedActivity | null;
  notice: Ref<string>;
}

// 只持有选窗草稿、静态预览与偏好；采集、发布和录制仍由各自会话负责。
export function useScreenShareSelection(options: ScreenShareSelectionOptions) {
  const { desktop, notice } = options;
  let disposed = false;
  const captureRequest = ref<{ sources: ReturnType<typeof createNativeVideoSourceSelection>['options'];
    quality: ScreenShareQualityId; customQuality: CustomScreenShareQuality } | null>(null);
  const captureSourceType = ref<'window' | 'screen'>('window');
  const captureQuality = ref<ScreenShareQualityId>('standard');
  const captureCustomQuality = ref<CustomScreenShareQuality>({ ...DEFAULT_CUSTOM_SCREEN_SHARE_QUALITY });
  const selectedCaptureSourceId = ref('');
  const captureFollowGameAvailable = ref(false);
  const captureSourceNotice = ref('');
  let lastCaptureSourceType: 'window' | 'screen' = 'window';
  restoreCapturePreferences();

  function restoreCapturePreferences() {
    try {
      const quality = readScreenShareQuality();
      const sourceType = localStorage.getItem('lycansync.capture-source-type') === 'screen' ? 'screen' : 'window';
      captureQuality.value = quality.quality;
      captureCustomQuality.value = quality.customQuality;
      lastCaptureSourceType = sourceType;
    } catch {
      // 偏好不可读不能阻止主界面启动；未读完之前不覆盖默认选择。
      notice.value = '无法读取上次的共享设置，暂用标准画质和窗口共享。';
    }
  }

  let lastNativeSelection: { discoveryId: string; sourceId: string } | undefined;
  let currentNativeDiscoveryId = '';
  let awaitingSourceSelection = false;
  const captureAudioCapabilityReady = ref(false);
  const captureAudioCapabilityFailed = ref(false);
  const captureAudioMode = ref<NativeScreenAudioMode>('unavailable');
  const captureShareAudio = ref(false);
  const preferredAudioMode = ref<NativeScreenAudioMode>();
  const processShareAudioPreference = ref(false);
  try {
    processShareAudioPreference.value = localStorage.getItem('lycansync.screen-share-audio.process') === 'true';
  } catch {
    notice.value ||= '无法读取上次的共享音频设置。';
  }
  const preferredShareAudio = computed(() => Boolean(preferredAudioMode.value && audioPreference(preferredAudioMode.value)));
  const NATIVE_SOURCE_REFRESH_INTERVAL_MS = 750;
  const QUICK_SHARE_TIMEOUT_MS = 15_000;
  const quickShareWaiting = ref(false);
  let cancelPendingQuickShare: (() => void) | undefined;

  function audioPreference(mode: NativeScreenAudioMode) {
    // 整机声音包含通话声，每次共享都需明确开启，不能继承本机历史授权。
    return mode === 'process' && processShareAudioPreference.value;
  }
  function rememberShareAudio(mode: NativeScreenAudioMode | undefined, enabled: boolean) {
    if (mode !== 'process') return;
    processShareAudioPreference.value = enabled;
    try { localStorage.setItem('lycansync.screen-share-audio.process', String(enabled)); }
    catch { notice.value = '共享音频设置未能保存，下次启动可能恢复原设置。'; }
  }
  async function refreshShareAudioMode(capabilities: NativeCapabilities) {
    const audio = await resolveNativeScreenAudioCapability(capabilities);
    if (!disposed) preferredAudioMode.value = audio.mode;
    return audio;
  }
  function cancelQuickShare() {
    cancelPendingQuickShare?.();
  }
  let nativeSourceChooser: ReturnType<typeof createNativeVideoSourceSelection> | undefined;
  let nativeThumbnailPickerId: string | undefined;
  const nativeSourceChooserGeneration = ref(0);
  let nativeSourceChooserOpenedAt = 0;
  let nativeSourcePreviewReported = false;
  let visiblePreviewReported = '';
  let selectedPreviewReported = '';
  let sourceSelectedAt = 0;
  const renderedPreviews = new Set<string>();
  let nativeSourceRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let nativeSourceRefresh: { promise: Promise<void> } | undefined;
  const nativeThumbnailRefresh = new Map<'window' | 'screen', { generation: number; promise: Promise<void> }>();
  const nativeSourceLoading = ref(false);
  const nativeSourceError = ref('');
  const captureSources = computed(() => captureRequest.value?.sources
    .filter((source) => source.type === captureSourceType.value) ?? []);
  function preselectSource() {
    const first = captureSources.value[0];
    if (!awaitingSourceSelection || !first) return;
    const previous = lastNativeSelection?.discoveryId === currentNativeDiscoveryId
      ? captureSources.value.find(source => source.id === lastNativeSelection?.sourceId) : undefined;
    selectedCaptureSourceId.value = (previous ?? first).id;
    awaitingSourceSelection = false;
  }

  function stopNativeSourceRefresh() {
    // 主进程取消无等待者的截图，页面同时作废仍与其他调用共享的结果。
    if (nativeThumbnailPickerId) desktop?.cancelNativeVideoSourceThumbnails(nativeThumbnailPickerId);
    nativeThumbnailPickerId = undefined;
    nativeSourceChooserGeneration.value++;
    if (nativeSourceRefreshTimer !== undefined) clearTimeout(nativeSourceRefreshTimer);
    nativeSourceRefreshTimer = undefined;
    nativeSourceLoading.value = false;
  }

  async function loadNativeSourceThumbnails(
    generation: number,
    chooser: ReturnType<typeof createNativeVideoSourceSelection>,
    visibleIds?: string[],
  ) {
    const sourceType = captureSourceType.value;
    if (!desktop || nativeThumbnailRefresh.get(sourceType)?.generation === generation || document.hidden
        || generation !== nativeSourceChooserGeneration.value || nativeSourceChooser !== chooser) return;
    const ids = visibleIds ?? readVisibleSourceIds();
    if (!ids) return;
    const requested = chooser.sourcesNeedingThumbnails(Date.now(), new Set(ids), selectedCaptureSourceId.value);
    if (!requested.length) return;
    const discoveryId = currentNativeDiscoveryId;
    // 窗口逐项交付，慢窗口不阻挡其他预览；主进程统一限制并发和子进程寿命。
    const batches = sourceType === 'window' ? requested.map(source => [source]) : [requested];
    const promise = Promise.all(batches.map(batch => desktop.getNativeVideoSourceThumbnails(batch, nativeThumbnailPickerId).then((thumbnails) => {
      if (!thumbnails.length || !captureRequest.value || generation !== nativeSourceChooserGeneration.value
          || nativeSourceChooser !== chooser || currentNativeDiscoveryId !== discoveryId) return;
      captureRequest.value = { ...captureRequest.value, sources: chooser.applyThumbnails(batch, thumbnails) };
    }).catch((error) => {
      console.error('共享来源缩略图更新失败', error);
    }))).then(() => {});
    // 两个分类独立等待；旧选择器的结果仍由代次和来源身份隔离。
    nativeThumbnailRefresh.set(sourceType, { generation, promise });
    try { await promise; }
    finally { if (nativeThumbnailRefresh.get(sourceType)?.promise === promise) nativeThumbnailRefresh.delete(sourceType); }
  }

  async function refreshNativeSources(
    generation: number,
    chooser: ReturnType<typeof createNativeVideoSourceSelection>,
  ) {
    if (nativeSourceRefresh) await nativeSourceRefresh.promise;
    if (!desktop || document.hidden || generation !== nativeSourceChooserGeneration.value || nativeSourceRefresh) return;
    const promise = (async () => {
      try {
        const snapshot = await desktop.listNativeVideoSources();
        if (generation !== nativeSourceChooserGeneration.value || nativeSourceChooser !== chooser
            || !captureRequest.value) return;
        if (currentNativeDiscoveryId && currentNativeDiscoveryId !== snapshot.discoveryId) chooser.replaceSources([]);
        const options = chooser.replaceSources(snapshot.sources);
        const firstSnapshot = !currentNativeDiscoveryId;
        if (currentNativeDiscoveryId && currentNativeDiscoveryId !== snapshot.discoveryId) {
          // helper 重启后来源标识不再可信，不能按同名窗口恢复选中。
          selectedCaptureSourceId.value = '';
          awaitingSourceSelection = false;
          captureSourceNotice.value = '共享来源已重新连接，请重新选择。';
        }
        currentNativeDiscoveryId = snapshot.discoveryId;
        if (selectedCaptureSourceId.value && !options.some((source) => source.id === selectedCaptureSourceId.value)) {
          selectedCaptureSourceId.value = '';
          captureSourceNotice.value = '所选窗口或屏幕已不可用，请重新选择。';
        }
        captureRequest.value = { ...captureRequest.value!, sources: options };
        preselectSource();
        for (const id of renderedPreviews) {
          if (!options.some(source => source.id === id && source.thumbnail)) renderedPreviews.delete(id);
        }
        nativeSourceLoading.value = false;
        nativeSourceError.value = '';
        await nextTick();
        if (firstSnapshot && generation === nativeSourceChooserGeneration.value && nativeSourceChooser === chooser) {
          desktop?.reportCapturePickerTiming?.('screenPickerSourcesReady', performance.now() - nativeSourceChooserOpenedAt,
            { pickerId: generation, sourceCount: captureSources.value.length, readyCount: 0 });
        }
        void loadNativeSourceThumbnails(generation, chooser);
      } catch (error) {
        if (generation !== nativeSourceChooserGeneration.value || nativeSourceChooser !== chooser
            || !captureRequest.value) return;
        nativeSourceLoading.value = false;
        if (!nativeSourceError.value) console.error('共享来源读取失败', error);
        nativeSourceError.value = '无法读取共享来源，正在重试。';
      }
    })();
    nativeSourceRefresh = { promise };
    try { await promise; }
    finally {
      if (nativeSourceRefresh?.promise === promise) nativeSourceRefresh = undefined;
    }
  }

  async function scheduleNativeSourceRefresh(generation: number, chooser: ReturnType<typeof createNativeVideoSourceSelection>) {
    await refreshNativeSources(generation, chooser);
    if (generation !== nativeSourceChooserGeneration.value || nativeSourceChooser !== chooser) return;
    // 等本次枚举完成再计时，慢请求不会按固定频率不断积压。
    nativeSourceRefreshTimer = setTimeout(() => void scheduleNativeSourceRefresh(generation, chooser),
      NATIVE_SOURCE_REFRESH_INTERVAL_MS);
  }

  function refreshVisibleSourceThumbnails() {
    if (!nativeSourceChooser || document.hidden) return;
    const ids = readVisibleSourceIds();
    if (!ids) return;
    reportRenderedPreviews(undefined, ids);
    void loadNativeSourceThumbnails(nativeSourceChooserGeneration.value, nativeSourceChooser, ids);
  }

  function readVisibleSourceIds() {
    const container = options.sourcesElement();
    if (!container) return;
    const bounds = container.getBoundingClientRect();
    return [...container.querySelectorAll<HTMLButtonElement>('[data-source-id]')].filter(element => {
      const rect = element.getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom;
    }).map(element => element.dataset.sourceId!);
  }

  function visiblePreviewCounts(ids = readVisibleSourceIds() ?? []) {
    return { sourceCount: ids.length, readyCount: ids.filter(id => renderedPreviews.has(id)).length, ids };
  }

  function reportRenderedPreviews(sourceId?: string, visibleIds?: string[]) {
    if (!captureRequest.value || document.hidden) return;
    if (sourceId && captureSources.value.some(source => source.id === sourceId && source.thumbnail)) renderedPreviews.add(sourceId);
    const { sourceCount, readyCount, ids } = visiblePreviewCounts(visibleIds);
    const details = { pickerId: nativeSourceChooserGeneration.value, sourceCount, readyCount };
    if (!nativeSourcePreviewReported && readyCount) {
      nativeSourcePreviewReported = true;
      desktop?.reportCapturePickerTiming?.('screenPickerPreviewReady', performance.now() - nativeSourceChooserOpenedAt, details);
    }
    const visibleKey = ids.join(',');
    if (sourceCount && sourceCount === readyCount && visibleKey !== visiblePreviewReported) {
      visiblePreviewReported = visibleKey;
      desktop?.reportCapturePickerTiming?.('screenPickerVisibleReady', performance.now() - nativeSourceChooserOpenedAt, details);
    }
    const selected = selectedCaptureSourceId.value;
    if (selected && renderedPreviews.has(selected) && selected !== selectedPreviewReported) {
      selectedPreviewReported = selected;
      desktop?.reportCapturePickerTiming?.('screenPickerSelectionReady', performance.now() - sourceSelectedAt, details);
    }
  }

  function chooseCaptureSource(sourceId: string) {
    if (!captureSources.value.some((source) => source.id === sourceId)) return;
    selectedCaptureSourceId.value = sourceId;
    sourceSelectedAt = performance.now();
    selectedPreviewReported = '';
    captureSourceNotice.value = '';
    refreshVisibleSourceThumbnails();
  }

  function selectCaptureSource(sourceId: string | null, captureSettings?: ScreenSharePreferences, pictureOnly = false) {
    const request = captureRequest.value;
    if (!request) return;
    if (sourceId !== null
        && (!sourceId || nativeSourceError.value
          || (!pictureOnly && !canSelectNativeSource(captureAudioCapabilityReady.value, captureAudioCapabilityFailed.value)))) return;
    if (sourceId !== null && !request.sources.some((source) => source.id === sourceId)) return;
    if (sourceId === null) {
      // 取消只丢弃本次草稿，不能改变下一次共享或菜单里的自定义选择。
      selectedCaptureSourceId.value = '';
      captureQuality.value = request.quality;
      captureCustomQuality.value = { ...request.customQuality };
    }
    if (sourceId) {
      lastCaptureSourceType = captureSourceType.value;
      lastNativeSelection = { discoveryId: currentNativeDiscoveryId, sourceId };
    }
    const { sourceCount, readyCount } = visiblePreviewCounts();
    desktop?.reportCapturePickerTiming?.('screenPickerClosed', performance.now() - nativeSourceChooserOpenedAt,
      { pickerId: nativeSourceChooserGeneration.value, sourceCount, readyCount, confirmed: sourceId !== null });
    captureRequest.value = null;
    const chooser = nativeSourceChooser;
    nativeSourceChooser = undefined;
    stopNativeSourceRefresh();
    const selection = sourceId ? {
      sourceId, discoveryId: currentNativeDiscoveryId,
      quality: captureQuality.value,
      customQuality: { ...captureCustomQuality.value },
      ...(captureSettings ? { captureSettings: { ...captureSettings } } : {}),
      ...(pictureOnly ? { pictureOnly: true as const } : {}),
      shareAudio: !pictureOnly && shouldShareAudioInNativeSelection(
        captureAudioCapabilityReady.value,
        captureAudioMode.value,
        captureShareAudio.value,
      ),
    } : null;
    captureAudioCapabilityReady.value = false;
    captureAudioCapabilityFailed.value = false;
    // 取消及清理不依赖偏好存储；写入失败也必须结束本次选择等待。
    chooser?.finish(selection);
    if (selection) {
      saveCapturePreferences(captureQuality.value, lastCaptureSourceType);
      if (!pictureOnly) rememberShareAudio(captureAudioMode.value, selection.shareAudio);
    }
  }
  function saveCapturePreferences(quality: ScreenShareQualityId, sourceType?: 'window' | 'screen') {
    try {
      saveScreenShareQuality(quality, captureCustomQuality.value);
      if (sourceType) localStorage.setItem('lycansync.capture-source-type', sourceType);
    } catch {
      notice.value = '共享设置未能保存，下次启动可能恢复原设置。';
    }
  }
  function updateCaptureShareAudio(enabled: boolean) {
    captureShareAudio.value = enabled;
  }
  function requestNativeScreenSource(
    capabilities: NativeCapabilities,
    requestedGame?: DetectedActivity | null,
  ): Promise<NativeScreenSourceSelection | null> {
    if (requestedGame) return resolveGameScreenSource(requestedGame, capabilities);
    cancelQuickShare();
    selectCaptureSource(null);
    const chooser = createNativeVideoSourceSelection([]);
    const generation = ++nativeSourceChooserGeneration.value;
    nativeThumbnailPickerId = desktop ? crypto.randomUUID() : undefined;
    nativeSourceChooserOpenedAt = performance.now();
    nativeSourcePreviewReported = false;
    visiblePreviewReported = ''; selectedPreviewReported = ''; renderedPreviews.clear();
    sourceSelectedAt = nativeSourceChooserOpenedAt;
    nativeSourceChooser = chooser;
    nativeSourceLoading.value = true;
    nativeSourceError.value = '';
    captureAudioCapabilityReady.value = false;
    captureAudioCapabilityFailed.value = false;
    captureAudioMode.value = 'unavailable';
    captureShareAudio.value = false;
    captureSourceType.value = lastCaptureSourceType;
    selectedCaptureSourceId.value = '';
    awaitingSourceSelection = true;
    captureSourceNotice.value = '';
    currentNativeDiscoveryId = '';
    captureRequest.value = {
      sources: chooser.options,
      quality: captureQuality.value,
      customQuality: { ...captureCustomQuality.value },
    };
    void refreshShareAudioMode(capabilities).then((state) => {
      if (generation !== nativeSourceChooserGeneration.value || nativeSourceChooser !== chooser) return;
      captureAudioMode.value = state.mode;
      captureAudioCapabilityFailed.value = state.failed;
      captureAudioCapabilityReady.value = true;
      captureShareAudio.value = audioPreference(state.mode);
    });
    void scheduleNativeSourceRefresh(generation, chooser);
    return chooser.result;
  }

  watch(captureSourceType, () => {
    selectedCaptureSourceId.value = '';
    awaitingSourceSelection = true;
    if (currentNativeDiscoveryId) captureSourceNotice.value = '';
    preselectSource();
    void nextTick().then(refreshVisibleSourceThumbnails);
  });
  watch(selectedCaptureSourceId, (sourceId, _, onCleanup) => {
    captureFollowGameAvailable.value = false;
    if (!desktop) return;
    let current = true;
    onCleanup(() => { current = false; });
    // 只准备当前选中窗口的身份和分类，不采集、不发布；真实启动仍重新校验身份。
    void desktop.prepareNativeVideoSource(sourceId || null).then((result) => {
      if (current) captureFollowGameAvailable.value = result.followGame === 'league';
    }).catch((error) => console.error('共享来源准备未完成', error));
  }, { flush: 'sync' });

  function resolveGameScreenSource(game: DetectedActivity, capabilities: NativeCapabilities): Promise<NativeScreenSourceSelection | null> {
    const room = options.room();
    if (!desktop || !room || disposed) return Promise.resolve(null);
    cancelQuickShare();
    quickShareWaiting.value = true;
    const shareProcessAudio = processShareAudioPreference.value;
    const audioCapability = resolveNativeScreenAudioCapability(capabilities);
    const selectionDesktop = desktop;
    return new Promise(resolve => {
      let retry: ReturnType<typeof setTimeout> | undefined;
      const deadline = setTimeout(() => finish(null, '等待游戏窗口超时。请恢复游戏窗口后重试，或手动选择共享画面。'),
        QUICK_SHARE_TIMEOUT_MS);
      function cancel() { finish(null); }
      function finish(selection: NativeScreenSourceSelection | null, message?: string) {
        if (cancelPendingQuickShare !== cancel) return;
        clearTimeout(deadline);
        clearTimeout(retry);
        cancelPendingQuickShare = undefined;
        quickShareWaiting.value = false;
        const currentRoom = !disposed && options.room() === room;
        if (currentRoom && message) notice.value = message;
        resolve(currentRoom ? selection : null);
      }
      async function findGameWindow() {
        if (options.room() !== room) { cancel(); return; }
        try {
          const [snapshot, activity, audio] = await Promise.all([
            selectionDesktop.listNativeVideoSources(), selectionDesktop.getCurrentActivity(),
            shareProcessAudio ? audioCapability : undefined,
          ]);
          if (cancelPendingQuickShare !== cancel) return;
          if (options.room() !== room) { cancel(); return; }
          if (audio?.failed) { finish(null, '无法确认共享声音设置，请重试。'); return; }
          if (audio) preferredAudioMode.value = audio.mode;
          // 游戏窗口可能在启动或切全屏时重建，只匹配本次点击的游戏及其最新窗口。
          const sameGame = activity?.type === 'GAME' && activity.startedAt === game.startedAt
            && (game.selectedExecutable ? activity.selectedExecutable === game.selectedExecutable : activity.name === game.name);
          const candidates = sameGame ? snapshot.sources.filter(source => source.kind === 'window' && !source.minimized
            && source.windowId && activity.windowIds?.includes(source.windowId)) : [];
          if (candidates.length > 1) { finish(null, '找到了多个游戏窗口，请使用共享按钮选择画面。'); return; }
          const source = candidates[0];
          if (source) {
            finish({ sourceId: source.sourceId, discoveryId: snapshot.discoveryId, quality: captureQuality.value,
              customQuality: { ...captureCustomQuality.value }, captureSettings: { ...readScreenSharePreferences(), windowMethod: 'auto' },
              shareAudio: audio?.mode === 'process', ...(!shareProcessAudio ? { pictureOnly: true } : {}) });
            return;
          }
          retry = setTimeout(() => void findGameWindow(), NATIVE_SOURCE_REFRESH_INTERVAL_MS);
        } catch {
          finish(null, '无法准备游戏共享，请使用共享按钮重新选择。');
        }
      }
      cancelPendingQuickShare = cancel;
      void findGameWindow();
    });
  }

  let captureIntentPending: Promise<void> | undefined;
  let captureIntentAt = -Infinity;
  async function preloadCaptureSources() {
    if (!desktop || disposed || document.hidden || !options.room() || captureRequest.value
        || options.sharing() || captureIntentPending || Date.now() - captureIntentAt < 10_000) return;
    const room = options.room();
    const sourceType = lastCaptureSourceType;
    captureIntentAt = Date.now();
    captureIntentPending = (async () => {
      const snapshot = await desktop.listNativeVideoSources();
      if (disposed || document.hidden || !options.room() || options.room() !== room || captureRequest.value || options.sharing()) return;
      const activity = options.activity();
      const gameWindows = new Set(activity?.type === 'GAME' ? activity.windowIds : []);
      const sources = snapshot.sources.filter(source => !source.minimized && source.kind === (sourceType === 'window' ? 'window' : 'monitor'))
        .sort((left, right) => Number(gameWindows.has(right.windowId ?? '')) - Number(gameWindows.has(left.windowId ?? '')));
      // 仅预取本机静态预览；正式选择器仍重新枚举身份并复用主进程的同一批请求。
      await desktop.getNativeVideoSourceThumbnails(sources.slice(0, 6));
    })().catch(error => console.warn('共享预览预加载失败', error));
    try { await captureIntentPending; }
    finally { captureIntentPending = undefined; }
  }

  onScopeDispose(() => { disposed = true; cancelQuickShare(); selectCaptureSource(null); });
  return { captureRequest, captureSourceType, captureQuality, captureCustomQuality, selectedCaptureSourceId,
    captureFollowGameAvailable, captureSourceNotice, captureAudioCapabilityReady, captureAudioCapabilityFailed,
    captureAudioMode, captureShareAudio, nativeSourceLoading, nativeSourceError, nativeSourceChooserGeneration,
    requestNativeScreenSource, selectCaptureSource, chooseCaptureSource, refreshVisibleSourceThumbnails, reportRenderedPreviews,
    updateCaptureShareAudio, saveCapturePreferences, preloadCaptureSources, quickShareWaiting, cancelQuickShare,
    preferredAudioMode, preferredShareAudio, refreshShareAudioMode, rememberShareAudio };
}
