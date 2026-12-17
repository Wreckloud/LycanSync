import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { computed, effectScope, nextTick, ref, watch } from 'vue';
import { expect, it, vi } from 'vitest';
import type { RtcRoomSummary } from './rtc/roomSummaryApi';

const script = parse(readFileSync(new URL('./App.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const sourceFile = ts.createSourceFile('App.ts', script, ts.ScriptTarget.Latest, true);
const functionNames = ['refreshOnActivation', 'handlePresenceNetworkRestored', 'rememberLeavingMembers', 'leaveVoice', 'roomOccupancyCount'];
const variableNames = ['leavingIdentity', 'voicePreview', 'roomSummary', 'groupHasVoiceActivity'];
const callbacks = sourceFile.statements.filter(statement => {
  if (ts.isFunctionDeclaration(statement)) return Boolean(statement.name && [...functionNames, 'refreshVisibleGroups'].includes(statement.name.text));
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations
    .some(declaration => variableNames.includes(declaration.name.getText(sourceFile)));
  return false;
}).map(statement => statement.getText(sourceFile)).join('\n');
const compiled = ts.transpile(callbacks, { target: ts.ScriptTarget.ES2022 });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}

async function settle() { for (let turn = 0; turn < 4; turn++) await nextTick(); }

function setup() {
  const scope = effectScope();
  const leaving = deferred<void>();
  const rawSummary = ref<RtcRoomSummary | null>({ participantCount: 2, participants: [
    { participantIdentity: 'user-self', displayName: '自己' }, { participantIdentity: 'user-friend', displayName: '朋友' },
  ] });
  const state = {
    localParticipant: ref({ identity: 'user-self' }),
    props: { user: { id: 'self' } }, ownPresence: { stopped: false }, presenceSnapshotLoading: ref(false),
    selectedGroupId: ref<string | null>('group'), joinedGroupId: ref<string | null>('group'),
    joiningGroupId: ref<string | null>(null), joinedGroupDetail: ref<unknown>(null),
    locallyLeftVoiceGroupId: ref<string | null>(null), roomSummaryRefreshVersion: ref(0),
    summaryError: ref<string | null>(null), ROOM_OCCUPANCY_MAX_AGE_MS: 30_000,
    roomOccupancies: ref<Record<string, { participantCount: number; observedAt: number }>>({ group: { participantCount: 2, observedAt: Date.now() } }),
    roomOccupancyRequest: new AbortController(), joinAttempt: 0, lastActivationRefreshAt: 0, listRequest: ref(null),
    departingGroupId: ref<string | null>(null), callbarLeaving: ref(false),
    pendingSwitchGroupId: ref<string | null>(null), viewerNotice: ref(''),
    rtc: { status: 'connected', participants: [{ identity: 'user-self' }, { identity: 'user-friend' }], leave: vi.fn(() => leaving.promise) },
    cancelQuickShare: vi.fn(), selectCaptureSource: vi.fn(), viewingWindows: { value: { closeAll: vi.fn() } },
    callSounds: { left: vi.fn(async () => {}) }, sendHeartbeat: vi.fn(async () => {}), updateOwnPresenceStatus: vi.fn(async () => {}),
    refreshRoomOccupancies: vi.fn(async () => {}), refreshGroups: vi.fn(async () => {}), refreshGroupPresence: vi.fn(),
    computed, watch, document: { visibilityState: 'visible' },
    useRoomSummary: (_id: unknown, _enabled: unknown, _error: unknown, _version: unknown,
      received: (id: string, summary: RtcRoomSummary) => void) => {
      watch(rawSummary, summary => { if (summary) received(state.selectedGroupId.value!, summary); });
      return { summary: rawSummary, remember: vi.fn() };
    },
  };
  const showingJoinedGroup = computed(() => state.joinedGroupId.value !== null && state.joinedGroupId.value === state.selectedGroupId.value);
  const sandbox = { ...state, showingJoinedGroup };
  const app = scope.run(() => runInNewContext(`${compiled}\n({ ${functionNames.join(', ')}, roomSummary, groupHasVoiceActivity })`, sandbox)) as {
    refreshOnActivation: () => void; handlePresenceNetworkRestored: () => void;
    leaveVoice: () => void; roomSummary: { value: RtcRoomSummary | null }; groupHasVoiceActivity: (groupId: string) => boolean | null;
  };
  return { scope, state: sandbox, app, rawSummary, leaving, stop: () => { state.ownPresence.stopped = true; scope.stop(); } };
}

it('只过滤离开的那次连接，另一台设备接入后仍显示在名单里', async () => {
  const { state, app, rawSummary, leaving, stop } = setup();
  try {
    state.localParticipant.value.identity = 'user-self:old';
    state.rtc.participants[0].identity = 'user-self:old';
    app.leaveVoice();
    rawSummary.value = { participantCount: 1, participants: [{ participantIdentity: 'user-self:new', displayName: '自己' }] };
    await settle();
    expect(app.roomSummary.value?.participants).toEqual(rawSummary.value.participants);
    leaving.resolve();
    await settle();
  } finally { stop(); }
});

it('离房立即过滤自己并保留朋友；清理确认后再刷新，旧占用请求已取消', async () => {
  const { state, app, leaving, stop } = setup();
  try {
    app.leaveVoice();
    expect(state.cancelQuickShare).toHaveBeenCalledOnce();
    expect(state.cancelQuickShare.mock.invocationCallOrder[0]).toBeLessThan(state.rtc.leave.mock.invocationCallOrder[0]);
    expect(state.joinedGroupId.value).toBeNull();
    expect(app.roomSummary.value?.participants.map((member) => member.participantIdentity)).toEqual(['user-friend']);
    expect(app.roomSummary.value?.participantCount).toBe(1);
    expect(state.roomOccupancies.value.group.participantCount).toBe(1);
    expect(state.roomOccupancyRequest.signal.aborted).toBe(true);
    expect(state.refreshGroups).toHaveBeenCalledWith(true, false);
    expect(state.refreshRoomOccupancies).not.toHaveBeenCalled();
    leaving.resolve();
    await settle();
    expect(state.roomSummaryRefreshVersion.value).toBe(1);
    expect(state.refreshRoomOccupancies).toHaveBeenCalledOnce();
  } finally { stop(); }
});

it('自己是最后一人时旧服务器快照不能保留语音徽标，不修改服务端快照', () => {
  const { state, app, rawSummary, stop } = setup();
  try {
    state.rtc.participants = [{ identity: 'user-self' }];
    rawSummary.value = { participantCount: 1, participants: [{ participantIdentity: 'user-self', displayName: '自己' }] };
    app.leaveVoice();
    expect(app.roomSummary.value?.participantCount).toBe(0);
    expect(app.groupHasVoiceActivity('group')).toBe(false);
    expect(rawSummary.value.participantCount).toBe(1);
  } finally { stop(); }
});

it('离房失败保留明确提示，销毁后迟到成功不再查询', async () => {
  const first = setup();
  try {
    first.app.leaveVoice();
    first.leaving.reject(new Error('disconnect failed'));
    await settle();
    expect(first.state.viewerNotice.value).toContain('退出语音时发生问题');
  } finally { first.stop(); }
  const second = setup();
  second.app.leaveVoice();
  second.stop();
  second.leaving.resolve();
  await settle();
  expect(second.state.refreshRoomOccupancies).not.toHaveBeenCalled();
});

it.each([false, true])('新入房操作开始后旧离房结果不改提示或发起刷新（失败：%s）', async (failed) => {
  const { state, app, leaving, stop } = setup();
  try {
    app.leaveVoice();
    state.joinAttempt++;
    state.joiningGroupId.value = 'new-group';
    state.viewerNotice.value = '新房间提示';
    if (failed) leaving.reject(new Error('old disconnect failed'));
    else leaving.resolve();
    await settle();
    expect(state.viewerNotice.value).toBe('新房间提示');
    expect(state.roomSummaryRefreshVersion.value).toBe(0);
    expect(state.refreshRoomOccupancies).not.toHaveBeenCalled();
  } finally { stop(); }
});

it('离房修正只针对原群和本人，服务端确认无人后恢复正常摘要', async () => {
  const { state, app, rawSummary, stop } = setup();
  try {
    app.leaveVoice();
    state.selectedGroupId.value = 'other-group';
    expect(app.roomSummary.value?.participantCount).toBe(2);
    state.selectedGroupId.value = 'group';
    rawSummary.value = { participantCount: 0, participants: [] };
    await settle();
    expect(state.locallyLeftVoiceGroupId.value).toBeNull();
    expect(app.roomSummary.value?.participantCount).toBe(0);
  } finally { stop(); }
});

it.each(['visible', 'hidden'])('启动 %s 时由心跳负责首次闲置查询，只有可见窗口刷新群组', visibility => {
  const { state, stop } = setup();
  try {
    const mount = sourceFile.statements.find(statement => ts.isExpressionStatement(statement)
      && statement.getText(sourceFile).startsWith('onMounted(') && statement.getText(sourceFile).includes('startPresenceHeartbeat()'))!;
    runInNewContext(compiled + '\n' + ts.transpile(mount.getText(sourceFile)), {
      ...state, onMounted: (start: () => void) => start(), desktop: undefined, window: { addEventListener: vi.fn() },
      document: { visibilityState: visibility, addEventListener: vi.fn() }, setInterval: vi.fn(),
      GROUP_LIST_REFRESH_INTERVAL_MS: 1, ROOM_OCCUPANCY_REFRESH_INTERVAL_MS: 1,
      handleVisibilityChange: vi.fn(), handlePresenceNetworkLost: vi.fn(),
      startPresenceHeartbeat() { void state.updateOwnPresenceStatus(); void state.sendHeartbeat(); },
    });
    expect(state.updateOwnPresenceStatus).toHaveBeenCalledOnce();
    expect(state.sendHeartbeat).toHaveBeenCalledOnce();
    expect(state.refreshGroups).toHaveBeenCalledTimes(visibility === 'visible' ? 1 : 0);
  } finally { stop(); }
});

it('联网后聚焦不打断刚发出的成员查询，反过来联网仍须替换断网前的请求', () => {
  const { state, app, stop } = setup();
  try {
    let request: AbortController | undefined;
    state.refreshGroupPresence.mockImplementation(() => {
      request?.abort();
      request = new AbortController();
      state.presenceSnapshotLoading.value = true;
    });
    app.handlePresenceNetworkRestored();
    const restored = request!;
    app.refreshOnActivation();
    expect(state.refreshGroupPresence).toHaveBeenCalledOnce();
    expect(restored.signal.aborted).toBe(false);
    expect(state.refreshGroups).toHaveBeenCalledOnce();
    app.handlePresenceNetworkRestored();
    expect(restored.signal.aborted).toBe(true);
    expect(state.refreshGroupPresence).toHaveBeenCalledTimes(2);
  } finally { stop(); }
});

it('网络或窗口恢复立即上报心跳、复核闲置及刷新成员，不等待周期', async () => {
  const { state, app, stop } = setup();
  try {
    app.handlePresenceNetworkRestored();
    await settle();
    expect(state.sendHeartbeat).toHaveBeenCalledOnce();
    expect(state.updateOwnPresenceStatus).toHaveBeenCalledOnce();
    expect(state.refreshGroupPresence).toHaveBeenCalledOnce();
    expect(state.refreshRoomOccupancies).toHaveBeenCalledOnce();
    expect(state.roomSummaryRefreshVersion.value).toBe(1);
    app.refreshOnActivation();
    expect(state.refreshGroups).toHaveBeenCalledOnce();
    expect(state.updateOwnPresenceStatus).toHaveBeenCalledTimes(2);
    expect(state.roomSummaryRefreshVersion.value).toBe(2);
    await settle();
  } finally { stop(); }
});

it('本人和群成员的音乐/游戏展示一致，离线和关闭动态均不占用第二行', () => {
  const names = ['memberActivity', 'memberOnlineStatus', 'personalActivityStatus'];
  const statements = sourceFile.statements.filter((statement) => ts.isVariableStatement(statement)
    && statement.declarationList.declarations.some((declaration) => names.includes(declaration.name.getText(sourceFile))));
  const state = { props: { user: { id: 'self' } }, publicPresenceStatus: ref('ONLINE'),
    sharedActivity: ref<DetectedActivity | null>({ type: 'MUSIC', name: '歌曲', startedAt: '2026-10-15T00:00:00Z' }),
    groupPresences: ref({ friend: { status: 'ONLINE', activityType: 'MUSIC', activityName: '歌曲', activityStartedAt: '2026-10-15T00:00:00Z' } }),
    computed };
  const body = statements.map((statement) => statement.getText(sourceFile)).join('\n');
  const result = runInNewContext(`${ts.transpile(body)}\n({ memberActivity, personalActivityStatus })`, state) as {
    memberActivity: (member: { userId: string }) => { type: string; text: string; startedAt?: string } | null;
    personalActivityStatus: { value: { type: string; text: string } | null };
  };
  const display = result.memberActivity;
  expect(result.personalActivityStatus.value?.text).toBe('正在听 歌曲');
  expect(display({ userId: 'self' })?.text).toBe('正在听 歌曲');
  expect(display({ userId: 'friend' })?.text).toBe('正在听 歌曲');
  state.groupPresences.value.friend.status = 'OFFLINE';
  expect(display({ userId: 'friend' })).toBeNull();
  state.sharedActivity.value = null;
  expect(display({ userId: 'self' })).toBeNull();
  expect(result.personalActivityStatus.value).toBeNull();
  state.sharedActivity.value = { type: 'GAME', name: '游戏', startedAt: '2026-10-15T00:00:00Z' };
  expect(display({ userId: 'self' })?.text).toBe('正在玩 游戏');
  expect(display({ userId: 'self' })?.startedAt).toBe('2026-10-15T00:00:00Z');
  state.groupPresences.value.friend = { status: 'ONLINE', activityType: 'GAME', activityName: '游戏', activityStartedAt: '2026-10-15T00:00:00Z' };
  expect(display({ userId: 'friend' })?.text).toBe('正在玩 游戏');
  expect(display({ userId: 'friend' })?.startedAt).toBe('2026-10-15T00:00:00Z');
});

function setupOccupancies() {
  const callbacks = sourceFile.statements.filter(statement => (ts.isFunctionDeclaration(statement)
    && ['refreshRoomOccupancies', 'roomOccupancyCount', 'groupRailDetail'].includes(statement.name?.text ?? ''))
    || (ts.isVariableStatement(statement) && statement.declarationList.declarations[0].name.getText(sourceFile) === 'groupHasVoiceActivity'));
  const body = ts.transpile(callbacks.map(statement => statement.getText(sourceFile)).join('\n'), { target: ts.ScriptTarget.ES2022 });
  const pending: Array<{ resolve: (rooms: Array<{ groupId: string; participantCount: number }>) => void;
    reject: (error: Error) => void; signal: AbortSignal }> = [];
  const state = { androidChat: false, roomOccupancyRequest: null as AbortController | null,
    roomOccupancies: ref<Record<string, { participantCount: number; observedAt: number }>>({}),
    groups: ref([{ id: 'group' }]), joinedGroupId: ref(null), selectedGroupId: ref(null), roomSummary: ref(null),
    groupUnreadLabel: () => '',
    AbortController, Date, ROOM_OCCUPANCY_MAX_AGE_MS: 30_000,
    requestRoomOccupancies: vi.fn((signal: AbortSignal) => new Promise((resolve, reject) => {
      pending.push({ resolve, reject, signal });
    })) };
  const methods = runInNewContext(`${body}\n({ refreshRoomOccupancies, groupRailDetail })`, state) as {
    refreshRoomOccupancies: (force?: boolean) => Promise<void>; groupRailDetail: (groupId: string) => string | undefined;
  };
  return { state, pending, refresh: methods.refreshRoomOccupancies, railDetail: methods.groupRailDetail };
}

it('慢速占用请求不被周期刷新反复取消，完成后可以继续查询', async () => {
  const { state, pending, refresh } = setupOccupancies();
  const first = refresh();
  await refresh();
  expect(state.requestRoomOccupancies).toHaveBeenCalledOnce();
  expect(pending[0].signal.aborted).toBe(false);
  pending[0].resolve([{ groupId: 'group', participantCount: 1 }]);
  await first;
  expect(state.roomOccupancyRequest).toBeNull();
  const second = refresh();
  pending[1].resolve([{ groupId: 'group', participantCount: 2 }]);
  await second;
  expect(state.roomOccupancies.value.group.participantCount).toBe(2);
});

it('批量人数超过 30 秒后过期，已挂起的查询不会延长旧快照', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { state, pending, refresh, railDetail } = setupOccupancies();
  try {
    const initial = refresh();
    pending[0].resolve([{ groupId: 'group', participantCount: 2 }]);
    await initial;
    vi.setSystemTime(Date.now() + 29_999);
    const slow = refresh();
    expect(state.roomOccupancies.value).toHaveProperty('group');
    expect(railDetail('group')).toBe('双击加入语音');
    vi.setSystemTime(Date.now() + 1);
    await refresh();
    expect(state.roomOccupancies.value).toEqual({});
    expect(railDetail('group')).toBe('语音人数暂不可用');
    expect(pending[1].signal.aborted).toBe(false);
    pending[1].resolve([{ groupId: 'group', participantCount: 0 }]);
    await slow;
    expect(state.roomOccupancies.value).toHaveProperty('group');
    expect(railDetail('group')).toBeUndefined();
  } finally { vi.useRealTimers(); }
});

it('离房完成后的强制刷新取消旧快照，旧结果不覆盖新人数', async () => {
  const { state, pending, refresh } = setupOccupancies();
  const old = refresh();
  const current = refresh(true);
  expect(pending[0].signal.aborted).toBe(true);
  pending[1].resolve([{ groupId: 'group', participantCount: 0 }]);
  await current;
  pending[0].resolve([{ groupId: 'group', participantCount: 1 }]);
  await old;
  expect(state.roomOccupancies.value.group.participantCount).toBe(0);
  expect(state.roomOccupancyRequest).toBeNull();
});

it('旧的批量人数返回时只保留仍有群权限的结果', async () => {
  const { state, pending, refresh } = setupOccupancies();
  state.groups.value.push({ id: 'revoked' });
  const old = refresh();
  state.groups.value = [{ id: 'group' }];
  pending[0].resolve([{ groupId: 'revoked', participantCount: 3 }, { groupId: 'group', participantCount: 1 }]);
  await old;
  expect(state.roomOccupancies.value).toEqual({ group: expect.objectContaining({ participantCount: 1 }) });
});

it('占用查询失败保留最后人数并结束等待，下一轮能够重试', async () => {
  const { state, pending, refresh } = setupOccupancies();
  state.roomOccupancies.value = { group: { participantCount: 1, observedAt: Date.now() } };
  const failed = refresh();
  pending[0].reject(new Error('network unavailable'));
  await failed;
  expect(state.roomOccupancies.value.group.participantCount).toBe(1);
  expect(state.roomOccupancyRequest).toBeNull();
  const retrying = refresh();
  pending[1].resolve([{ groupId: 'group', participantCount: 0 }]);
  await retrying;
  expect(state.roomOccupancies.value.group.participantCount).toBe(0);
});
