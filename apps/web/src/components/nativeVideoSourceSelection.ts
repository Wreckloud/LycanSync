import type { CustomScreenShareQuality, ScreenShareQualityId } from '../rtc/screenShareQuality';
import type { ScreenSharePreferences } from '../settings/screenSharePreferences';

export interface NativeVideoSourceOptionInput {
  sourceId: string;
  kind: 'monitor' | 'window';
  title: string;
  width: number;
  height: number;
  primary: boolean;
  minimized?: boolean;
  windowId?: string;
  monitorOrigin?: { x: number; y: number };
}

interface NativeVideoSourceThumbnail {
  sourceId: string;
  thumbnail: string;
}

export interface NativeScreenSourceSelection {
  discoveryId?: string;
  sourceId: string;
  shareAudio: boolean;
  pictureOnly?: true;
  quality?: ScreenShareQualityId;
  customQuality?: CustomScreenShareQuality;
  captureSettings?: ScreenSharePreferences;
}

const THUMBNAIL_REFRESH_INTERVAL_MS = 1_500;
const MAX_CACHED_THUMBNAILS = 24;
const MAX_THUMBNAIL_CODE_UNITS = 2 * 1024 * 1024;

function samePreviewSource(source: NativeVideoSourceOptionInput, current: NativeVideoSourceOptionInput | undefined) {
  if (!current || source.kind !== current.kind || source.title !== current.title || source.windowId !== current.windowId) {
    return false;
  }
  return source.kind !== 'monitor' || (source.width === current.width && source.height === current.height
    && source.monitorOrigin?.x === current.monitorOrigin?.x && source.monitorOrigin?.y === current.monitorOrigin?.y);
}

// 持有本次来源快照与静态预览；只返回选择结果，不启动采集或发布轨道。
export function createNativeVideoSourceSelection(sources: NativeVideoSourceOptionInput[]) {
  let currentSources = sources;
  const thumbnails = new Map<string, string>();
  const thumbnailAttempts = new Map<string, number>();
  let visibleSourceIds = new Set<string>();
  let settle: (selection: NativeScreenSourceSelection | null) => void = () => {};
  let settled = false;
  const result = new Promise<NativeScreenSourceSelection | null>((resolve) => { settle = resolve; });

  function buildOptions() {
    return currentSources.map((source) => ({
      id: source.sourceId,
      name: source.kind === 'monitor'
        ? `屏幕 ${currentSources.filter((item) => item.kind === 'monitor').indexOf(source) + 1}` : source.title,
      windowId: source.windowId,
      minimized: source.minimized,
      thumbnail: source.minimized ? undefined : thumbnails.get(source.sourceId),
      type: source.kind === 'window' ? 'window' as const : 'screen' as const,
    }));
  }

  return {
    result,
    get options() { return buildOptions(); },
    replaceSources(nextSources: NativeVideoSourceOptionInput[]) {
      if (settled) return buildOptions();
      // 已有来源保持位置；新窗口放在前面便于选择，新增显示器不打乱原排列。
      const remaining = new Map(nextSources.map((source) => [source.sourceId, source]));
      const retained = currentSources.flatMap((source) => {
        const updated = remaining.get(source.sourceId);
        remaining.delete(source.sourceId);
        if (!samePreviewSource(source, updated)) {
          thumbnails.delete(source.sourceId);
          thumbnailAttempts.delete(source.sourceId);
        }
        return updated ? [updated] : [];
      });
      const added = [...remaining.values()];
      currentSources = [...added.filter((source) => source.kind === 'window'), ...retained,
        ...added.filter((source) => source.kind === 'monitor')];
      return buildOptions();
    },
    sourcesNeedingThumbnails(now = Date.now(), visibleIds?: Set<string>, selectedId?: string) {
      if (settled) return [];
      visibleSourceIds = new Set(visibleIds);
      if (selectedId) visibleSourceIds.add(selectedId);
      for (const id of visibleSourceIds) {
        const thumbnail = thumbnails.get(id);
        if (thumbnail) { thumbnails.delete(id); thumbnails.set(id, thumbnail); }
      }
      return currentSources.filter((source) => {
        if (source.minimized) return false;
        if (visibleIds && !visibleIds.has(source.sourceId) && source.sourceId !== selectedId) return false;
        // 已取得的静态预览可用于本次选择；重复截图会扫描同类的所有窗口。
        if (thumbnails.has(source.sourceId)) return false;
        const previous = thumbnailAttempts.get(source.sourceId);
        if (previous !== undefined && now - previous < THUMBNAIL_REFRESH_INTERVAL_MS) return false;
        thumbnailAttempts.set(source.sourceId, now);
        return true;
      }).sort((left, right) => Number(right.sourceId === selectedId) - Number(left.sourceId === selectedId));
    },
    applyThumbnails(requestedSources: NativeVideoSourceOptionInput[], received: NativeVideoSourceThumbnail[]) {
      if (settled) return buildOptions();
      const current = new Map(currentSources.map((source) => [source.sourceId, source]));
      const requested = new Map(requestedSources.map((source) => [source.sourceId, source]));
      for (const { sourceId, thumbnail } of received) {
        const source = requested.get(sourceId);
        // 显示器移动或改分辨率后仍可能保留来源 ID，旧截图必须按请求时的几何核对。
        if (source?.title && samePreviewSource(source, current.get(sourceId))) {
          thumbnails.delete(sourceId);
          if (thumbnail.length <= MAX_THUMBNAIL_CODE_UNITS) thumbnails.set(sourceId, thumbnail);
        }
      }
      // 限制字符串保留量，不把编码长度当作实际堆内存；优先淘汰远离视口的旧预览。
      let codeUnits = [...thumbnails.values()].reduce((sum, thumbnail) => sum + thumbnail.length, 0);
      while (thumbnails.size > MAX_CACHED_THUMBNAILS || codeUnits > MAX_THUMBNAIL_CODE_UNITS) {
        const id = [...thumbnails.keys()].find((key) => !visibleSourceIds.has(key)) ?? thumbnails.keys().next().value;
        if (id === undefined) break;
        codeUnits -= thumbnails.get(id)!.length;
        thumbnails.delete(id);
      }
      return buildOptions();
    },
    finish(selection: NativeScreenSourceSelection | null) {
      if (settled) return;
      settled = true;
      const isCurrent = currentSources.some((source) => source.sourceId === selection?.sourceId);
      thumbnails.clear();
      thumbnailAttempts.clear();
      visibleSourceIds.clear();
      settle(selection && isCurrent ? selection : null);
    },
  };
}
