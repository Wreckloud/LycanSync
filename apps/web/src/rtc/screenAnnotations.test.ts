import type { Room } from 'livekit-client';
import { describe, expect, it, vi } from 'vitest';
import { SCREEN_ANNOTATIONS_TOPIC, useScreenAnnotations, type AnnotationPoint } from './screenAnnotations';
import { ANNOTATION_CAPTION_HOLD_MS, ANNOTATION_FADE_MS } from './annotationGeometry';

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
  it('桌面笔迹状态跟随当前授权，仅同步给允许的观看者，切换来源后重置', () => {
    const f = fixture('viewer');
    f.setEnabled(true);
    const grant = f.lastPacket().message;
    f.annotations.setMonitorInkVisible(true);
    expect(f.lastPacket().options.destinationIdentities).toEqual(['viewer']);
    expect(f.lastPacket().message).toEqual({ ...grant, inkInVideo: true });
    f.receive('viewer', { type: 'query', sid: grant.sid });
    expect(f.lastPacket().message.inkInVideo).toBe(true);
    f.switchSource('next');
    expect(f.annotations.inkInVideo('owner', 'next')).toBe(false);
    f.annotations.reset();
  });

  it('旧版共享端继续绘制数据笔迹，显示方式切换不清空历史或授予新权限', () => {
    const f = fixture();
    const sid = 'viewer-video';
    const permit = { type: 'permit', sid, key: 'viewer-permit' };
    f.receive('viewer', permit);
    expect(f.annotations.inkInVideo('viewer', sid)).toBe(false);
    f.annotations.draw('viewer', sid, 'mark', [[40, 50]], 'complete');
    f.receive('viewer', { ...permit, inkInVideo: true });
    expect(f.annotations.inkInVideo('viewer', sid)).toBe(true);
    expect(f.annotations.strokes.value).toHaveLength(1);
    expect(f.annotations.drawingKey('viewer', sid)).toBe(permit.key);
    f.receive('viewer', { ...permit, key: null });
    expect(f.annotations.inkInVideo('viewer', sid)).toBe(false);
    expect(f.annotations.strokes.value).toHaveLength(0);
    f.annotations.reset();
  });

  it('共享者将相同的分段笔迹同步给队友，迟到观看者收到留痕，擦除覆盖整个笔画', () => {
    vi.useFakeTimers();
    const peers = new Map<string, { room: Room; annotations: ReturnType<typeof useScreenAnnotations> }>();
    let onlyViewer: string | undefined;
    const publication = { trackSid: 'owner-video', track: {} };
    function peer(identity: string) {
      const remoteParticipants = new Map<string, { getTrackPublication: () => typeof publication | undefined }>();
      for (const [remote, client] of peers) {
        remoteParticipants.set(remote, { getTrackPublication: () => remote === 'owner' ? publication : undefined });
        vi.mocked(client.room.remoteParticipants).set(identity, { getTrackPublication: () => undefined } as never);
      }
      const publishData = vi.fn(async (packet: Uint8Array, { destinationIdentities }: { destinationIdentities: string[] }) => {
        for (const destination of destinationIdentities) {
          const recipient = peers.get(destination);
          if (recipient) recipient.annotations.receive(recipient.room, identity, packet);
        }
      });
      const room = { localParticipant: { identity, publishData }, remoteParticipants } as unknown as Room;
      const annotations = useScreenAnnotations({ room: () => room, localShare: () => identity === 'owner' ? { sid: publication.trackSid, onlyViewer } : null });
      peers.set(identity, { room, annotations });
      return { room, annotations, publishData };
    }
    try {
      const owner = peer('owner');
      const painter = peer('painter');
      const teammate = peer('teammate');
      owner.annotations.updateLocalShare();
      const sid = publication.trackSid;
      const first: AnnotationPoint[] = [[75, 150], [100, 156], [150, 160]];
      const last: AnnotationPoint[] = [[150, 160], [160, 200]];
      const style = { width: 8, mode: 'keep' } as const;
      expect(painter.annotations.canUndo('owner', sid)).toBe(false);
      painter.annotations.draw('owner', sid, 'hill', first, 'segment', '#77bcff', { ...style, part: 0 });
      expect(teammate.annotations.strokes.value[0]?.active).toBe(true);
      painter.annotations.draw('owner', sid, 'hill', last, 'complete', '#77bcff', { ...style, part: 1 });
      expect(painter.annotations.canUndo('owner', sid)).toBe(true);
      expect(teammate.annotations.canUndo('owner', sid)).toBe(false);
      const recent = () => teammate.annotations.strokes.value.find(stroke => stroke.captionUntil !== undefined);
      expect(recent()).toMatchObject({ points: last, part: 1, active: false, captionUntil: Date.now() + ANNOTATION_CAPTION_HOLD_MS });
      expect(owner.annotations.strokes.value.find(stroke => stroke.captionUntil !== undefined)?.captionUntil).toBe(recent()?.captionUntil);
      expect(painter.annotations.strokes.value.every(stroke => stroke.captionUntil === undefined)).toBe(true);
      vi.advanceTimersByTime(ANNOTATION_CAPTION_HOLD_MS - 1);
      expect(recent()).toBeDefined();
      vi.advanceTimersByTime(1);
      expect(recent()).toBeUndefined();
      const geometry = (client: typeof owner | { annotations: typeof owner.annotations }) =>
        client.annotations.strokes.value.map(({ id, part, author, points, color, width, active }) => ({ id, part, author, points, color, width, active }));
      expect(geometry(teammate)).toEqual(geometry(owner));
      expect(geometry(painter)).toEqual(geometry(owner));
      expect(geometry(owner)).toEqual([
        { id: 'hill', part: 0, author: 'painter', points: first, color: '#77bcff', width: 8, active: false },
        { id: 'hill', part: 1, author: 'painter', points: last, color: '#77bcff', width: 8, active: false },
      ]);
      vi.advanceTimersByTime(20_000);
      const newcomer = peer('newcomer');
      newcomer.annotations.query('owner', sid);
      expect(geometry(newcomer)).toEqual(geometry(owner));
      teammate.annotations.erase('owner', sid, [{ author: 'painter', id: 'hill' }]);
      expect(geometry(teammate)).toHaveLength(2);
      const retained = painter.publishData.mock.calls.at(-1)![0];
      painter.annotations.setMode('owner', sid, 'fade');
      const fadeAt = Date.now() + 2_000;
      for (const { annotations } of peers.values()) {
        expect(annotations.strokes.value.map(part => part.fadeAt)).toEqual([fadeAt, fadeAt]);
      }
      vi.advanceTimersByTime(2_000 + ANNOTATION_FADE_MS / 2);
      newcomer.annotations.query('owner', sid);
      expect(newcomer.annotations.strokes.value[0]?.fadeAt).toBe(fadeAt);
      painter.annotations.setMode('owner', sid, 'keep');
      vi.advanceTimersByTime(5_000);
      for (const client of peers.values()) {
        expect(geometry(client)).toHaveLength(2);
        expect(client.annotations.strokes.value.every(part => part.mode === 'keep' && part.fadeAt === undefined)).toBe(true);
      }
      painter.annotations.erase('owner', sid, [{ author: 'painter', id: 'hill' }]);
      owner.annotations.receive(owner.room, 'painter', retained);
      for (const client of peers.values()) expect(geometry(client)).toHaveLength(0);
      painter.annotations.undo('owner', sid);
      expect(geometry(owner)).toHaveLength(2);
      painter.annotations.undo('owner', sid);
      for (const client of peers.values()) expect(geometry(client)).toHaveLength(0);
      expect(painter.annotations.canUndo('owner', sid)).toBe(false);

      painter.annotations.draw('owner', sid, 'simultaneous', first, 'preview', '#77bcff', { ...style, part: 0 });
      teammate.annotations.draw('owner', sid, 'simultaneous', last, 'preview', '#ff737e', { ...style, part: 0 });
      const jointStrokes = () => newcomer.annotations.strokes.value;
      expect(jointStrokes().filter(stroke => stroke.active).map(stroke => stroke.author)).toEqual(['painter', 'teammate']);
      painter.annotations.draw('owner', sid, 'simultaneous', first, 'complete', '#77bcff', { ...style, part: 0 });
      vi.advanceTimersByTime(ANNOTATION_CAPTION_HOLD_MS);
      expect(jointStrokes()).toMatchObject([
        { author: 'painter', points: first, active: false, captionUntil: undefined },
        { author: 'teammate', points: last, active: true },
      ]);
      teammate.annotations.draw('owner', sid, 'simultaneous', last, 'complete', '#ff737e', { ...style, part: 0 });
      painter.annotations.setMode('owner', sid, 'fade');
      vi.advanceTimersByTime(2_000 + ANNOTATION_FADE_MS);
      expect(painter.annotations.canUndo('owner', sid)).toBe(false);
      painter.annotations.setMode('owner', sid, 'keep');
      for (const client of peers.values()) expect(geometry(client)).toMatchObject([{ author: 'teammate', points: last, color: '#ff737e' }]);
      teammate.annotations.clear('owner', sid);

      onlyViewer = 'painter';
      owner.annotations.updateLocalShare();
      painter.annotations.draw('owner', sid, 'private', first, 'complete', '#77bcff', { ...style, part: 0 });
      teammate.annotations.query('owner', sid);
      expect(geometry(owner)).toHaveLength(1);
      expect(geometry(teammate)).toHaveLength(0);
      expect(geometry(newcomer)).toHaveLength(0);
      expect(owner.annotations.canDraw('owner', sid)).toBe(false);
      owner.annotations.draw('owner', sid, 'own-mark', last, 'complete', '#75dda6', { ...style, part: 0 });
      expect(geometry(owner)).toHaveLength(1);
      expect(geometry(painter)).toEqual(geometry(owner));
      expect(geometry(teammate)).toHaveLength(0);
      painter.annotations.clear('owner', sid);
      expect(geometry(owner)).toHaveLength(0);
      expect(geometry(painter)).toHaveLength(0);
    } finally {
      for (const client of peers.values()) client.annotations.reset();
      vi.useRealTimers();
    }
  });

  it('切换模式只同步当前画面自己完成的笔迹，按整笔分批且不覆盖撤销记录', () => {
    const f = fixture();
    const sid = 'viewer-video';
    try {
      f.receive('viewer', { type: 'permit', sid, key: 'viewer-permit' });
      for (let i = 0; i < 9; i++) f.annotations.draw('viewer', sid, 'mark-' + i, [[1, 2]], 'complete');
      f.annotations.draw('viewer', sid, 'pending', [[1, 2]], 'segment');
      f.annotations.draw('viewer', sid, 'pending', [[2, 3]], 'preview', '#77bcff', { part: 1, mode: 'fade', width: 5 });
      f.publishData.mockClear();
      f.annotations.setMode('viewer', 'old-video', 'keep');
      expect(f.annotations.brush.mode.value).toBe('fade');
      f.annotations.setMode('viewer', sid, 'keep');
      expect(f.publishData).toHaveBeenCalledTimes(2);
      expect(f.lastPacket()).toMatchObject({
        message: { type: 'setMode', ids: ['mark-8'], mode: 'keep', sid, key: 'viewer-permit' },
        options: { reliable: true, destinationIdentities: ['viewer'] },
      });
      expect(f.annotations.strokes.value.filter(part => part.mode === 'fade').map(part => part.id)).toEqual(['pending', 'pending']);
      f.annotations.setMode('viewer', sid, 'keep');
      expect(f.publishData).toHaveBeenCalledTimes(2);

      f.setEnabled(true);
      const permit = f.lastPacket().message;
      f.receive('viewer', { ...permit, type: 'stroke', id: 'mark-8', points: [[1, 2]] });
      const change = { ...permit, type: 'setMode', mode: 'keep', ids: ['mark-8'] };
      f.publishData.mockClear();
      f.receive('other', { ...change, author: 'viewer' });
      f.receive('viewer', { ...change, key: 'expired' });
      f.receive('viewer', { ...change, mode: 'invalid' });
      f.receive('viewer', { ...change, ids: Array(9).fill('mark-8') });
      expect(f.publishData).not.toHaveBeenCalled();
      f.receive('viewer', change);
      expect(f.lastPacket()).toMatchObject({
        message: { type: 'modeChanged', author: 'viewer', mode: 'keep', ids: ['mark-8'] },
        options: { reliable: true, destinationIdentities: ['other'] },
      });
      f.receive('viewer', { ...permit, type: 'undo' });
      expect(f.annotations.strokes.value.filter(part => part.id === 'mark-8')).toMatchObject([{ owner: 'viewer', mode: 'keep' }]);
    } finally { f.annotations.reset(); }
  });

  it('同一段连续预览复用到期检查，停笔后仍以最后一次更新为准', () => {
    vi.useFakeTimers();
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const f = fixture();
    try {
      f.receive('viewer', { type: 'permit', sid: 'viewer-video', key: 'permit' });
      for (let x = 0; x < 50; x++) {
        f.annotations.draw('viewer', 'viewer-video', 'line', [[x, 10]], 'local');
        vi.advanceTimersByTime(10);
      }
      expect(timer).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(5_900);
      expect(f.annotations.strokes.value).toHaveLength(1);
      vi.advanceTimersByTime(100);
      expect(f.annotations.strokes.value).toHaveLength(0);
    } finally { f.annotations.reset(); timer.mockRestore(); vi.useRealTimers(); }
  });

  it('128 笔或 512 段满时整笔移除最早笔迹', () => {
    const f = fixture();
    try {
      const sid = 'viewer-video';
      f.receive('viewer', { type: 'permit', sid, key: 'permit' });
      const draw = (id: string, count: number) => {
        for (let part = 0; part < count; part++) {
          f.annotations.draw('viewer', sid, id, [[1, 2]], part === count - 1 ? 'complete' : 'segment', '#77bcff',
            { mode: 'keep', width: 5, part });
        }
      };
      draw('first', 3);
      for (let i = 1; i < 128; i++) draw('line-' + i, 1);
      expect(f.annotations.strokes.value).toHaveLength(130);
      draw('last', 1);
      expect(f.annotations.strokes.value).toHaveLength(128);
      expect(f.annotations.strokes.value[0]?.id).toBe('line-1');
      f.annotations.clear('viewer', sid);
      draw('long', 100);
      draw('longer', 412);
      expect(f.annotations.strokes.value).toHaveLength(512);
      draw('extra', 1);
      expect(f.annotations.strokes.value).toHaveLength(413);
      expect(f.annotations.strokes.value[0]?.id).toBe('longer');
    } finally { f.annotations.reset(); }
  });

  it('预览限频后仍能收笔、连续擦完整板、一步撤销及分批清屏', () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.setEnabled(true);
      const permit = f.lastPacket().message;
      const stroke = { ...permit, type: 'stroke', points: [[1, 2]], mode: 'keep' };
      for (let i = 0; i < 127; i++) {
        f.receive('viewer', { ...stroke, id: 'line-' + i });
        vi.advanceTimersByTime(100);
      }
      for (let i = 0; i < 65; i++) f.receive('viewer', { ...stroke, id: 'last', phase: 'preview' });
      f.receive('viewer', { ...stroke, id: 'last', phase: 'complete' });
      expect(f.annotations.strokes.value.at(-1)).toMatchObject({ id: 'last', active: false });
      const erase = (operationId: string, batchSize: number) => {
        const targets = f.annotations.strokes.value.map(({ id, author }) => ({ id, author }));
        expect(targets).toHaveLength(128);
        f.publishData.mockClear();
        for (let i = 0; i < targets.length; i += batchSize) {
          f.receive('viewer', { ...permit, type: 'erase', operationId, targets: targets.slice(i, i + batchSize) });
        }
        expect(f.annotations.strokes.value).toHaveLength(0);
        expect(f.publishData).toHaveBeenCalledTimes(128 / batchSize);
        expect(f.lastPacket()).toMatchObject({ message: { type: 'removed' }, options: { reliable: true } });
        f.receive('viewer', { ...permit, type: 'erase', operationId, targets: targets.slice(0, 1) });
        expect(f.publishData).toHaveBeenCalledTimes(128 / batchSize);
      };
      erase('drag', 1);
      f.receive('viewer', { ...permit, type: 'undo' });
      erase('clear', 8);
      f.receive('viewer', { ...permit, type: 'undo' });
      expect(f.annotations.strokes.value).toHaveLength(128);
    } finally { f.annotations.reset(); vi.useRealTimers(); }
  });

  it('每人只保留最近二十步，淡出的笔迹清空后仍按原期限失效', () => {
    vi.useFakeTimers();
    const f = fixture();
    try {
      f.setEnabled(true);
      const permit = f.lastPacket().message;
      for (let i = 0; i < 21; i++) {
        f.receive('viewer', { ...permit, type: 'stroke', id: 'line-' + i, mode: 'keep', points: [[1, 2]] });
      }
      for (let i = 0; i < 21; i++) f.receive('viewer', { ...permit, type: 'undo' });
      expect(f.annotations.strokes.value.map(stroke => stroke.id)).toEqual(['line-0']);
      expect(f.lastPacket().message).toMatchObject({ type: 'undoState', available: false });
      f.receive('viewer', { ...permit, type: 'stroke', id: 'temp', mode: 'fade', holdMs: 2000, points: [[2, 3]] });
      f.receive('viewer', { ...permit, type: 'erase', targets: [{ author: 'viewer', id: 'temp' }] });
      vi.advanceTimersByTime(2000 + ANNOTATION_FADE_MS);
      expect(f.lastPacket().message).toMatchObject({ type: 'undoState', available: false });
      f.receive('viewer', { ...permit, type: 'undo' });
      expect(f.annotations.strokes.value.map(stroke => stroke.id)).toEqual(['line-0']);
    } finally { f.annotations.reset(); vi.useRealTimers(); }
  });

  it('每人独立多步撤销，整笔绘制、连续擦除和清屏都由分享端同步', () => {
    const f = fixture();
    const sid = 'owner-video';
    const points: AnnotationPoint[] = [[15, 40], [40, 60]];
    const style = { part: 0, width: 8, mode: 'keep' } as const;
    const visible = () => f.annotations.strokes.value.map(({ author, id }) => ({ author, id }));
    const { annotations } = f;
    try {
      f.setEnabled(true);
      const { key } = f.lastPacket().message;
      const draw = (author: string, id: string, operationId?: string) => f.receive(author, {
        type: 'stroke', key, sid, id, operationId, points, phase: 'complete', ...style,
      });
      const undo = (author: string) => f.receive(author, { type: 'undo', key, sid });
      const erase = (id: string) => f.receive('viewer', {
        type: 'erase', key, sid, operationId: 'one-drag', targets: [{ author: 'viewer', id }],
      });

      draw('viewer', 'first');
      draw('viewer', 'second');
      draw('other', 'peer-line');
      draw('viewer', 'long-first', 'long-gesture');
      draw('viewer', 'long-last', 'long-gesture');
      undo('viewer');
      const earlier = [{ author: 'viewer', id: 'first' }, { author: 'viewer', id: 'second' }, { author: 'other', id: 'peer-line' }];
      expect(visible()).toEqual(earlier);

      erase('first');
      erase('second');
      expect(visible()).toEqual([earlier[2]]);
      undo('viewer');
      expect(visible().map(({ author }) => author)).toEqual(['other', 'viewer', 'viewer']);
      expect(visible().slice(1).every(({ id }) => !['first', 'second'].includes(id))).toBe(true);
      expect(f.lastPacket()).toMatchObject({
        message: { type: 'ink', phase: 'complete', author: 'viewer', points, ...style },
        options: { reliable: true, destinationIdentities: ['viewer', 'other'] },
      });

      draw('viewer', 'before-clear');
      for (let index = 0; index < 9; index++) draw('viewer', `extra-${index}`);
      const countBeforeClear = visible().length;
      const viewerTargets = visible().filter(({ author }) => author === 'viewer');
      for (const targets of [viewerTargets.slice(0, 8), viewerTargets.slice(8)]) {
        f.receive('viewer', { type: 'erase', key, sid, operationId: 'one-clear', targets });
      }
      expect(visible()).toEqual([earlier[2]]);
      annotations.clear('owner', sid);
      expect(visible()).toEqual([earlier[2]]);
      draw('other', 'new-line');
      undo('viewer');
      expect(visible()).toHaveLength(countBeforeClear + 1);
      expect(visible().slice(0, 2)).toEqual([earlier[2], { author: 'other', id: 'new-line' }]);
      undo('viewer');
      expect(visible()).toHaveLength(countBeforeClear);
      undo('viewer');
      expect(visible()).toHaveLength(countBeforeClear - 1);
      undo('other');
      expect(visible().some(({ id }) => id === 'new-line')).toBe(false);

      f.switchSource('next-video');
      annotations.undo('owner', sid);
      expect(visible()).toEqual([]);
    } finally { annotations.reset(); }
  });

  it('开启授权后公开画面的当前和迟到观看者均可绘制，关闭立即撤销', () => {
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
      const oldDrawingKey = f.annotations.drawingKey('viewer', 'viewer-video');
      f.receive('viewer', { type: 'permit', sid: 'viewer-video', key: 'same-sid-new-source' });
      f.annotations.draw('viewer', 'viewer-video', 'old-gesture', [[70, 90]], 'complete', '#77bcff',
        { width: 5, mode: 'keep', part: 0, key: oldDrawingKey });
      expect(f.publishData).toHaveBeenCalledTimes(1);
      expect(f.annotations.strokes.value).toHaveLength(0);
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
