import { readWithRetry } from './auth/readWithRetry';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { ScriptTarget, transpileModule } from 'typescript';
import { expect, it, vi } from 'vitest';

const source = readFileSync(new URL('./App.vue', import.meta.url), 'utf8');
const start = source.indexOf('async function joinGroup(');
const end = source.indexOf('function requestJoin(', start);
const detailStart = source.indexOf('function rememberGroupDetail(');
const detailEnd = source.indexOf('function retryGroupDetail(', detailStart);
const script = transpileModule(source.slice(start, end) + source.slice(detailStart, detailEnd),
  { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function joining() {
  const context = {
    recentGroupDetails: new Map(), RECENT_GROUP_DETAILS: 2, forgetGroupPresence: vi.fn(),
    performance, AbortController, Error, readWithRetry, ApiRequestError: class extends Error {},
    groups: { value: [] as { id: string; suspendedAt?: string }[] }, showAppNotice: vi.fn(),
    detailRequests: new Map<string, AbortController>(), groupLoading: { value: false }, groupDetailFailure: { value: null },
    management: { value: null }, accountCache: { revision: 0, read: vi.fn(async () => null), write: vi.fn() },
    joinAttempt: 0, selectCaptureSource: vi.fn(), viewingWindows: { value: { closeAll: vi.fn() } },
    selectedGroupId: { value: '' }, pendingSwitchGroupId: { value: null }, joiningGroupId: { value: '' as string | null },
    viewerNotice: { value: '' },
    callbarLeaving: { value: false }, departingGroupId: { value: null },
    joinedGroupId: { value: null as string | null }, joinedGroupDetail: { value: null as { id: string } | null },
    locallyLeftVoiceGroupId: { value: null as string | null }, rememberLeavingMembers: vi.fn(),
    selectedGroupDetail: { value: null as { id: string } | null }, listening: { value: true },
    callSounds: { left: vi.fn(), joined: vi.fn() },
    recentGroups: { mark: vi.fn() },
    rtc: { leave: vi.fn(async () => {}), join: vi.fn(async (_id: string, onConnected: () => void) => {
      onConnected();
      return true;
    }) },
    findGroup: vi.fn(async (id: string) => ({ id })), props: { user: { id: 'user' } },
    loadEntranceSound: vi.fn(() => null), refreshGroups: vi.fn(),
    joinGroup: undefined as unknown as (id: string) => Promise<void>,
  };
  runInNewContext(script, context);
  return context;
}

it('已停用的群保留原语音连接并提示无法加入', async () => {
  const context = joining();
  context.joinedGroupId.value = 'current';
  context.groups.value.push({ id: 'paused', suspendedAt: '2026-12-06T00:00:00Z' });
  await context.joinGroup('paused');
  expect(context.joinedGroupId.value).toBe('current');
  expect(context.rtc.leave).not.toHaveBeenCalled();
  expect(context.rtc.join).not.toHaveBeenCalled();
  expect(context.showAppNotice).toHaveBeenCalledWith('群组已停用，暂时无法加入语音。', 'rtc');
});

it('房间连接后直接完成界面加入，旧麦克风任务结束不影响切房', async () => {
  const context = joining();
  const microphone = deferred<boolean>();
  context.rtc.join.mockImplementationOnce(async (_id, onConnected) => {
    onConnected();
    return microphone.promise;
  });
  const firstJoin = context.joinGroup('first');
  await vi.waitFor(() => expect(context.joinedGroupId.value).toBe('first'));
  expect(context.joiningGroupId.value).toBeNull();
  expect(context.callSounds.joined).toHaveBeenCalledOnce();

  await context.joinGroup('next');
  microphone.resolve(false);
  await firstJoin;
  expect(context.joinedGroupId.value).toBe('next');
  expect(context.rememberLeavingMembers).toHaveBeenCalledWith('first');
  expect(context.locallyLeftVoiceGroupId.value).toBe('first');
  expect(context.joinedGroupDetail.value).toEqual({ id: 'next' });
  expect(context.callSounds.joined).toHaveBeenCalledTimes(2);
});

it.each(['success', 'failure'])('旧群成员查询迟到 %s 不覆盖新群资料或加入状态', async (result) => {
  const context = joining();
  const previous = deferred<{ id: string }>();
  context.findGroup.mockReturnValueOnce(previous.promise);
  const oldJoin = context.joinGroup('old');
  context.joinAttempt++;
  await context.joinGroup('current');
  if (result === 'success') previous.resolve({ id: 'old' });
  else previous.reject(new Error('旧群不可用'));
  await oldJoin;
  expect(context.joinedGroupId.value).toBe('current');
  expect(context.joinedGroupDetail.value).toEqual({ id: 'current' });
  expect(context.viewerNotice.value).toBe('');
  expect(context.rtc.join.mock.calls.map(([id]) => id)).toEqual(['old', 'current']);
});

it('旧离房等待完成不清空后来已加入的群组', async () => {
  const context = joining();
  const leaving = deferred<void>();
  context.joinedGroupId.value = 'initial';
  context.rtc.leave.mockReturnValueOnce(leaving.promise);
  const oldJoin = context.joinGroup('old');
  context.joinAttempt++;
  context.joinedGroupId.value = null;
  await context.joinGroup('current');
  leaving.resolve();
  await oldJoin;
  expect(context.joinedGroupId.value).toBe('current');
  expect(context.joinedGroupDetail.value).toEqual({ id: 'current' });
  expect(context.rtc.join).toHaveBeenCalledTimes(1);
});

it('切群离房失败结束本次加入并明确提示，不进入新房间且允许重试', async () => {
  const context = joining();
  context.joinedGroupId.value = 'initial';
  context.rtc.leave.mockRejectedValueOnce(new Error('disconnect failed'));
  await expect(context.joinGroup('next')).resolves.toBeUndefined();
  expect(context.joiningGroupId.value).toBeNull();
  expect(context.viewerNotice.value).toContain('退出当前语音时发生问题');
  expect(context.rtc.join).not.toHaveBeenCalled();
  expect(context.findGroup).not.toHaveBeenCalled();
  await context.joinGroup('next');
  expect(context.joinedGroupId.value).toBe('next');
  expect(context.joiningGroupId.value).toBeNull();
  expect(context.viewerNotice.value).toBe('');
  expect(context.rtc.join).toHaveBeenCalledOnce();
});

it('旧切群离房迟到失败不能覆盖新群提示或清除新加入状态', async () => {
  const context = joining();
  const leaving = deferred<void>();
  context.joinedGroupId.value = 'initial';
  context.rtc.leave.mockReturnValueOnce(leaving.promise);
  const oldJoin = context.joinGroup('old');
  context.joinAttempt++;
  context.joinedGroupId.value = null;
  await context.joinGroup('current');
  context.viewerNotice.value = '新房间提示';
  leaving.reject(new Error('old disconnect failed'));
  await expect(oldJoin).resolves.toBeUndefined();
  expect(context.joinedGroupId.value).toBe('current');
  expect(context.joiningGroupId.value).toBeNull();
  expect(context.viewerNotice.value).toBe('新房间提示');
  expect(context.rtc.join).toHaveBeenCalledOnce();
});
