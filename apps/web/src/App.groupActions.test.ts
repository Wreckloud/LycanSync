import { readWithRetry } from './auth/readWithRetry';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { computed, effectScope, nextTick, onScopeDispose, reactive, ref, watch } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { groupCodeFromInput } from './group/groupInvitation';
import { ApiRequestError } from './auth/authApi';
import type { GroupDetail } from './group/groupApi';

const script = parse(readFileSync(new URL('./App.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const sourceFile = ts.createSourceFile('App.ts', script, ts.ScriptTarget.Latest, true);
const functionNames = ['openEditor', 'closeGroupEditor', 'createGroupFromDialog', 'applyGroupDetail', 'joinedFromCode', 'openGroupAction', 'loadGroup',
  'rememberGroupDetail', 'revokeGroupCache', 'rejectGroupAccess', 'matchesGroupSummary'];
const declarations = ['groupEditorGeneration', 'groupListError', 'groupDetailFailure', 'groupDetailError', 'groupError', 'chatNoticeTarget', 'groupOffset'];
const callbacks = sourceFile.statements.filter((statement) => {
  if (ts.isFunctionDeclaration(statement)) return Boolean(statement.name && functionNames.includes(statement.name.text));
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations
    .some((declaration) => declarations.includes(declaration.name.getText(sourceFile)));
  const text = statement.getText(sourceFile);
  return text.startsWith('watch(selectedGroupId,') || text.startsWith('watch(() => [props.groupInvitation,')
    || (text.startsWith('onScopeDispose(') && text.includes('joinAttempt++'));
}).map((statement) => statement.getText(sourceFile)).join('\n');
const compiled = ts.transpile(callbacks, { target: ts.ScriptTarget.ES2022 });
const scopes: ReturnType<typeof effectScope>[] = [];
afterEach(() => { scopes.splice(0).forEach((scope) => scope.stop()); });

function detail(id: string): GroupDetail {
  return { id, name: id, avatar: '', description: '', role: 'OWNER', memberCount: 1, members: [],
    createdAt: '2026-10-15T00:00:00Z', updatedAt: '2026-10-15T00:00:00Z' };
}

function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((complete, fail) => { resolve = complete; reject = fail; });
  return { promise, resolve, reject };
}

function setup() {
  const scope = effectScope();
  scopes.push(scope);
  const props = reactive({ groupInvitation: '', interactionBlocked: false, serverOrigin: 'https://friends.example' });
  const emit = vi.fn(() => { props.groupInvitation = ''; });
  const state = { invitationName: ref(''), initialGroupsLoaded: ref(true), groupCodeFromInput,
    authRequest: vi.fn(async () => ({ groupId: 'two', groupName: '朋友', status: 'PENDING' })), previewGroup: vi.fn(),
    recentGroupDetails: new Map(), RECENT_GROUP_DETAILS: 2, forgetGroupPresence: vi.fn(),
    transfers: { revokeGroup: vi.fn() }, forgetChatActivity: vi.fn(), roomOccupancies: ref({}), drawer: ref<string>(),
    selectedGroupId: ref<string | null>('one'), selectedGroupDetail: ref<GroupDetail | null>(detail('one')),
    joiningGroupId: ref<string | null>(null), joinedGroupId: ref<string | null>(null), joinedGroupDetail: ref<GroupDetail | null>(null), groups: ref([detail('one')]),
    editorOpen: ref(false), editingGroup: ref<GroupDetail | null>(null), groupEntryInvitation: ref(''),
    management: ref<{ group: GroupDetail; mode: string } | null>(null), groupLoading: ref(false),
    accountCache: { revision: 0, read: vi.fn(async (): Promise<GroupDetail | null> => null), write: vi.fn(),
      discard: vi.fn(), revokeGroup: vi.fn() }, readWithRetry, ApiRequestError,
    viewingWindows: { value: { closeAll: vi.fn() } },
    findGroup: vi.fn((_id: string, _signal: AbortSignal): Promise<GroupDetail> => Promise.resolve(detail('one'))),
    createGroup: vi.fn(async () => detail('created')), updateGroup: vi.fn(async () => detail('one')),
    refreshGroups: vi.fn(async () => {}), groupPresences: ref({}), presenceConnectionLost: ref(false),
    nativeCall: ref(null), leaveVoice: vi.fn(), voicePreview: { forget: vi.fn() },
    joinAttempt: 0, selectCaptureSource: vi.fn(), removeCloseListener: null,
    detailRequests: new Map<string, AbortController>(), listRequest: ref(null), rtc: { leave: vi.fn(async () => {}) },
  };
  // 执行 App 正式弹窗回调、切群监听及销毁清理；只替代 HTTP 和 RTC 边界。
  const app = scope.run(() => runInNewContext(`${compiled}\n({ ${functionNames.join(', ')}, groupError, groupDetailFailure })`, {
    ...state, railGroups: state.groups, props, emit, selectedGroup: { get value() { const group = state.groups.value.find(group => group.id === state.selectedGroupId.value);
      if (group) { const { members, ...summary } = group; return summary; } } }, AbortController, computed, onScopeDispose, ref, watch,
  })) as {
    loadGroup(id: string): Promise<void>; openEditor(): void; closeGroupEditor(): void; createGroupFromDialog(name: string, description: string, avatar: string): Promise<void>;
    openGroupAction(action: 'edit' | 'members' | 'invite'): Promise<void>; joinedFromCode(group: GroupDetail): void;
    groupError: { readonly value: string }; groupDetailFailure: { value: { groupId: string; message: string } | null };
  };
  return { state, app, scope, props, emit };
}

it('已在邀请群内只切换预览，未确认前不发入群请求', async () => {
  const { state, props } = setup();
  state.authRequest.mockResolvedValue({ groupId: 'one', groupName: '朋友', status: 'PENDING' });
  props.groupInvitation = 'https://friends.example/join#group=' + 'b'.repeat(43);
  await vi.waitFor(() => expect(state.previewGroup).toHaveBeenCalledWith('one'));
  expect(state.authRequest).toHaveBeenCalledTimes(1);
  expect(state.editorOpen.value).toBe(false);
});

it('启动邀请等待现有弹窗关闭，打开待确认的入群框且只领取一次', async () => {
  const { state, app, props, emit } = setup();
  app.openEditor();
  const invitation = 'https://friends.example/join#group=' + 'a'.repeat(43);
  props.groupInvitation = invitation;
  await nextTick();
  expect(state.groupEntryInvitation.value).toBe('');
  expect(emit).not.toHaveBeenCalled();
  app.closeGroupEditor();
  await vi.waitFor(() => expect(state.editorOpen.value).toBe(true));
  expect(state.groupEntryInvitation.value).toBe(invitation);
  expect(emit).toHaveBeenCalledExactlyOnceWith('groupInvitationOpened');
  app.closeGroupEditor();
  await nextTick();
  expect(state.editorOpen.value).toBe(false);
});

it('切群时取消旧管理请求，旧失败不覆盖新群错误', async () => {
  const { state, app } = setup();
  const pending = deferred<GroupDetail>();
  state.findGroup.mockReturnValue(pending.promise);
  state.selectedGroupDetail.value = null;
  const opening = app.openGroupAction('members');
  const signal = state.findGroup.mock.calls[0][1];
  state.selectedGroupId.value = 'two';
  state.findGroup.mockResolvedValueOnce(detail('two'));
  await app.loadGroup('two');
  app.groupDetailFailure.value = { groupId: 'two', message: '新群提示' };
  await nextTick();
  expect(signal.aborted).toBe(true);
  pending.reject(new Error('旧群失败'));
  await opening;
  expect(app.groupError.value).toBe('新群提示');
  expect(state.management.value).toBeNull();
});

it('离开再返回同群，旧请求也不能重新弹出管理窗口', async () => {
  const { state, app } = setup();
  const pending = deferred<GroupDetail>();
  state.findGroup.mockReturnValue(pending.promise);
  state.selectedGroupDetail.value = null;
  const opening = app.openGroupAction('members');
  state.selectedGroupId.value = 'two';
  await nextTick();
  state.selectedGroupId.value = 'one';
  await nextTick();
  pending.resolve(detail('one'));
  await opening;
  expect(state.management.value).toBeNull();
});

it('后一次菜单操作替代前一次，当前有效请求仍可打开编辑窗口', async () => {
  const { state, app } = setup();
  const old = deferred<GroupDetail>();
  state.findGroup.mockReturnValueOnce(old.promise);
  state.selectedGroupDetail.value = null;
  const opening = app.openGroupAction('members');
  await app.openGroupAction('edit');
  old.resolve(detail('one'));
  await opening;
  expect(state.editorOpen.value).toBe(true);
  expect(state.editingGroup.value?.id).toBe('one');
  expect(state.management.value).toBeNull();
});

it('打开创建窗口后，迟到的菜单结果不能打开第二个弹窗', async () => {
  const { state, app } = setup();
  const pending = deferred<GroupDetail>();
  state.findGroup.mockReturnValue(pending.promise);
  state.selectedGroupDetail.value = null;
  const opening = app.openGroupAction('members');
  app.openEditor();
  pending.resolve(detail('one'));
  await opening;
  expect(state.editorOpen.value).toBe(true);
  expect(state.editingGroup.value).toBeNull();
  expect(state.management.value).toBeNull();
});

it('管理成员失权时直接撤销访问，不补读旧名单', async () => {
  const { state, app } = setup();
  state.selectedGroupDetail.value = null;
  state.findGroup.mockRejectedValueOnce(new ApiRequestError(403, 'FORBIDDEN', '已失去群成员资格'));
  await app.openGroupAction('members');
  expect(state.findGroup).toHaveBeenCalledOnce();
  expect(state.accountCache.revokeGroup).toHaveBeenCalledExactlyOnceWith('one');
  expect(state.management.value).toBeNull();
});

it('当前有效菜单请求失败仍明确显示错误', async () => {
  const { state, app } = setup();
  state.selectedGroupDetail.value = null;
  state.findGroup.mockRejectedValueOnce('unavailable');
  await app.openGroupAction('members');
  expect(app.groupError.value).toBe('无法读取群组资料');
  expect(state.management.value?.mode).toBe('members');
});

it('正常创建和凭码入群会选择该群、关闭弹窗，保持未加入语音', async () => {
  const { state, app } = setup();
  app.openEditor();
  await app.createGroupFromDialog('新群', '', '');
  expect(state.selectedGroupId.value).toBe('created');
  expect(state.groups.value.map((group) => group.id)).toEqual(['one', 'created']);
  expect(state.editorOpen.value).toBe(false);
  expect(state.refreshGroups).toHaveBeenCalledOnce();
  app.openEditor();
  app.joinedFromCode(detail('joined'));
  expect(state.selectedGroupId.value).toBe('joined');
  expect(state.editorOpen.value).toBe(false);
  expect(state.joinedGroupId.value).toBeNull();
});

it('旧创建结果不关闭新创建窗口，也不再读取群列表', async () => {
  const { state, app } = setup();
  const pending = deferred<GroupDetail>();
  state.createGroup.mockReturnValueOnce(pending.promise);
  app.openEditor();
  const saving = app.createGroupFromDialog('旧群', '', '');
  app.closeGroupEditor();
  app.openEditor();
  pending.resolve(detail('old-created'));
  await saving;
  expect(state.editorOpen.value).toBe(true);
  expect(state.selectedGroupId.value).toBe('one');
  expect(state.refreshGroups).not.toHaveBeenCalled();
});

it('旧编辑结果不覆盖新窗口或群资料，请求仍绑定原群标识', async () => {
  const { state, app } = setup();
  await app.openGroupAction('edit');
  const pending = deferred<GroupDetail>();
  state.updateGroup.mockReturnValueOnce(pending.promise);
  const saving = app.createGroupFromDialog('修改名称', '', '');
  expect(state.updateGroup).toHaveBeenCalledWith(expect.objectContaining({ id: 'one', name: 'one', description: '', avatar: '' }),
    '修改名称', '', '');
  app.closeGroupEditor();
  app.openEditor();
  pending.resolve({ ...detail('one'), name: '旧修改' });
  await saving;
  expect(state.editorOpen.value).toBe(true);
  expect(state.selectedGroupDetail.value?.name).toBe('one');
});

it('当前编辑成功更新资料并关闭窗口，不改变选群或重新读取列表', async () => {
  const { state, app } = setup();
  await app.openGroupAction('edit');
  state.updateGroup.mockResolvedValueOnce({ ...detail('one'), name: '新名称' });
  await app.createGroupFromDialog('新名称', '', '');
  expect(state.selectedGroupDetail.value?.name).toBe('新名称');
  expect(state.groups.value[0].name).toBe('新名称');
  expect(state.selectedGroupId.value).toBe('one');
  expect(state.editorOpen.value).toBe(false);
  expect(state.refreshGroups).not.toHaveBeenCalled();
});

it('迟到的旧详情不能覆盖保存结果；新刷新仍接受成员资格变更', async () => {
  const { state, app } = setup();
  state.joinedGroupId.value = 'one';
  const old = deferred<GroupDetail>();
  const oldCache = deferred<GroupDetail>();
  state.findGroup.mockReturnValueOnce(old.promise);
  state.accountCache.read.mockReturnValueOnce(oldCache.promise);
  state.selectedGroupDetail.value = null;
  const loading = app.loadGroup('one');
  expect(state.groupLoading.value).toBe(true);
  const oldSignal = state.findGroup.mock.calls[0][1];
  await app.openGroupAction('edit');
  const saved = { ...detail('one'), name: '保存后的群名' };
  state.updateGroup.mockResolvedValueOnce(saved);
  await app.createGroupFromDialog(saved.name, '', '');
  oldCache.resolve(detail('invalid-cached-group'));
  old.resolve(detail('one'));
  await loading;

  expect(state.selectedGroupDetail.value).toEqual(saved);
  expect(state.joinedGroupDetail.value).toEqual(saved);
  expect(state.groups.value[0].name).toBe(saved.name);
  expect(state.accountCache.write).toHaveBeenCalledExactlyOnceWith('members', 'one', saved);
  expect(state.accountCache.discard).not.toHaveBeenCalled();
  expect(oldSignal.aborted).toBe(true);
  expect(state.groupLoading.value).toBe(false);
  expect(state.editorOpen.value).toBe(false);

  const fresh = { ...saved, memberCount: 2 };
  state.findGroup.mockResolvedValueOnce(fresh);
  await app.loadGroup('one');
  expect(state.selectedGroupDetail.value).toEqual(fresh);
  expect(state.accountCache.write).toHaveBeenLastCalledWith('members', 'one', fresh);
  state.findGroup.mockRejectedValueOnce(new ApiRequestError(403, 'FORBIDDEN', '已失去群成员资格'));
  await app.loadGroup('one');
  expect(state.accountCache.revokeGroup).toHaveBeenCalledExactlyOnceWith('one');
  expect(state.leaveVoice).toHaveBeenCalledOnce();
  expect(state.selectedGroupDetail.value).toBeNull();
});

it('保存预览群资料时，另一通话群的详情请求仍能完成', async () => {
  const { state, app } = setup();
  state.joinedGroupId.value = 'two';
  const other = deferred<GroupDetail>();
  state.findGroup.mockReturnValueOnce(other.promise);
  const loading = app.loadGroup('two');
  await app.openGroupAction('edit');
  await app.createGroupFromDialog('修改名称', '', '');
  expect(state.findGroup.mock.calls[0][1].aborted).toBe(false);
  other.resolve(detail('two'));
  await loading;
  expect(state.joinedGroupDetail.value?.id).toBe('two');
});

it('创建成功立即显示新群，列表刷新迟到时不影响后打开的窗口', async () => {
  const { state, app } = setup();
  const refreshing = deferred<void>();
  const refreshStarted = deferred<void>();
  state.refreshGroups.mockImplementationOnce(() => { refreshStarted.resolve(); return refreshing.promise; });
  app.openEditor();
  const saving = app.createGroupFromDialog('旧群', '', '');
  await refreshStarted.promise;
  expect(state.refreshGroups).toHaveBeenCalledOnce();
  expect(state.selectedGroupId.value).toBe('created');
  expect(state.selectedGroupDetail.value?.id).toBe('created');
  expect(state.editorOpen.value).toBe(false);
  app.openEditor();
  refreshing.resolve();
  await saving;
  expect(state.editorOpen.value).toBe(true);
  expect(state.selectedGroupId.value).toBe('created');
});

it('销毁 App 取消菜单读取并使未完成创建失效', async () => {
  const { state, app, scope } = setup();
  app.openEditor();
  const pending = deferred<GroupDetail>();
  state.createGroup.mockReturnValueOnce(pending.promise);
  const saving = app.createGroupFromDialog('旧群', '', '');
  const menu = deferred<GroupDetail>();
  state.findGroup.mockReturnValueOnce(menu.promise);
  state.selectedGroupDetail.value = null;
  const opening = app.openGroupAction('members');
  const signal = state.findGroup.mock.calls[0][1];
  scope.stop();
  expect(signal.aborted).toBe(true);
  pending.resolve(detail('old-created'));
  menu.resolve(detail('one'));
  await Promise.all([saving, opening]);
  expect(state.editorOpen.value).toBe(false);
  expect(state.management.value).toBeNull();
  expect(state.refreshGroups).not.toHaveBeenCalled();
});

it('普通成员直接读取入群链接，群主进入成员管理时补齐缺失的名单', async () => {
  const { app, state } = setup();
  state.selectedGroupDetail.value = null;
  state.groups.value[0].role = 'MEMBER';
  await app.openGroupAction('invite');
  expect(state.findGroup).not.toHaveBeenCalled();
  state.groups.value[0].role = 'OWNER';
  await app.openGroupAction('members');
  expect(state.findGroup).toHaveBeenCalledOnce();
  expect(state.management.value?.group.members).toEqual([]);
});

it.each(['edit', 'invite', 'members'] as const)('%s 使用已加载的群资料同步打开', (mode) => {
  const { app, state } = setup();
  if (mode === 'edit') state.selectedGroupDetail.value = null;
  void app.openGroupAction(mode);
  expect(mode === 'edit' ? state.editorOpen.value : state.management.value?.mode === mode).toBe(true);
  expect(state.findGroup).not.toHaveBeenCalled();
});
