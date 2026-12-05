import { shallowRef, type InjectionKey } from 'vue';
import { Track, type Room } from 'livekit-client';
import { DEFAULT_ANNOTATION_COLOR, normalizeAnnotationColor, useAnnotationBrush } from './annotationBrush';

export const SCREEN_ANNOTATIONS_TOPIC = 'lycan-screen-annotations-v1';
export const ANNOTATION_POINT_LIMIT = 64;
export const ANNOTATION_COORDINATE_MAX = 1_000;
const strokeLifetimeMs = 5_000;
const strokeLimit = 20;

export type AnnotationPoint = [x: number, y: number];
export type AnnotationOverlayPath = { id: string; points: AnnotationPoint[]; color: string };
type Permit = { sid: string; key: string };
type AnnotationShare = { sid: string; onlyViewer?: string };
type StrokeMessage = Permit & { type: 'stroke'; id: string; points: AnnotationPoint[]; color?: string };
type Message = { type: 'query'; sid: string } | { type: 'permit'; sid: string; key: string | null } | StrokeMessage;
interface AnnotationStroke extends AnnotationOverlayPath { owner: string; author: string; sid: string; expires: number }

interface AnnotationOptions {
  room(): Room | null;
  localShare(): AnnotationShare | null;
  avatar?: () => string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(id);
const validCoordinate = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= ANNOTATION_COORDINATE_MAX;

function decodeMessage(payload: Uint8Array): Message | null {
  if (payload.byteLength > 1024) return null;
  try {
    const message = JSON.parse(decoder.decode(payload));
    if (!message || !validId(message.sid)) return null;
    if (message.type === 'query') return message;
    if (message.type === 'permit' && (message.key === null || validId(message.key))) return message;
    if (message.type === 'stroke' && validId(message.key) && validId(message.id) && Array.isArray(message.points)
        && (message.color === undefined || normalizeAnnotationColor(message.color))
        && message.points.length >= 1 && message.points.length <= ANNOTATION_POINT_LIMIT
        && message.points.every((point: unknown) => Array.isArray(point) && point.length === 2 && point.every(validCoordinate))) return message;
    return null;
  } catch { return null; }
}

export function useScreenAnnotations({ room, localShare, avatar }: AnnotationOptions) {
  const brush = useAnnotationBrush(avatar);
  let ownPermit: (Permit & AnnotationShare) | null = null;
  const permits = shallowRef(new Map<string, Permit>());
  const strokes = shallowRef<AnnotationStroke[]>([]);
  const received = new Map<string, { started: number; count: number }>();
  let expiration: ReturnType<typeof setTimeout> | undefined;
  let pendingPreview: Promise<void> | undefined;

  function send(currentRoom: Room, identities: string[], message: Message, reliable = true) {
    if (!identities.length || (!reliable && pendingPreview)) return;
    const publication = currentRoom.localParticipant.publishData(encoder.encode(JSON.stringify(message)), {
      reliable, destinationIdentities: identities, topic: SCREEN_ANNOTATIONS_TOPIC,
    }).catch(() => {});
    if (!reliable) {
      pendingPreview = publication;
      void publication.finally(() => { if (pendingPreview === publication) pendingPreview = undefined; });
    }
  }

  function scheduleExpiration() {
    clearTimeout(expiration);
    if (!strokes.value.length) return;
    expiration = setTimeout(() => {
      const now = Date.now();
      strokes.value = strokes.value.filter(stroke => stroke.expires > now);
      scheduleExpiration();
    }, Math.max(1, Math.min(...strokes.value.map(stroke => stroke.expires)) - Date.now()));
  }

  function putStroke(owner: string, author: string, message: StrokeMessage) {
    const older = strokes.value.find(stroke => stroke.owner === owner && stroke.author === author && stroke.id === message.id);
    if (older && older.points.length >= message.points.length) return;
    strokes.value = [...strokes.value.filter(stroke => stroke !== older).slice(-(strokeLimit - 1)),
      { owner, author, sid: message.sid, id: message.id, points: message.points,
        color: older?.color ?? normalizeAnnotationColor(message.color) ?? DEFAULT_ANNOTATION_COLOR, expires: Date.now() + strokeLifetimeMs }];
    scheduleExpiration();
  }

  function clearStrokes(owner: string, sid?: string) {
    strokes.value = strokes.value.filter(stroke => stroke.owner !== owner || (sid && stroke.sid !== sid));
    scheduleExpiration();
  }

  function viewers(currentRoom: Room, share: AnnotationShare) {
    return [...currentRoom.remoteParticipants.keys()].filter(identity => !share.onlyViewer || share.onlyViewer === identity);
  }

  function updateLocalShare() {
    const previous = ownPermit;
    const currentRoom = room();
    const share = localShare();
    if (previous?.sid === share?.sid && previous?.onlyViewer === share?.onlyViewer) return;
    ownPermit = null;
    if (!currentRoom) return;
    if (previous) {
      clearStrokes(currentRoom.localParticipant.identity, previous.sid);
      send(currentRoom, viewers(currentRoom, previous), { type: 'permit', sid: previous.sid, key: null });
    }
    if (!share) return;
    ownPermit = { ...share, key: crypto.randomUUID() };
    send(currentRoom, viewers(currentRoom, share), { type: 'permit', sid: share.sid, key: ownPermit.key });
  }

  function disclose(identity: string, requestedSid: string) {
    const currentRoom = room();
    const share = localShare();
    if (!currentRoom || share?.sid !== requestedSid
        || (share.onlyViewer && identity !== share.onlyViewer) || !currentRoom.remoteParticipants.has(identity)) return;
    const permit = ownPermit;
    const key = permit?.sid === share.sid && permit.onlyViewer === share.onlyViewer ? permit.key : null;
    send(currentRoom, [identity], { type: 'permit', sid: share.sid, key });
  }

  function query(identity: string, sid: string) {
    const currentRoom = room();
    if (currentRoom?.remoteParticipants.has(identity)) send(currentRoom, [identity], { type: 'query', sid });
  }

  function canDraw(identity: string, sid: string) {
    const publication = room()?.remoteParticipants.get(identity)?.getTrackPublication(Track.Source.ScreenShare);
    return permits.value.get(identity)?.sid === sid && publication?.trackSid === sid && Boolean(publication.track);
  }

  function draw(identity: string, sid: string, id: string, points: AnnotationPoint[],
    delivery: 'local' | 'preview' | 'complete', color = brush.current.value) {
    const currentRoom = room();
    const permit = permits.value.get(identity);
    if (!currentRoom || !permit || !canDraw(identity, sid)) return;
    const message: StrokeMessage = { type: 'stroke', ...permit, id, points, color };
    putStroke(identity, currentRoom.localParticipant.identity, message);
    if (delivery !== 'local') send(currentRoom, [identity], message, delivery === 'complete');
  }

  function forgetPeer(identity: string, sid?: string) {
    const permit = permits.value.get(identity);
    if (permit && (!sid || permit.sid === sid)) {
      const next = new Map(permits.value);
      next.delete(identity);
      permits.value = next;
    }
    clearStrokes(identity, sid);
    if (!sid) {
      received.delete(identity);
      strokes.value = strokes.value.filter(stroke => stroke.author !== identity);
      scheduleExpiration();
    }
  }

  function receive(currentRoom: Room, identity: string, payload: Uint8Array) {
    const sender = currentRoom.remoteParticipants.get(identity);
    if (!sender || currentRoom !== room()) return;
    const message = decodeMessage(payload);
    if (!message) return;
    if (message.type === 'query') { disclose(identity, message.sid); return; }
    if (message.type === 'permit') {
      if (sender.getTrackPublication(Track.Source.ScreenShare)?.trackSid !== message.sid) return;
      const previous = permits.value.get(identity);
      if (previous?.sid === message.sid && previous.key === message.key) return;
      if (previous) forgetPeer(identity, previous.sid);
      if (message.key) permits.value = new Map(permits.value).set(identity, { sid: message.sid, key: message.key });
      return;
    }
    const share = localShare();
    const permit = ownPermit;
    if (!share || share.sid !== message.sid || permit?.sid !== message.sid || permit.onlyViewer !== share.onlyViewer || permit.key !== message.key
        || (share.onlyViewer && share.onlyViewer !== identity)) return;
    const now = Date.now();
    let rate = received.get(identity);
    if (!rate || now - rate.started >= 1000) { rate = { started: now, count: 0 }; received.set(identity, rate); }
    if (++rate.count > 30) return;
    putStroke(currentRoom.localParticipant.identity, identity, message);
  }

  function ownTrackEnded(identity: string, sid: string) {
    if (ownPermit?.sid === sid) ownPermit = null;
    clearStrokes(identity, sid);
  }

  function reset() {
    ownPermit = null;
    permits.value = new Map();
    strokes.value = [];
    received.clear();
    clearTimeout(expiration);
    pendingPreview = undefined;
  }

  return { brush, strokes, updateLocalShare, canDraw, draw, query, receive, forgetPeer, ownTrackEnded, reset };
}

export const screenAnnotationsKey: InjectionKey<ReturnType<typeof useScreenAnnotations>> = Symbol('screenAnnotations');
