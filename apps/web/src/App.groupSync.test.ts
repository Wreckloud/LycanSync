import { readWithRetry } from './auth/readWithRetry';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { computed, ref, toRaw } from 'vue';
import { expect, it, vi } from 'vitest';
import { ApiRequestError } from './auth/authApi';
import type { GroupDetail, GroupSummary } from './group/groupApi';

const script = parse(readFileSync(new URL('./App.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const source = ts.createSourceFile('App.ts', script, ts.ScriptTarget.Latest, true);
const operations = ['loadGroup', 'refreshGroups', 'retryGroupSync', 'retryGroupDetail',
  'rememberGroupDetail', 'revokeGroupCache', 'rejectGroupAccess', 'matchesGroupSummary'];
const declarations = ['groupError', 'groupListError', 'groupDetailError', 'groupDetailFailure'];
const compiled = ts.transpile(source.statements.filter(statement => {
  if (ts.isFunctionDeclaration(statement)) return operations.includes(statement.name?.text ?? '');
  return ts.isVariableStatement(statement)
    && statement.declarationList.declarations.some(declaration => declarations.includes(declaration.name.getText(source)));
}).map(statement => statement.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });

const detail: GroupDetail = { id: 'one', name: '现有群', role: 'MEMBER', description: '', avatar: '', members: [], memberCount: 1,
  createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z' };

function setup(selected = true) {
  const state = {
    recentGroupDetails: new Map(), RECENT_GROUP_DETAILS: 2, forgetGroupPresence: vi.fn(),
    transfers: { revokeGroup: vi.fn() }, forgetChatActivity: vi.fn(),
    selectedGroupId: ref<string | null>(selected ? detail.id : null),
    groups: ref<GroupSummary[]>(selected ? [{ ...detail }] : []),
    selectedGroupDetail: ref<GroupDetail | null>(selected ? { ...detail } : null),
    groupLoading: ref(false), initialGroupsLoaded: ref(true), roomOccupancies: ref({}),
    joinedGroupId: ref(null), joinedGroupDetail: ref(null), joiningGroupId: ref(null), management: ref(null), editingGroup: ref(null),
    presenceConnectionLost: ref(false), presenceSnapshotLoading: ref(false), refreshGroupPresence: vi.fn(), detailRequests: new Map(),
    accountCache: { revision: 0, allowGroups: vi.fn(), read: vi.fn(async () => null), write: vi.fn(), revokeGroup: vi.fn() },
    nativeCall: ref<{ groupId: string } | null>(null), androidVoice: { leave: vi.fn() },
    voicePreview: { forget: vi.fn() },
    findGroup: vi.fn(async (): Promise<GroupDetail> => ({ ...detail })),
    findGroups: vi.fn(async (): Promise<GroupSummary[]> => [{ ...detail }]),
    refreshRoomOccupancies: vi.fn(), roomOccupancyRequest: null,
  };
  const app = runInNewContext(`const listRequest = ref(null);\n${compiled}\n({ loadGroup, refreshGroups, retryGroupSync, retryGroupDetail, rejectGroupAccess, groupError })`,
    { ...state, railGroups: state.groups, selectedGroup: computed(() => state.groups.value.find(group => group.id === state.selectedGroupId.value)),
      AbortController, Error, readWithRetry, ApiRequestError, computed, ref, toRaw }) as {
      loadGroup(groupId: string): Promise<void>;
      refreshGroups(refreshDetail?: boolean, refreshOccupancy?: boolean): Promise<void>;
      retryGroupSync(): void;
      retryGroupDetail(): void;
      rejectGroupAccess(groupId: string): void;
      groupError: { readonly value: string };
    };
  return { ...state, ...app };
}

it('详情一致时复用群列表，停用状态变化后不能再用原列表的校验值', async () => {
  const f = setup();
  const original = toRaw(f.groups.value);
  await f.loadGroup(detail.id);
  expect(toRaw(f.groups.value)).toBe(original);
  const suspendedAt = '2026-12-12T05:00:00Z';
  f.findGroup.mockResolvedValueOnce({ ...detail, suspendedAt, suspensionReason: 'MODERATION' });
  await f.loadGroup(detail.id);
  expect(f.groups.value[0].suspendedAt).toBe(suspendedAt);
  expect(toRaw(f.groups.value)).not.toBe(original);
  expect(original[0].suspendedAt).toBeUndefined();
});

it('群资料保存后不回填迟到的旧列表，重新核对新列表', async () => {
  const f = setup();
  const original = toRaw(f.groups.value);
  const edited = [{ ...detail, name: '新群名' }];
  let finish!: (groups: GroupSummary[]) => void;
  f.findGroups.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(edited);
  const refresh = f.refreshGroups(false, false);
  f.groups.value = edited;
  finish(original);
  await refresh;
  expect(f.findGroups).toHaveBeenCalledTimes(2);
  expect(f.findGroups).toHaveBeenLastCalledWith(expect.any(AbortSignal), edited);
  expect(f.groups.value[0].name).toBe('新群名');
});

it('仅当原生通话所在群失去访问权时才退出该通话', async () => {
  const f = setup();
  f.nativeCall.value = { groupId: detail.id };
  await f.refreshGroups(false, false);
  expect(f.androidVoice.leave).not.toHaveBeenCalled();
  f.findGroups.mockResolvedValueOnce([]);
  await f.refreshGroups(false, false);
  expect(f.androidVoice.leave).toHaveBeenCalledOnce();
});

it('群权限失效会取消旧群列表，迟到的旧列表不会恢复群权限', async () => {
  const f = setup();
  let finish!: (groups: GroupSummary[]) => void;
  f.findGroups.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce([]);
  const oldList = f.refreshGroups();
  f.rejectGroupAccess(detail.id);
  expect(f.groups.value).toEqual([]);
  expect(f.accountCache.revokeGroup).toHaveBeenCalledExactlyOnceWith(detail.id);
  expect(f.transfers.revokeGroup).toHaveBeenCalledExactlyOnceWith(detail.id);
  expect(f.forgetChatActivity).toHaveBeenCalledExactlyOnceWith(detail.id);
  expect(f.forgetGroupPresence).toHaveBeenCalledExactlyOnceWith(detail.id);
  expect(f.voicePreview.forget).toHaveBeenCalledExactlyOnceWith(detail.id);
  finish([detail]);
  await oldList;
  expect(f.groups.value).toEqual([]);
  expect(f.accountCache.allowGroups).toHaveBeenCalledExactlyOnceWith([]);
});

it('后台群列表读取成功后仍保留详情失败，只在详情恢复后消除提示', async () => {
  const f = setup();
  f.findGroup.mockRejectedValueOnce(new Error('群详情暂时不可用'));
  await f.loadGroup(detail.id);
  await f.refreshGroups(false, false);
  expect(f.findGroup).toHaveBeenCalledOnce();
  expect(f.groupError.value).toBe('群详情暂时不可用');
  f.retryGroupSync();
  await vi.waitFor(() => expect(f.groupError.value).toBe(''));
  expect(f.findGroup).toHaveBeenCalledTimes(2);
  expect(f.findGroups).toHaveBeenCalledOnce();
});

it.each([true, false])('群列表失败时重试群列表（已有选中群=%s）', async selected => {
  const f = setup(selected);
  f.findGroups.mockRejectedValueOnce(new Error('群列表暂时不可用'));
  await f.refreshGroups(false, false);
  expect(f.groupError.value).toBe('群列表暂时不可用');
  f.retryGroupSync();
  await vi.waitFor(() => expect(f.findGroups).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(f.groupError.value).toBe(''));
  expect(f.findGroup).toHaveBeenCalledTimes(selected ? 0 : 1);
});

it('断网时群列表和详情均给出中文重试提示', async () => {
  const f = setup();
  f.findGroup.mockRejectedValue(new TypeError('Failed to fetch'));
  f.findGroups.mockRejectedValue(new TypeError('Failed to fetch'));
  await Promise.all([f.loadGroup(detail.id), f.refreshGroups(false, false)]);
  expect(f.groupError.value).toBe('无法读取群组资料');
  f.findGroup.mockResolvedValue(detail);
  await f.loadGroup(detail.id);
  expect(f.groupError.value).toBe('无法读取群组列表');
});

it('列表和详情同时失败时独立恢复，列表恢复不会重复发出在途详情重试', async () => {
  const f = setup();
  f.findGroup.mockRejectedValueOnce(new Error('群详情暂时不可用'));
  f.findGroups.mockRejectedValueOnce(new Error('群列表暂时不可用'));
  await f.loadGroup(detail.id);
  await f.refreshGroups(false, false);
  expect(f.groupError.value).toBe('群详情暂时不可用');
  let finish!: (result: GroupDetail) => void;
  f.findGroup.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  f.findGroups.mockResolvedValueOnce([{ ...detail, memberCount: 2 }]);
  f.retryGroupSync();
  f.retryGroupSync();
  await vi.waitFor(() => expect(f.groups.value[0].memberCount).toBe(2));
  expect(f.findGroup).toHaveBeenCalledTimes(2);
  expect(f.findGroups).toHaveBeenCalledTimes(2);
  expect(f.groupError.value).toBe('群详情暂时不可用');
  finish({ ...detail, memberCount: 2 });
  await vi.waitFor(() => expect(f.groupError.value).toBe(''));
});

it('列表已收回编辑权时丢弃迟到的授权详情，补读最新成员资料', async () => {
  const f = setup();
  let finish!: (result: GroupDetail) => void;
  const revoked = { ...detail, membersCanEditProfile: false, updatedAt: '2026-12-08T00:00:01Z' };
  f.findGroup.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(revoked);
  f.findGroups.mockResolvedValueOnce([revoked]);
  const reading = f.loadGroup(detail.id);
  await f.refreshGroups(false, false);
  finish({ ...detail, membersCanEditProfile: true });
  await reading;
  expect(f.groups.value[0].membersCanEditProfile).toBe(false);
  expect(f.selectedGroupDetail.value?.membersCanEditProfile).toBe(false);
  expect(f.findGroup).toHaveBeenCalledTimes(2);
  expect(f.accountCache.write).toHaveBeenCalledOnce();
});

it('成员弹窗只重试群详情，群列表错误继续保留', async () => {
  const f = setup();
  f.findGroup.mockRejectedValueOnce(new Error('群详情暂时不可用'));
  f.findGroups.mockRejectedValueOnce(new Error('群列表暂时不可用'));
  await f.loadGroup(detail.id);
  await f.refreshGroups(false, false);
  f.retryGroupDetail();
  await vi.waitFor(() => expect(f.groupError.value).toBe('群列表暂时不可用'));
  expect(f.findGroup).toHaveBeenCalledTimes(2);
  expect(f.findGroups).toHaveBeenCalledOnce();
});
