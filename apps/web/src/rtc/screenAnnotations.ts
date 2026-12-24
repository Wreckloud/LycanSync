import { shallowRef, type InjectionKey } from 'vue';
import { Track, type Room } from 'livekit-client';
import {
  ANNOTATION_MIN_HOLD_MS, ANNOTATION_WIDTHS, DEFAULT_ANNOTATION_COLOR, normalizeAnnotationColor, useAnnotationBrush,
  type AnnotationMode, type AnnotationWidth,
} from './annotationBrush';
import { ANNOTATION_CAPTION_HOLD_MS, ANNOTATION_FADE_MS } from './annotationGeometry';

export const SCREEN_ANNOTATIONS_TOPIC = 'lycan-screen-annotations-v1';
export const ANNOTATION_POINT_LIMIT = 64;
export const ANNOTATION_PART_LIMIT = 512;
export const ANNOTATION_COORDINATE_MAX = 1_000;
const activeLifetimeMs = 6_000;
// 留出画笔上行和桌面合成时间，视频下行延迟由观看端按帧时间另计。
const inkCaptureLeadMs = 80;
const strokeLimit = 128;
const undoLimit = 20;
const targetBatchSize = 8;
const removalLifetimeMs = 15_000;

export type AnnotationPoint = [x: number, y: number];
export type AnnotationOverlayPath = {
  id: string; points: AnnotationPoint[]; color: string; width?: AnnotationWidth; fadeAt?: number;
  active?: boolean;
};
export type AnnotationDelivery = 'local' | 'preview' | 'segment' | 'complete';
export type AnnotationStrokeDetails = { part: number; width: AnnotationWidth; mode: AnnotationMode; holdMs?: number; key?: string; operationId?: string };
export type AnnotationTarget = { author: string; id: string };
type Permit = { sid: string; key: string };
type DisplayPermit = Permit & { inkInVideo?: boolean };
type AnnotationShare = { sid: string; scope?: number; onlyViewer?: string };
type Phase = Exclude<AnnotationDelivery, 'local'>;
type StrokePacket = { id: string; points: AnnotationPoint[]; color?: string; phase?: Phase } & Partial<Omit<AnnotationStrokeDetails, 'key'>>;
type RelayPacket = StrokePacket & { author: string; remainingHoldMs?: number };
type ModeChange = { mode: AnnotationMode; ids: string[] };
type Message = { type: 'query'; sid: string; sync?: true }
  | { type: 'permit'; sid: string; key: string | null; reset?: true; inkInVideo?: boolean }
  | (Permit & ({ type: 'stroke' } & StrokePacket
    | { type: 'ink' } & RelayPacket
    | { type: 'setMode' } & ModeChange
    | { type: 'modeChanged'; author: string } & ModeChange
    | { type: 'erase'; targets: AnnotationTarget[]; operationId?: string }
    | { type: 'removed'; targets: AnnotationTarget[] }
    | { type: 'undoState'; available: boolean }
    | { type: 'undo' }));

export interface AnnotationStroke extends AnnotationTarget {
  previewUntil?: number;
  owner: string; sid: string; part: number; active: boolean; width: AnnotationWidth; mode: AnnotationMode;
  points: AnnotationPoint[]; color: string; phase: Phase; fadeAt?: number; captionUntil?: number; expires: number;
}

type UndoableOperation = { id: string } & (
  { type: 'draw'; targets: AnnotationTarget[] } | { type: 'erase'; strokes: AnnotationStroke[] }
);

interface AnnotationOptions {
  room(): Room | null;
  localShare(): AnnotationShare | null;
  canView?(owner: string, viewer: string): boolean;
  avatar?: () => string;
  avatarFor?: (identity: string) => string | undefined;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(id);
const validAuthor = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 128;
const validInteger = (value: unknown, min: number, max: number) =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const validCoordinate = (value: unknown) => validInteger(value, 0, ANNOTATION_COORDINATE_MAX);
const strokeCount = (parts: AnnotationStroke[]) => new Set(parts.map(({ author, id }) => JSON.stringify([author, id]))).size;

function validStroke(message: StrokePacket) {
  return validId(message.id) && Array.isArray(message.points)
    && (message.color === undefined || normalizeAnnotationColor(message.color))
    && (message.part === undefined || validInteger(message.part, 0, ANNOTATION_PART_LIMIT - 1))
    && (message.operationId === undefined || validId(message.operationId))
    && (message.width === undefined || ANNOTATION_WIDTHS.includes(message.width))
    && (message.mode === undefined || message.mode === 'fade' || message.mode === 'keep')
    && (message.phase === undefined || ['preview', 'segment', 'complete'].includes(message.phase))
    && (message.holdMs === undefined || validInteger(message.holdMs, ANNOTATION_MIN_HOLD_MS, 4_000))
    && message.points.length >= 1 && message.points.length <= ANNOTATION_POINT_LIMIT
    && message.points.every(point => Array.isArray(point) && point.length === 2 && point.every(validCoordinate));
}

function decodeMessage(payload: Uint8Array): Message | null {
  if (payload.byteLength > 2_048) return null;
  try {
    const message = JSON.parse(decoder.decode(payload));
    if (!message || !validId(message.sid)) return null;
    if (message.type === 'query') return message;
    if (message.type === 'permit') return message.key === null || validId(message.key) ? message : null;
    if (!validId(message.key)) return null;
    if (message.type === 'undo') return message;
    if (message.type === 'undoState' && typeof message.available === 'boolean') return message;
    if ((message.type === 'setMode' || message.type === 'modeChanged' && validAuthor(message.author))
        && (message.mode === 'fade' || message.mode === 'keep') && Array.isArray(message.ids)
        && message.ids.length > 0 && message.ids.length <= targetBatchSize && message.ids.every(validId)) return message;
    if (message.type === 'stroke' && validStroke(message)) return message;
    if (message.type === 'ink' && validAuthor(message.author) && validStroke(message)
        && (message.remainingHoldMs === undefined || validInteger(message.remainingHoldMs, -ANNOTATION_FADE_MS, 4_000))) return message;
    if ((message.type === 'erase' || message.type === 'removed') && Array.isArray(message.targets)
        && message.targets.length > 0 && message.targets.length <= targetBatchSize
        && (message.type !== 'erase' || message.operationId === undefined || validId(message.operationId))
        && message.targets.every((target: AnnotationTarget | null) => target && validAuthor(target.author) && validId(target.id))) return message;
    return null;
  } catch { return null; }
}

export function useScreenAnnotations({ room, localShare, avatar, avatarFor, canView }: AnnotationOptions) {
  const brush = useAnnotationBrush(avatar);
  const ownPermit = shallowRef<(DisplayPermit & AnnotationShare & { owner: string }) | null>(null);
  const permits = shallowRef(new Map<string, DisplayPermit & { canUndo?: boolean }>());
  const strokes = shallowRef<AnnotationStroke[]>([]);
  const received = new Map<string, { started: number; previews: number; operations: number }>();
  const removed = new Map<string, number>();
  const histories = new Map<string, UndoableOperation[]>();
  const pendingPreviews = new Map<string, Promise<void>>();
  let expiration: ReturnType<typeof setTimeout> | undefined;

  function send(currentRoom: Room, identities: string[], message: Message, previewAuthor?: string) {
    if (!identities.length || (previewAuthor && pendingPreviews.has(previewAuthor))) return;
    const publication = currentRoom.localParticipant.publishData(encoder.encode(JSON.stringify(message)), {
      reliable: !previewAuthor, destinationIdentities: identities, topic: SCREEN_ANNOTATIONS_TOPIC,
    }).catch(() => {});
    if (previewAuthor) {
      pendingPreviews.set(previewAuthor, publication);
      void publication.finally(() => {
        if (pendingPreviews.get(previewAuthor) === publication) pendingPreviews.delete(previewAuthor);
      });
    }
  }

  function scheduleExpiration() {
    clearTimeout(expiration);
    let nextExpiration = Math.min(...strokes.value.map(stroke => Math.min(stroke.expires, stroke.captionUntil ?? Infinity)));
    // 清屏后画面可能已空，仍需在最后一条可恢复笔迹淡完时禁用撤销。
    for (const history of histories.values()) {
      const last = history.at(-1);
      if (last?.type === 'erase') nextExpiration = Math.min(nextExpiration, Math.max(...last.strokes.map(stroke => stroke.expires)));
    }
    if (!Number.isFinite(nextExpiration)) return;
    expiration = setTimeout(() => {
      const now = Date.now();
      strokes.value = strokes.value.filter(stroke => stroke.expires > now)
        .map(stroke => stroke.captionUntil !== undefined && stroke.captionUntil <= now ? { ...stroke, captionUntil: undefined } : stroke);
      for (const actor of histories.keys()) pruneHistory(actor);
      scheduleExpiration();
    }, Math.max(1, nextExpiration - Date.now()));
  }

  const removalKey = (owner: string, key: string, { author, id }: AnnotationTarget) => JSON.stringify([owner, key, author, id]);

  function removeTargets(source: AnnotationStroke[], owner: string, permit: Permit, targets: AnnotationTarget[]) {
    const now = Date.now();
    for (const [key, expires] of removed) if (expires <= now) removed.delete(key);
    for (const target of targets) removed.set(removalKey(owner, permit.key, target), now + removalLifetimeMs);
    while (removed.size > 512) removed.delete(removed.keys().next().value!);
    return source.filter(stroke => stroke.owner !== owner || stroke.sid !== permit.sid
      || !targets.some(target => target.author === stroke.author && target.id === stroke.id));
  }

  function applyRemoval(owner: string, permit: Permit, targets: AnnotationTarget[]) {
    const next = removeTargets(strokes.value, owner, permit, targets);
    if (next.length === strokes.value.length) return;
    strokes.value = next;
    scheduleExpiration();
  }

  function putStroke(owner: string, author: string, message: Permit & StrokePacket, remainingHoldMs?: number, previewUntil?: number) {
    const now = Date.now();
    const part = message.part ?? 0;
    const phase = message.phase ?? 'complete';
    if ((removed.get(removalKey(owner, message.key, { author, id: message.id })) ?? 0) > now) return;
    const onBoard = (stroke: AnnotationStroke) => stroke.owner === owner && stroke.sid === message.sid;
    const sameStroke = (stroke: AnnotationStroke) => onBoard(stroke) && stroke.author === author && stroke.id === message.id;
    const parts = strokes.value.filter(sameStroke);
    const older = parts.find(stroke => stroke.part === part);
    if (phase === 'preview' && (parts.some(stroke => stroke.phase === 'complete' || stroke.part > part)
        || (older && (older.phase !== 'preview' || older.points.length > message.points.length)))) return;
    if (older?.phase === 'complete' && phase !== 'complete') return;
    const mode = parts[0]?.mode ?? message.mode ?? 'fade';
    const finished = phase === 'complete' || parts.some(stroke => stroke.phase === 'complete');
    const fadeAt = finished && mode === 'fade'
      ? parts.find(stroke => stroke.fadeAt !== undefined)?.fadeAt ?? now + (remainingHoldMs ?? message.holdMs ?? 4_000)
      : undefined;
    const expires = finished ? (fadeAt === undefined ? Infinity : fadeAt + ANNOTATION_FADE_MS) : now + activeLifetimeMs;
    if (expires <= now) return;
    const latestPart = Math.max(part, ...parts.map(stroke => stroke.part));
    // Only a live peer gesture has a caption to keep after completion. Retained history has no active part.
    const captionUntil = phase === 'complete' && part === latestPart && author !== localAuthor() && parts.some(stroke => stroke.active)
      ? now + ANNOTATION_CAPTION_HOLD_MS : older?.captionUntil;
    const stroke: AnnotationStroke = { owner, author, previewUntil, sid: message.sid, id: message.id, part, phase, active: !finished && part === latestPart,
      points: message.points, color: parts[0]?.color ?? normalizeAnnotationColor(message.color) ?? DEFAULT_ANNOTATION_COLOR,
      width: parts[0]?.width ?? message.width ?? 3, mode, fadeAt, captionUntil, expires };
    let next = strokes.value.map(entry => entry === older ? stroke : sameStroke(entry)
      ? { ...entry, active: !finished && entry.part === latestPart, fadeAt, expires } : entry);
    let evicted: AnnotationStroke | undefined;
    if (!older) {
      next.push(stroke);
      const board = next.filter(onBoard);
      if (board.length > ANNOTATION_PART_LIMIT || (!parts.length && board.length > strokeLimit && strokeCount(board) > strokeLimit)) {
        evicted = board[0]!;
        next = removeTargets(next, owner, message, [evicted]);
      }
    }
    strokes.value = next;
    // 同一段的预览只延后过期时间，原定时器触发时会按最新时间复查。
    if (!older || phase !== 'preview') scheduleExpiration();
    return { stroke, evicted };
  }

  function clearStrokes(owner: string, sid?: string) {
    const next = strokes.value.filter(stroke => stroke.owner !== owner || (sid && stroke.sid !== sid));
    if (next.length !== strokes.value.length) strokes.value = next;
    scheduleExpiration();
  }

  function viewers(currentRoom: Room, share: AnnotationShare) {
    return [...currentRoom.remoteParticipants.keys()].filter(identity =>
      (!share.onlyViewer || share.onlyViewer === identity) && canView?.(currentRoom.localParticipant.identity, identity) !== false);
  }

  function updateLocalShare() {
    const previous = ownPermit.value;
    const currentRoom = room();
    const share = localShare();
    if (previous?.sid === share?.sid && previous?.onlyViewer === share?.onlyViewer && previous?.scope === share?.scope) return;
    ownPermit.value = null;
    if (previous) {
      histories.clear();
      clearStrokes(previous.owner, previous.sid);
      if (currentRoom) send(currentRoom, viewers(currentRoom, previous), { type: 'permit', sid: previous.sid, key: null });
      received.clear();
    }
    if (!share || !currentRoom) return;
    const key = crypto.randomUUID();
    ownPermit.value = { ...share, owner: currentRoom.localParticipant.identity, key };
    send(currentRoom, viewers(currentRoom, share), { type: 'permit', sid: share.sid, key });
  }

  function setMonitorInkVisible(visible: boolean) {
    const permit = ownPermit.value;
    const currentRoom = room();
    if (!permit || !currentRoom || Boolean(permit.inkInVideo) === visible) return;
    ownPermit.value = { ...permit, inkInVideo: visible };
    // 同一授权只切换显示方式，保留正在绘制的笔迹和撤销历史。
    send(currentRoom, viewers(currentRoom, permit), { type: 'permit', sid: permit.sid, key: permit.key, inkInVideo: visible });
  }

  function inkInVideo(owner: string, sid: string) {
    const permit = owner === localAuthor() ? ownPermit.value : permits.value.get(owner);
    return permit?.sid === sid && permit.inkInVideo === true;
  }

  function disclose(identity: string, requestedSid: string, sync: boolean) {
    const currentRoom = room();
    const share = localShare();
    if (!currentRoom || share?.sid !== requestedSid
        || canView?.(currentRoom.localParticipant.identity, identity) === false
        || (share.onlyViewer && identity !== share.onlyViewer) || !currentRoom.remoteParticipants.has(identity)) return;
    const permit = ownPermit.value;
    const key = permit?.sid === share.sid && permit.onlyViewer === share.onlyViewer ? permit.key : null;
    send(currentRoom, [identity], { type: 'permit', sid: share.sid, key, ...(permit?.inkInVideo && { inkInVideo: true }), ...(sync && { reset: true }) });
    if (!sync || !key) return;
    sendUndoState(identity, histories.has(identity));
    const now = Date.now();
    // Reliable packets preserve the order of the board snapshot and subsequent erasures.
    for (const stroke of strokes.value) {
      if (stroke.owner !== permit?.owner || stroke.sid !== share.sid || stroke.expires <= now) continue;
      send(currentRoom, [identity], {
        type: 'ink', sid: stroke.sid, key, id: stroke.id, author: stroke.author, points: stroke.points,
        color: stroke.color, width: stroke.width, mode: stroke.mode, part: stroke.part,
        phase: stroke.fadeAt !== undefined || stroke.expires === Infinity ? 'complete' : stroke.phase,
        ...(stroke.fadeAt !== undefined && { remainingHoldMs: Math.round(stroke.fadeAt - now) }),
      });
    }
  }

  function query(identity: string, sid: string) {
    const currentRoom = room();
    if (currentRoom?.remoteParticipants.has(identity)) send(currentRoom, [identity], { type: 'query', sid, sync: true });
  }

  function canDraw(identity: string, sid: string) {
    const currentRoom = room();
    const publication = currentRoom?.remoteParticipants.get(identity)?.getTrackPublication(Track.Source.ScreenShare);
    return permits.value.get(identity)?.sid === sid && publication?.trackSid === sid && Boolean(publication.track);
  }

  const localAuthor = () => room()?.localParticipant.identity;

  function drawingKey(owner: string, sid: string) {
    if (!canDraw(owner, sid)) return;
    return permits.value.get(owner)?.key;
  }

  function authorFor(identity: string) {
    const currentRoom = room();
    const participant = currentRoom?.localParticipant.identity === identity
      ? currentRoom.localParticipant : currentRoom?.remoteParticipants.get(identity);
    return { name: participant?.name || identity, avatar: avatarFor?.(identity) || undefined };
  }

  function draw(identity: string, sid: string, id: string, points: AnnotationPoint[],
    delivery: AnnotationDelivery, color = brush.current.value, details?: AnnotationStrokeDetails) {
    const currentRoom = room();
    const permit = permits.value.get(identity);
    if (!currentRoom || !permit || (details?.key && details.key !== permit.key) || !canDraw(identity, sid)) return;
    const message = { type: 'stroke' as const, sid: permit.sid, key: permit.key, id, points, color,
      part: details?.part, width: details?.width, mode: details?.mode, holdMs: details?.holdMs, operationId: details?.operationId,
      phase: delivery === 'local' ? 'preview' as const : delivery };
    const author = currentRoom.localParticipant.identity;
    // 本地落笔立即显示。分段提交后只短暂补齐视频尚未送达的末端，历史快照不重播预览。
    const previewUntil = message.phase === 'preview' ? Infinity : performance.now() + inkCaptureLeadMs;
    putStroke(identity, author, message, undefined, previewUntil);
    if (delivery !== 'local') send(currentRoom, [identity], message, delivery === 'preview' ? author : undefined);
  }

  function canErase(owner: string, sid: string, author: string) {
    return author === localAuthor() && canDraw(owner, sid);
  }

  function applyMode(owner: string, sid: string, author: string, mode: AnnotationMode, ids?: string[]) {
    const now = Date.now();
    const fadeAt = mode === 'fade' ? now + ANNOTATION_MIN_HOLD_MS : undefined;
    const expires = fadeAt === undefined ? Infinity : fadeAt + ANNOTATION_FADE_MS;
    const changed = new Set<string>();
    const next = strokes.value.map(stroke => {
      if (stroke.owner !== owner || stroke.sid !== sid || stroke.author !== author || stroke.mode === mode
          || stroke.expires <= now || (ids && !ids.includes(stroke.id))) return stroke;
      // 长笔画尚未松手时，前面的分段也在等待完成，不能把预览变成永久笔迹。
      if (stroke.fadeAt === undefined && stroke.expires !== Infinity) return stroke;
      changed.add(stroke.id);
      return { ...stroke, mode, fadeAt, expires };
    });
    if (changed.size) {
      strokes.value = next;
      scheduleExpiration();
    }
    return [...changed];
  }

  function setMode(owner: string, sid: string, mode: AnnotationMode) {
    const currentRoom = room();
    const key = drawingKey(owner, sid);
    if (!currentRoom || !key) return;
    brush.mode.value = mode;
    const ids = applyMode(owner, sid, currentRoom.localParticipant.identity, mode);
    for (let index = 0; index < ids.length; index += targetBatchSize) {
      send(currentRoom, [owner], { type: 'setMode', sid, key, mode, ids: ids.slice(index, index + targetBatchSize) });
    }
  }

  function canClear(owner: string, sid: string) {
    return strokes.value.some(stroke => stroke.owner === owner && stroke.sid === sid && canErase(owner, sid, stroke.author));
  }

  function canUndo(owner: string, sid: string) {
    return !!permits.value.get(owner)?.canUndo && canDraw(owner, sid);
  }

  function sendUndoState(actor: string, available: boolean) {
    const currentRoom = room();
    const permit = ownPermit.value;
    if (currentRoom && permit) send(currentRoom, [actor], { type: 'undoState', sid: permit.sid, key: permit.key, available });
  }

  function remember(actor: string, operation: UndoableOperation) {
    const history = histories.get(actor) ?? [];
    const last = history.at(-1);
    // 分批清屏、连续擦除和同一次按下产生的长笔迹各占一步。
    if (last?.id === operation.id && last.type === operation.type) {
      if (last.type === 'erase' && operation.type === 'erase') {
        last.strokes = [...last.strokes, ...operation.strokes].slice(0, ANNOTATION_PART_LIMIT);
      } else if (last.type === 'draw' && operation.type === 'draw') {
        const target = operation.targets[0]!;
        if (!last.targets.some(entry => entry.id === target.id)) last.targets = [...last.targets, target].slice(-strokeLimit);
      }
      return;
    }
    history.push(operation);
    if (history.length > undoLimit) history.shift();
    if (!histories.has(actor)) {
      histories.set(actor, history);
      sendUndoState(actor, true);
    }
  }

  function pruneHistory(actor: string) {
    const history = histories.get(actor);
    const permit = ownPermit.value;
    if (!history || !permit) return;
    const now = Date.now();
    while (history.length) {
      const last = history.at(-1)!;
      if (last.type === 'erase' ? last.strokes.some(stroke => stroke.expires > now)
        : strokes.value.some(stroke => stroke.owner === permit.owner && stroke.sid === permit.sid && stroke.author === actor
          && stroke.expires > now && last.targets.some(target => target.id === stroke.id))) return;
      history.pop();
    }
    histories.delete(actor);
    sendUndoState(actor, false);
  }

  function publishRemoval(currentRoom: Room, owner: string, permit: Permit, targets: AnnotationTarget[], destinations: string[],
    relay: boolean, operationId?: string) {
    for (let index = 0; index < targets.length; index += targetBatchSize) {
      const batch = targets.slice(index, index + targetBatchSize);
      applyRemoval(owner, permit, batch);
      const packet = { sid: permit.sid, key: permit.key, targets: batch };
      send(currentRoom, destinations, relay ? { ...packet, type: 'removed' } : { ...packet, type: 'erase', operationId });
    }
  }

  function relayErasure(currentRoom: Room, permit: Permit & AnnotationShare & { owner: string }, actor: string,
    targets: AnnotationTarget[], operationId: string) {
    const erased = strokes.value.filter(stroke => stroke.owner === permit.owner && stroke.sid === permit.sid
      && targets.some(target => target.author === stroke.author && target.id === stroke.id));
    if (!erased.length) return;
    remember(actor, { type: 'erase', id: operationId, strokes: erased });
    const matched = new Set(erased.map(stroke => stroke.id));
    publishRemoval(currentRoom, permit.owner, permit, targets.filter(target => matched.has(target.id)), viewers(currentRoom, permit), true);
  }

  function erase(owner: string, sid: string, targets: AnnotationTarget[], operationId: string = crypto.randomUUID()) {
    const currentRoom = room();
    if (!currentRoom) return;
    const permit = permits.value.get(owner);
    if (permit?.sid !== sid) return;
    const allowed = targets.filter(target => canErase(owner, sid, target.author));
    publishRemoval(currentRoom, owner, permit, allowed, [owner], false, operationId);
  }

  function clear(owner: string, sid: string) {
    const targets = new Map<string, AnnotationTarget>();
    for (const stroke of strokes.value) {
      if (stroke.owner === owner && stroke.sid === sid && canErase(owner, sid, stroke.author)) {
        targets.set(JSON.stringify([stroke.author, stroke.id]), { author: stroke.author, id: stroke.id });
      }
    }
    erase(owner, sid, [...targets.values()]);
  }

  function undoOperation(currentRoom: Room, permit: Permit & AnnotationShare & { owner: string }, actor: string) {
    pruneHistory(actor);
    const history = histories.get(actor);
    const operation = history?.pop();
    if (!history || !operation) return;
    const destinations = viewers(currentRoom, permit);
    if (operation.type === 'draw') {
      publishRemoval(currentRoom, permit.owner, permit, operation.targets, destinations, true);
      pruneHistory(actor);
      return;
    }

    const groups = new Map<string, AnnotationStroke[]>();
    const now = Date.now();
    for (const stroke of operation.strokes) {
      if (stroke.expires <= now) continue;
      const key = removalKey(permit.owner, permit.key, stroke);
      const parts = groups.get(key);
      if (parts) parts.push(stroke);
      else groups.set(key, [stroke]);
    }
    // 恢复时保留其他成员后来加的笔迹。整笔放不下时跳过，避免只恢复半笔。
    const board = strokes.value.filter(stroke => stroke.owner === permit.owner && stroke.sid === permit.sid);
    let availableStrokes = strokeLimit - strokeCount(board);
    let available = ANNOTATION_PART_LIMIT - board.length;
    for (const parts of groups.values()) {
      if (!availableStrokes) break;
      if (parts.length > available) continue;
      availableStrokes--;
      available -= parts.length;
      // 新 ID 让旧客户端也能收下笔迹，同时迟到的旧笔迹包仍受撤销记录拦截。
      const id = crypto.randomUUID();
      // 前一步绘制仍指向被擦掉的旧 ID，继续撤销时必须能找到恢复后的同一笔。
      for (const previous of history) {
        if (previous.type !== 'draw') continue;
        for (const target of previous.targets) if (target.id === parts[0]!.id) target.id = id;
      }
      for (const stroke of parts) {
        const remainingHoldMs = stroke.fadeAt === undefined ? undefined : stroke.fadeAt - now;
        const packet = { type: 'ink' as const, sid: permit.sid, key: permit.key, author: stroke.author, id,
          part: stroke.part, points: stroke.points, color: stroke.color, width: stroke.width, mode: stroke.mode,
          phase: 'complete' as const, remainingHoldMs };
        if (putStroke(permit.owner, stroke.author, packet, remainingHoldMs)) send(currentRoom, destinations, packet);
      }
    }
    pruneHistory(actor);
    scheduleExpiration();
  }

  function undo(owner: string, sid: string) {
    const currentRoom = room();
    const key = drawingKey(owner, sid);
    if (!currentRoom || !key) return;
    send(currentRoom, [owner], { type: 'undo', sid, key });
  }

  function forgetPeer(identity: string, sid?: string) {
    const permit = permits.value.get(identity);
    if (permit && (!sid || permit.sid === sid)) {
      const next = new Map(permits.value);
      next.delete(identity);
      permits.value = next;
    }
    if (!sid) {
      received.delete(identity);
      histories.delete(identity);
    }
    clearStrokes(identity, sid);
  }

  function relayStroke(currentRoom: Room, permit: Permit & AnnotationShare & { owner: string }, author: string, message: StrokePacket & Permit) {
    const result = putStroke(permit.owner, author, message);
    if (!result) return;
    const destinations = viewers(currentRoom, permit);
    if (result.evicted) {
      const { author: previousAuthor, id } = result.evicted;
      pruneHistory(previousAuthor);
      send(currentRoom, destinations, { type: 'removed', sid: permit.sid, key: permit.key, targets: [{ author: previousAuthor, id }] });
      if (previousAuthor === author && id === message.id) return;
    }
    const { id, part, points, phase, color, width, mode } = result.stroke;
    if (phase === 'complete') {
      remember(author, { type: 'draw', id: message.operationId ?? id, targets: [{ author, id }] });
    }
    send(currentRoom, destinations.filter(viewer => viewer !== author),
      { type: 'ink', sid: permit.sid, key: permit.key, author, id, part, points, phase, color, width, mode, holdMs: message.holdMs },
      phase === 'preview' ? author : undefined);
  }

  function receive(currentRoom: Room, identity: string, payload: Uint8Array) {
    const sender = currentRoom.remoteParticipants.get(identity);
    if (!sender || currentRoom !== room()) return;
    const message = decodeMessage(payload);
    if (!message) return;
    if (message.type === 'query') { disclose(identity, message.sid, message.sync === true); return; }
    if (message.type === 'permit') {
      if (canView?.(identity, currentRoom.localParticipant.identity) === false) return;
      if (sender.getTrackPublication(Track.Source.ScreenShare)?.trackSid !== message.sid) return;
      const previous = permits.value.get(identity);
      if (previous?.sid === message.sid && previous.key === message.key) {
        if (Boolean(previous.inkInVideo) !== (message.inkInVideo === true)) {
          permits.value = new Map(permits.value).set(identity, { ...previous, inkInVideo: message.inkInVideo === true });
        }
        if (message.reset === true) clearStrokes(identity, message.sid);
        return;
      }
      if (previous) forgetPeer(identity, previous.sid);
      if (message.key) {
        permits.value = new Map(permits.value).set(identity, { sid: message.sid, key: message.key, inkInVideo: message.inkInVideo === true });
      }
      return;
    }
    if (message.type === 'undoState') {
      const permit = permits.value.get(identity);
      if (permit?.key === message.key && canDraw(identity, message.sid)) {
        permits.value = new Map(permits.value).set(identity, { ...permit, canUndo: message.available });
      }
      return;
    }
    if (message.type === 'ink' || message.type === 'removed' || message.type === 'modeChanged') {
      if (!canDraw(identity, message.sid) || permits.value.get(identity)?.key !== message.key) return;
      if (message.type === 'ink') putStroke(identity, message.author, message, message.remainingHoldMs);
      else if (message.type === 'modeChanged') applyMode(identity, message.sid, message.author, message.mode, message.ids);
      else applyRemoval(identity, message, message.targets);
      return;
    }
    const share = localShare();
    const permit = ownPermit.value;
    if (!share || share.sid !== message.sid || permit?.sid !== message.sid || permit.onlyViewer !== share.onlyViewer || permit.key !== message.key
        || canView?.(currentRoom.localParticipant.identity, identity) === false
        || (share.onlyViewer && share.onlyViewer !== identity)) return;
    // 连续擦除可能一次扫过整板。只转发实际删掉的本人笔迹，不让预览限频丢掉已在本地生效的删除。
    if (message.type === 'erase') {
      const targets = message.targets.filter(target => target.author === identity);
      if (targets.length) relayErasure(currentRoom, permit, identity, targets, message.operationId ?? crypto.randomUUID());
      return;
    }
    const now = Date.now();
    let rate = received.get(identity);
    if (!rate || now - rate.started >= 1000) {
      rate = { started: now, previews: 0, operations: 0 };
      received.set(identity, rate);
    }
    const bucket = message.type === 'stroke' && message.phase === 'preview' ? 'previews' : 'operations';
    if (++rate[bucket] > 60) return;
    if (message.type === 'setMode') {
      const ids = applyMode(permit.owner, permit.sid, identity, message.mode, message.ids);
      if (ids.length) send(currentRoom, viewers(currentRoom, permit).filter(viewer => viewer !== identity), {
        type: 'modeChanged', sid: permit.sid, key: permit.key, author: identity, mode: message.mode, ids,
      });
    } else if (message.type === 'undo') undoOperation(currentRoom, permit, identity);
    else if (message.type === 'stroke') relayStroke(currentRoom, permit, identity, message);
  }

  function ownTrackEnded(identity: string, sid: string) {
    if (ownPermit.value?.sid === sid) {
      ownPermit.value = null;
      histories.clear();
    }
    clearStrokes(identity, sid);
  }

  function reset() {
    ownPermit.value = null;
    permits.value = new Map();
    strokes.value = [];
    received.clear();
    removed.clear();
    histories.clear();
    clearTimeout(expiration);
    pendingPreviews.clear();
  }

  return { brush, strokes, setMonitorInkVisible, inkInVideo, updateLocalShare, canDraw, drawingKey, draw, setMode, canErase, canClear, canUndo, erase, clear, undo, authorFor, localAuthor,
    query, receive, forgetPeer, ownTrackEnded, reset };
}

export const screenAnnotationsKey: InjectionKey<ReturnType<typeof useScreenAnnotations>> = Symbol('screenAnnotations');
