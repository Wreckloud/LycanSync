import type { Room } from 'livekit-client';
import { describe, expect, it, vi } from 'vitest';
import { SCREEN_ANNOTATIONS_TOPIC, useScreenAnnotations } from './screenAnnotations';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function fixture(onlyViewer?: string) {
  let ownShare = { sid: 'owner-video', onlyViewer };
  let enabled = false;
  const publishData = vi.fn(async (_payload: Uint8Array, _options: { destinationIdentities: string[]; topic: string; reliable: boolean }) => {});
  const viewerVideo = { trackSid: 'viewer-video', track: {} };
  const remoteParticipants = new Map([
    ['viewer', { getTrackPublication: () => viewerVideo }], ['other', { getTrackPublication: () => undefined }],
  ]);
  const room = { localParticipant: { identity: 'owner', publishData }, remoteParticipants } as unknown as Room;
  const annotations = useScreenAnnotations({ room: () => room, localShare: () => enabled ? ownShare : null });
  const lastPacket = () => {
    const [packet, options] = publishData.mock.calls.at(-1)!;
    return { message: JSON.parse(decoder.decode(packet)), options };
  };
  return { annotations, publishData, viewerVideo,
    lastPacket,
    receive: (from: string, value: object) => annotations.receive(room, from, encoder.encode(JSON.stringify(value))),
    setEnabled: (value: boolean) => { enabled = value; annotations.updateLocalShare(); },
    switchSource: (sid: string) => { ownShare = { ...ownShare, sid }; annotations.updateLocalShare(); },
    restrictTo: (identity: string) => { ownShare = { ...ownShare, onlyViewer: identity }; annotations.updateLocalShare(); },
    join: (identity: string) => remoteParticipants.set(identity, { getTrackPublication: () => undefined }) };
}

describe('共享画面标记', () => {
  it('默认关闭，开启后公开画面的当前和迟到观看者均可绘制，关闭立即撤销', () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.receive('viewer', { type: 'query', sid: 'owner-video' });
      expect(f.publishData).not.toHaveBeenCalled();
      f.setEnabled(true);
      const { message: permit, options } = f.lastPacket();
      expect(options).toEqual({ destinationIdentities: ['viewer', 'other'], topic: SCREEN_ANNOTATIONS_TOPIC, reliable: true });
      const stroke = { ...permit, type: 'stroke', id: 'stroke-1', points: [[300, 400], [400, 430]] };
      f.join('newcomer');
      f.receive('newcomer', { type: 'query', sid: 'owner-video' });
      expect(f.lastPacket().options.destinationIdentities).toEqual(['newcomer']);
      expect(f.lastPacket().message).toEqual(permit);
      f.receive('outsider', stroke);
      f.receive('viewer', { ...stroke, points: [[1001, 0]] });
      f.receive('viewer', { ...stroke, color: 'url(#invalid)' });
      expect(f.annotations.strokes.value).toHaveLength(0);
      f.receive('viewer', stroke);
      f.receive('other', { ...stroke, color: '#77BCFF' });
      f.receive('newcomer', stroke);
      expect(f.annotations.strokes.value.map(entry => entry.author)).toEqual(['viewer', 'other', 'newcomer']);
      expect(f.annotations.strokes.value.map(entry => entry.color)).toEqual(['#fff0a3', '#77bcff', '#fff0a3']);
      vi.advanceTimersByTime(5_000);
      expect(f.annotations.strokes.value).toHaveLength(0);
      f.receive('viewer', stroke);
      f.setEnabled(false);
      expect(f.lastPacket().options.destinationIdentities).toEqual(['viewer', 'other', 'newcomer']);
      expect(f.lastPacket().message.key).toBeNull();
      f.receive('viewer', { ...stroke, id: 'after-revocation' });
      expect(f.annotations.strokes.value).toHaveLength(0);
      f.setEnabled(true);
      expect(f.lastPacket().message.key).not.toBe(permit.key);
      f.receive('viewer', stroke);
      expect(f.annotations.strokes.value).toHaveLength(0);
    } finally { f.annotations.reset(); vi.useRealTimers(); }
  });

  it('范围收紧与同轨道换源使旧许可失效，私密画面只发给实际观看者', () => {
    const f = fixture();
    try {
      f.setEnabled(true);
      const publicPermit = f.lastPacket().message;
      const stroke = { ...publicPermit, type: 'stroke', id: 'mark', points: [[1, 2]] };
      f.restrictTo('viewer');
      const { message: privatePermit, options } = f.lastPacket();
      expect(options.destinationIdentities).toEqual(['viewer']);
      expect(privatePermit.key).not.toBe(publicPermit.key);
      f.receive('viewer', stroke);
      f.receive('other', { ...stroke, key: privatePermit.key });
      expect(f.annotations.strokes.value).toHaveLength(0);
      f.publishData.mockClear();
      f.receive('other', { type: 'query', sid: 'owner-video' });
      expect(f.publishData).not.toHaveBeenCalled();
      // 自动换源有时复用轨道 SID，暂停授权仍需换 key。
      f.setEnabled(false);
      f.switchSource('owner-video');
      f.setEnabled(true);
      const replacementPermit = f.lastPacket().message;
      expect(replacementPermit.key).not.toBe(privatePermit.key);
      f.receive('viewer', { ...stroke, key: privatePermit.key });
      expect(f.annotations.strokes.value).toHaveLength(0);
      f.receive('viewer', { ...stroke, key: replacementPermit.key });
      expect(f.annotations.strokes.value).toHaveLength(1);
      f.switchSource('replacement');
      expect(f.annotations.strokes.value).toHaveLength(0);
      f.receive('viewer', { ...stroke, key: replacementPermit.key });
      expect(f.annotations.strokes.value).toHaveLength(0);
    } finally { f.annotations.reset(); }
  });

  it('观看者只为实际订阅的同一轨道启用画笔，结束笔迹只发送给分享者', () => {
    const f = fixture();
    try {
      f.receive('other', { type: 'permit', sid: 'viewer-video', key: 'wrong-owner' });
      expect(f.annotations.canDraw('other', 'viewer-video')).toBe(false);
      f.receive('viewer', { type: 'permit', sid: 'viewer-video', key: 'viewer-permit' });
      expect(f.annotations.canDraw('viewer', 'viewer-video')).toBe(true);
      f.annotations.draw('viewer', 'viewer-video', 'first-mark', [[70, 90]], 'local', '#77bcff');
      expect(f.publishData).not.toHaveBeenCalled();
      f.annotations.draw('viewer', 'viewer-video', 'first-mark', [[70, 90]], 'complete', '#77bcff');
      expect(f.publishData.mock.calls[0]?.[1]).toEqual({ destinationIdentities: ['viewer'], topic: SCREEN_ANNOTATIONS_TOPIC, reliable: true });
      expect(f.lastPacket().message.color).toBe('#77bcff');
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
