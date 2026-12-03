import type { Room } from 'livekit-client';
import { describe, expect, it, vi } from 'vitest';
import { SCREEN_ANNOTATIONS_TOPIC, useScreenAnnotations } from './screenAnnotations';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fixture(onlyViewer?: string) {
  let ownShare = { sid: 'owner-video', onlyViewer };
  const publishData = vi.fn(async (_payload: Uint8Array, _options: { destinationIdentities: string[]; topic: string; reliable: boolean }) => {});
  const viewerVideo = { trackSid: 'viewer-video', track: {} };
  const room = { localParticipant: { identity: 'owner', publishData }, remoteParticipants: new Map([
    ['viewer', { getTrackPublication: () => viewerVideo }], ['other', { getTrackPublication: () => undefined }],
  ]) } as unknown as Room;
  const annotations = useScreenAnnotations({ room: () => room, localShare: () => ownShare });
  return { annotations, publishData, viewerVideo,
    receive: (from: string, value: object) => annotations.receive(room, from, encoder.encode(JSON.stringify(value))),
    switchSource: () => { ownShare = { sid: 'replacement', onlyViewer }; } };
}

describe('共享画面标记', () => {
  it('公开画面也只给申请者授予画笔，撤销、换源和过期使原笔迹失效', () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      const recipient = { identity: 'viewer', sid: 'owner-video' };
      f.annotations.setRecipient(recipient);
      const [packet, options] = f.publishData.mock.calls[0]!;
      expect(options).toEqual({ destinationIdentities: ['viewer'], topic: SCREEN_ANNOTATIONS_TOPIC, reliable: true });
      const permit = JSON.parse(decoder.decode(packet));
      const stroke = { ...permit, type: 'stroke', id: 'stroke-1', points: [[300, 400], [400, 430]] };
      f.receive('other', { type: 'query', sid: 'owner-video' });
      const [queryResponse, queryOptions] = f.publishData.mock.calls.at(-1)!;
      expect(queryOptions.destinationIdentities).toEqual(['other']);
      expect(JSON.parse(decoder.decode(queryResponse)).key).toBeNull();
      f.receive('other', stroke);
      f.receive('viewer', { ...stroke, points: [[1001, 0]] });
      expect(f.annotations.strokes.value).toHaveLength(0);
      f.receive('viewer', stroke);
      f.receive('viewer', { ...stroke, points: [[300, 400]] });
      expect(f.annotations.strokes.value[0]?.points).toEqual(stroke.points);
      vi.advanceTimersByTime(5_000);
      expect(f.annotations.strokes.value).toHaveLength(0);
      f.annotations.setRecipient(null);
      const [revocation, revocationOptions] = f.publishData.mock.calls.at(-1)!;
      expect(revocationOptions.destinationIdentities).toEqual(['viewer']);
      expect(JSON.parse(decoder.decode(revocation)).key).toBeNull();
      f.receive('viewer', { ...stroke, id: 'after-revocation' });
      expect(f.annotations.strokes.value).toHaveLength(0);
      f.annotations.setRecipient(recipient);
      f.receive('viewer', stroke);
      expect(f.annotations.strokes.value).toHaveLength(0);
      f.switchSource();
      f.receive('viewer', stroke);
      expect(f.annotations.strokes.value).toHaveLength(0);
    } finally { f.annotations.reset(); vi.useRealTimers(); }
  });

  it('私密画面和已换源的轨道均不会发出不匹配的许可', () => {
    const f = fixture('viewer');
    f.annotations.setRecipient({ identity: 'other', sid: 'owner-video' });
    f.switchSource();
    f.annotations.setRecipient({ identity: 'viewer', sid: 'owner-video' });
    expect(f.publishData).not.toHaveBeenCalled();
  });

  it('观看者只为实际订阅的同一轨道启用画笔，结束笔迹只发送给分享者', () => {
    const f = fixture();
    try {
      f.receive('other', { type: 'permit', sid: 'viewer-video', key: 'wrong-owner' });
      expect(f.annotations.canDraw('other', 'viewer-video')).toBe(false);
      f.receive('viewer', { type: 'permit', sid: 'viewer-video', key: 'viewer-permit' });
      expect(f.annotations.canDraw('viewer', 'viewer-video')).toBe(true);
      f.annotations.draw('viewer', 'viewer-video', 'first-mark', [[70, 90]], 'local');
      expect(f.publishData).not.toHaveBeenCalled();
      f.annotations.draw('viewer', 'viewer-video', 'first-mark', [[70, 90]], 'complete');
      expect(f.publishData.mock.calls[0]?.[1]).toEqual({ destinationIdentities: ['viewer'], topic: SCREEN_ANNOTATIONS_TOPIC, reliable: true });
      f.viewerVideo.trackSid = 'replacement';
      expect(f.annotations.canDraw('viewer', 'viewer-video')).toBe(false);
      f.receive('viewer', { type: 'permit', sid: 'replacement', key: 'new-permit' });
      f.annotations.forgetPeer('viewer', 'viewer-video');
      expect(f.annotations.canDraw('viewer', 'replacement')).toBe(true);
      f.receive('viewer', { type: 'permit', sid: 'replacement', key: null });
      expect(f.annotations.canDraw('viewer', 'replacement')).toBe(false);
      expect(f.annotations.strokes.value).toHaveLength(0);
    } finally { f.annotations.reset(); }
  });
});
