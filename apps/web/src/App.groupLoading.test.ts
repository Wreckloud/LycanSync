import { readWithRetry } from './auth/readWithRetry';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { effectScope, nextTick, ref, watch } from 'vue';
import { expect, it, vi } from 'vitest';
import { ApiRequestError } from './auth/authApi';
import type { GroupDetail } from './group/groupApi';
import { useInitialLoading } from './profile/useInitialLoading';

const script = parse(readFileSync(new URL('./App.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const sourceFile = ts.createSourceFile('App.ts', script, ts.ScriptTarget.Latest, true);
const loadGroup = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement)
  && statement.name?.text === 'loadGroup')!.getText(sourceFile);
const previewGroup = sourceFile.statements.find((statement) => ts.isFunctionDeclaration(statement)
  && statement.name?.text === 'previewGroup')!.getText(sourceFile);
const helpers = sourceFile.statements.filter(statement => ts.isFunctionDeclaration(statement)
  && ['rememberGroupDetail', 'revokeGroupCache', 'rejectGroupAccess', 'matchesGroupSummary'].includes(statement.name?.text ?? '')).map(statement => statement.getText(sourceFile));
const compiled = ts.transpile([...helpers, loadGroup, previewGroup].join('\n'), { target: ts.ScriptTarget.ES2022 });
const initialLoad = sourceFile.statements.filter(statement => (ts.isVariableStatement(statement)
  && statement.declarationList.declarations.some(item => ['initialLoading', 'initialGroupsLoaded', 'initialChatGroupId'].includes(item.name.getText(sourceFile))))
  || statement.getText(sourceFile).startsWith('watch(() => [initialGroupsLoaded.value'))
  .map(statement => statement.getText(sourceFile)).join('\n');

function setupInitialLoad(groupId: string | null) {
  const scope = effectScope();
  const groupLoading = ref(false);
  const selectedGroupId = ref(groupId);
  const state = scope.run(() => runInNewContext(`${ts.transpile(initialLoad, { target: ts.ScriptTarget.ES2022 })}\n({ initialLoading, initialGroupsLoaded, initialChatGroupId })`,
    { ref, watch, groupLoading, selectedGroupId, useInitialLoading, desktop: undefined })) as {
      initialLoading: { value: boolean }; initialGroupsLoaded: { value: boolean }; initialChatGroupId: { value: string | null };
    };
  return { ...state, groupLoading, selectedGroupId, scope };
}

it('首次展示等待群组、成员和对应群首批消息；完成后后台刷新不再次遮盖', async () => {
  vi.useFakeTimers();
  const state = setupInitialLoad('one');
  try {
    state.groupLoading.value = true;
    state.initialGroupsLoaded.value = true;
    await nextTick();
    expect(state.initialLoading.value).toBe(true);
    state.initialChatGroupId.value = 'old';
    state.groupLoading.value = false;
    await nextTick();
    expect(state.initialLoading.value).toBe(true);
    state.initialChatGroupId.value = 'one';
    await nextTick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.initialLoading.value).toBe(false);
    state.selectedGroupId.value = 'two';
    state.groupLoading.value = true;
    await nextTick();
    expect(state.initialLoading.value).toBe(false);
  } finally { state.scope.stop(); vi.useRealTimers(); }
});

it('没有群组或列表请求失败后无需等待不存在的消息，初始等待正常结束', async () => {
  vi.useFakeTimers();
  const state = setupInitialLoad(null);
  try {
    expect(state.initialLoading.value).toBe(true);
    state.initialGroupsLoaded.value = true;
    await nextTick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.initialLoading.value).toBe(false);
  } finally { state.scope.stop(); vi.useRealTimers(); }
});

function detail(id: string): GroupDetail {
  return { id, name: id, avatar: '', description: '', role: 'MEMBER', memberCount: 1, members: [],
    createdAt: '2026-10-15T00:00:00Z', updatedAt: '2026-10-15T00:00:00Z' };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}

function setup(withDetails = true) {
  const request = deferred<GroupDetail>();
  const state = { recentGroupDetails: new Map(), RECENT_GROUP_DETAILS: 2, forgetGroupPresence: vi.fn(),
    transfers: { revokeGroup: vi.fn() }, forgetChatActivity: vi.fn(), roomOccupancies: ref({}), groups: ref([detail('one'), detail('two')]),
    selectedGroupId: ref<string | null>('one'), selectedGroupDetail: ref<GroupDetail | null>(withDetails ? detail('one') : null),
    selectedGroup: ref<GroupDetail | null>(detail('one')),
    accountCache: { revision: 0, read: vi.fn(async (): Promise<GroupDetail | null> => null), write: vi.fn(), revokeGroup: vi.fn() },
    nativeCall: ref(null), voicePreview: { forget: vi.fn() }, editingGroup: ref<GroupDetail | null>(null), closeGroupEditor: vi.fn(),
    joinedGroupId: ref<string | null>('one'), joiningGroupId: ref<string | null>(null),
    joinedGroupDetail: ref<GroupDetail | null>(withDetails ? detail('one') : null), management: ref<{ group: GroupDetail } | null>(null),
    groupDetailFailure: ref<{ groupId: string; message: string } | null>(null),
    groupDetailError: ref(''), groupLoading: ref(false), detailRequests: new Map<string, AbortController>(),
    pendingSwitchGroupId: ref<string | null>(null), viewerNotice: ref(''), drawer: ref<string>('groups'),
    findGroup: vi.fn((_id: string, _signal: AbortSignal) => request.promise),
    leaveVoice: vi.fn(), refreshGroups: vi.fn(async () => {}), refreshRoomOccupancies: vi.fn(async () => {}),
  };
  // 只控制 HTTP 返回顺序，执行正式群资料查询及其失败清理。
  const methods = runInNewContext(`${compiled}\n({ load: loadGroup, preview: previewGroup })`, {
    ...state, railGroups: state.groups, AbortController, Error, readWithRetry, ApiRequestError,
  }) as {
    load(groupId: string): Promise<void>; preview(groupId: string): void;
  };
  return { state, ...methods, request };
}

it('切群直接读取目标资料，重复点击当前群时保留成员，不等待群列表网络往返', async () => {
  const f = setup();
  f.preview('one');
  expect(f.state.drawer.value).toBeUndefined();
  expect(f.state.selectedGroupDetail.value?.id).toBe('one');
  expect(f.state.groupLoading.value).toBe(false);
  expect(f.state.refreshRoomOccupancies).not.toHaveBeenCalled();
  f.preview('two');
  expect(f.state.selectedGroupId.value).toBe('two');
  expect(f.state.selectedGroupDetail.value).toBeNull();
  expect(f.state.findGroup).toHaveBeenLastCalledWith('two', expect.any(AbortSignal));
  expect(f.state.refreshGroups).not.toHaveBeenCalled();
  expect(f.state.refreshRoomOccupancies).not.toHaveBeenCalled();
  f.request.resolve(detail('two'));
  await Promise.resolve();
});

it('成员缓存先显示，联网结果覆盖；迟到的磁盘结果不能覆盖新资料', async () => {
  const first = setup(false);
  first.state.accountCache.read.mockResolvedValueOnce({ ...detail('one'), members: [
    { userId: 'cached-member', nickname: '缓存成员', avatar: '', role: 'MEMBER', joinedAt: '2026-11-03T00:00:00Z' },
  ] });
  const reading = first.load('one');
  await Promise.resolve();
  expect(first.state.selectedGroupDetail.value?.id).toBe('one');
  expect(first.state.selectedGroupDetail.value?.members[0]?.nickname).toBe('缓存成员');
  expect(first.state.groupLoading.value).toBe(true);
  first.request.resolve({ ...detail('one'), name: '新资料' });
  await reading;
  expect(first.state.selectedGroupDetail.value?.name).toBe('新资料');

  const second = setup(false);
  const cached = deferred<GroupDetail>();
  second.state.accountCache.read.mockReturnValueOnce(cached.promise);
  const fresh = second.load('one');
  second.request.resolve({ ...detail('one'), name: '已联网' });
  await fresh;
  cached.resolve({ ...detail('one'), name: '迟到缓存' });
  await Promise.resolve();
  expect(second.state.selectedGroupDetail.value?.name).toBe('已联网');
});

it('旧群失败不覆盖新预览的提示或加载状态', async () => {
  const { state, load, request } = setup();
  const reading = load('one');
  state.selectedGroupId.value = 'two';
  state.selectedGroupDetail.value = detail('two');
  state.groupDetailFailure.value = { groupId: 'two', message: '新群提示' };
  state.groupLoading.value = true;
  request.reject(new Error('旧群读取失败'));
  await reading;
  expect(state.groupDetailFailure.value?.message).toBe('新群提示');
  expect(state.groupLoading.value).toBe(true);
  expect(state.selectedGroupDetail.value?.id).toBe('two');
});

it('旧预览群失去成员资格时仍退出该群通话，但保留新预览', async () => {
  const { state, load, request } = setup();
  const reading = load('one');
  state.selectedGroupId.value = 'two';
  state.selectedGroupDetail.value = detail('two');
  state.groupDetailFailure.value = { groupId: 'two', message: '新群提示' };
  request.reject(new ApiRequestError(404, 'GROUP_NOT_FOUND', '不再属于旧群'));
  await reading;
  expect(state.leaveVoice).toHaveBeenCalledOnce();
  expect(state.accountCache.revokeGroup).toHaveBeenCalledWith('one');
  expect(state.selectedGroupDetail.value?.id).toBe('two');
  expect(state.groupDetailFailure.value?.message).toBe('新群提示');
});

it('当前群详情确认群已不存在后退出语音，立即切到其他群并关闭对应管理窗口', async () => {
  const { state, load, request } = setup();
  state.recentGroupDetails.set('two', { detail: detail('two'), revision: 0, needsRefresh: false });
  state.selectedGroup.value = detail('two');
  state.management.value = { group: detail('one') };
  state.editingGroup.value = detail('one');
  const reading = load('one');
  request.reject(new ApiRequestError(404, 'GROUP_NOT_FOUND', '该群已不存在'));
  await reading;
  expect(state.groupDetailFailure.value).toEqual({ groupId: 'one', message: '该群已不存在' });
  expect(state.groups.value.map(group => group.id)).toEqual(['two']);
  expect(state.selectedGroupId.value).toBe('two');
  expect(state.selectedGroupDetail.value?.id).toBe('two');
  expect(state.management.value).toBeNull();
  expect(state.closeGroupEditor).toHaveBeenCalledOnce();
  expect(state.groupLoading.value).toBe(false);
  expect(state.leaveVoice).toHaveBeenCalledOnce();
});

it('新资料请求取消旧请求，旧结果不清除新请求的加载状态', async () => {
  const { state, load, request } = setup();
  state.joinedGroupId.value = null;
  const old = load('one');
  const signal = state.findGroup.mock.calls[0][1];
  const current = deferred<GroupDetail>();
  state.findGroup.mockReturnValueOnce(current.promise);
  state.selectedGroupId.value = 'two';
  const reading = load('two');
  expect(signal.aborted).toBe(true);
  request.resolve(detail('one'));
  await old;
  expect(state.groupLoading.value).toBe(true);
  expect(state.selectedGroupDetail.value).toBeNull();
  current.resolve(detail('two'));
  await reading;
  expect(state.selectedGroupDetail.value?.id).toBe('two');
  expect(state.groupLoading.value).toBe(false);
});

it('当前群正常刷新同步预览、通话资料与同群管理窗口', async () => {
  const { state, load, request } = setup();
  state.management.value = { group: detail('one') };
  const reading = load('one');
  request.resolve({ ...detail('one'), name: '新群名' });
  await reading;
  expect(state.selectedGroupDetail.value?.name).toBe('新群名');
  expect(state.joinedGroupDetail.value?.name).toBe('新群名');
  expect(state.management.value?.group.name).toBe('新群名');
  expect(state.groupDetailFailure.value).toBeNull();
});

it('正在语音的群被停用时退出通话，保留聊天预览并更新群状态', async () => {
  const { state, load, request } = setup();
  state.selectedGroupId.value = 'two';
  state.selectedGroupDetail.value = detail('two');
  const reading = load('one');
  const suspendedAt = '2026-12-06T00:00:00Z';
  request.resolve({ ...detail('one'), suspendedAt, suspensionReason: 'MODERATION' });
  await reading;
  expect(state.leaveVoice).toHaveBeenCalledOnce();
  expect(state.groups.value[0]).toMatchObject({ suspendedAt, suspensionReason: 'MODERATION' });
  expect(state.selectedGroupDetail.value?.id).toBe('two');
});
