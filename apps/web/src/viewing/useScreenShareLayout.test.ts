import { EventEmitter } from 'node:events';
import { effectScope, nextTick, ref, shallowRef } from 'vue';
import { RoomEvent, type Participant, type Room } from 'livekit-client';
import { expect, it } from 'vitest';
import { useScreenShareLayout } from './useScreenShareLayout';

it('预览其他分组时保留观看高度，空组回到卡片，原地加入不打断聚焦', () => {
  const f = fixture();
  try {
    f.view.select('A');
    f.view.height.value = 390;
    f.participants.value = f.participants.value.slice(1);
    f.view.refreshGroup(true);
    expect(f.view.mode.value).toBe('grid');
    expect(f.view.height.value).toBe(390);
    expect(f.view.displayed.value.map(share => share.participant.identity)).toEqual(['B', 'C']);
    f.view.select('B');
    f.view.refreshGroup(false);
    expect(f.view.focusedShare.value?.participant.identity).toBe('B');
    f.participants.value = [];
    f.view.refreshGroup(true);
    expect(f.view.mode.value).toBe('collapsed');
  } finally { f.scope.stop(); }
});

function fixture() {
  const room = shallowRef(new EventEmitter() as unknown as Room);
  const participants = shallowRef(['A', 'B', 'C'].map(identity => ({ identity, isScreenShareEnabled: true,
    getTrackPublication: () => ({ trackSid: identity + '-video' }) }) as unknown as Participant));
  const revision = ref(0), status = ref('connected');
  const sessions: Record<string, string> = { A: 'a', B: 'b', C: 'c' };
  const privateShares = new Set<string>();
  const timings = shallowRef<Record<string, { trackSid: string; startedAt: number }>>({});
  const scope = effectScope();
  const view = scope.run(() => useScreenShareLayout({ room: () => room.value,
    participants: () => participants.value, revision: () => revision.value, status: () => status.value,
    session: identity => sessions[identity], timings: () => timings.value,
    privateControl: identity => privateShares.has(identity) ? '画面未公开' : '',
  }))!;
  return { room, participants, revision, status, sessions, privateShares, timings, scope, view };
}

it('晚到的时长与轨道匹配后校准，布局和同一会话重连保留计时', async () => {
  const f = fixture();
  const first = f.view.shares.value[0]!;
  f.timings.value = { A: { trackSid: 'old-video', startedAt: -90000 } }; await nextTick();
  expect(f.view.shares.value[0]!.observedAt).toBe(first.observedAt);
  f.timings.value = { A: { trackSid: 'A-video', startedAt: -30000 } }; await nextTick();
  f.view.grid(); f.view.select('A');
  f.status.value = 'reconnecting'; f.status.value = 'connected'; f.room.value.emit(RoomEvent.Reconnected);
  expect(f.view.focusedShare.value?.observedAt).toBe(-30000);
  expect(f.view.focusedShare.value?.key).toBe(first.key);
  f.scope.stop();
});

it('预览点击直接聚焦，再点同一共享保持聚焦；头像和私密画面不进入观看', () => {
  const f = fixture();
  expect(f.view.mode.value).toBe('collapsed');
  f.view.select('A');
  expect(f.view.mode.value).toBe('focus');
  f.view.select('A');
  expect(f.view.focusedShare.value?.participant.identity).toBe('A');
  f.view.select('B');
  expect(f.view.focusedShare.value?.participant.identity).toBe('B');
  f.view.select('B');
  expect(f.view.mode.value).toBe('focus');
  f.privateShares.add('A');
  f.participants.value = f.participants.value.map(participant => participant.identity === 'B'
    ? { ...participant, isScreenShareEnabled: false } as Participant : participant);
  f.revision.value++;
  expect(f.view.select('A')).toBe(false);
  expect(f.view.select('B')).toBe(false);
  f.scope.stop();
});

it('连续选择立即采用最新布局，退出与来源失效仍立即收起', () => {
  const f = fixture();
  f.view.select('A');
  f.view.grid();
  expect(f.view.select('B')).toBe(true);
  expect(f.view.mode.value).toBe('focus');
  f.view.grid();
  expect(f.view.mode.value).toBe('grid');
  f.view.collapse();
  expect(f.view.mode.value).toBe('collapsed');
  f.view.select('A');
  f.participants.value = [];
  f.revision.value++;
  expect(f.view.mode.value).toBe('collapsed');
  f.scope.stop();
});

it('网格自动包含全部有效共享，新增加入、停止移除，不改变成员折叠记忆', () => {
  const f = fixture();
  f.view.select('B');
  f.view.membersVisible.value = false;
  f.view.grid();
  expect(f.view.displayed.value.map(share => share.participant.identity)).toEqual(['A', 'B', 'C']);
  f.participants.value = [...f.participants.value, { identity: 'D', isScreenShareEnabled: true,
    getTrackPublication: () => ({ trackSid: 'd' }) } as unknown as Participant];
  f.revision.value++;
  expect(f.view.displayed.value).toHaveLength(4);
  f.participants.value = f.participants.value.filter(participant => participant.identity !== 'A');
  f.privateShares.add('C'); f.revision.value++;
  expect(f.view.displayed.value.map(share => share.participant.identity)).toEqual(['B', 'D']);
  f.view.select('D');
  expect(f.view.membersVisible.value).toBe(false);
  f.view.membersVisible.value = true;
  f.view.grid(); f.view.select('B');
  expect(f.view.membersVisible.value).toBe(true);
  f.scope.stop();
});

it('聚焦停止、换源或撤回权限后收起，新共享不自动接管；单路网格仍可切换', () => {
  const f = fixture();
  f.view.grid();
  f.view.select('A');
  f.sessions.A = 'new-a'; f.revision.value++;
  expect(f.view.mode.value).toBe('collapsed');
  f.view.grid(); f.view.select('A'); f.privateShares.add('A'); f.revision.value++;
  expect(f.view.mode.value).toBe('collapsed');
  f.participants.value = f.participants.value.slice(1, 2); f.revision.value++;
  f.view.select('B');
  expect(f.view.mode.value).toBe('focus');
  f.view.grid();
  expect(f.view.mode.value).toBe('grid');
  expect(f.view.displayed.value).toHaveLength(1);
  f.participants.value = []; f.revision.value++;
  expect(f.view.mode.value).toBe('collapsed');
  f.scope.stop();
});

it('网格共享停止后仍展示其他有效来源，观察起点不因界面切换重置', () => {
  const f = fixture();
  f.view.grid();
  const observedAt = f.view.shares.value[1]!.observedAt;
  f.participants.value = f.participants.value.slice(1); f.revision.value++;
  expect(f.view.shares.value[0]!.observedAt).toBe(observedAt);
  expect(f.view.mode.value).toBe('grid');
  expect(f.view.displayed.value).toHaveLength(2);
  f.scope.stop();
});

it.each([false, true])('轨道先换时立即收起聚焦，即使会话标识晚到（轨道标识短暂缺失=%s）', missing => {
  const f = fixture();
  try {
    f.view.grid();
    f.view.select('A');
    const originalKey = f.view.focused.value;
    const replaceTrack = (trackSid?: string) => {
      f.participants.value = f.participants.value.map(participant => participant.identity === 'A'
        ? { ...participant, getTrackPublication: () => trackSid ? { trackSid } : undefined } as unknown as Participant : participant);
      f.revision.value++;
    };
    if (missing) {
      replaceTrack();
      expect(f.view.focused.value).toBe(originalKey);
    }
    replaceTrack('A-next-video');
    expect(f.sessions.A).toBe('a');
    expect(f.view.mode.value).toBe('collapsed');
    expect(f.view.focusedShare.value).toBeUndefined();
    expect(f.view.shares.value[0].key).not.toBe(originalKey);
    f.sessions.A = 'next-a';
    f.revision.value++;
    expect(f.view.mode.value).toBe('collapsed');
    expect(f.view.select('A')).toBe(true);
    expect(f.view.focusedShare.value?.trackSid).toBe('A-next-video');
  } finally { f.scope.stop(); }
});

it('重连空快照不收起聚焦；重连完成核验会话，切房清空且旧事件无效', () => {
  const f = fixture(); f.view.grid(); f.view.select('A');
  const participants = f.participants.value;
  f.status.value = 'reconnecting'; f.participants.value = []; f.revision.value++;
  expect(f.view.mode.value).toBe('focus');
  f.participants.value = participants; f.status.value = 'connected';
  f.room.value.emit(RoomEvent.Reconnected);
  expect(f.view.focusedShare.value?.participant.identity).toBe('A');
  f.sessions.A = 'new-a'; f.room.value.emit(RoomEvent.Reconnected);
  expect(f.view.mode.value).toBe('collapsed');
  const oldRoom = f.room.value;
  f.room.value = new EventEmitter() as unknown as Room;
  oldRoom.emit(RoomEvent.Reconnected);
  expect(f.view.mode.value).toBe('collapsed');
  f.scope.stop();
});
