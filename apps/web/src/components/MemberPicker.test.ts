import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parse } from '@vue/compiler-sfc';
import ts from 'typescript';
import { effectScope, nextTick, onScopeDispose, ref, watch } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { readWithRetry } from '../auth/readWithRetry';
import type { MemberOption } from './MemberPicker.vue';

const script = parse(readFileSync(new URL('./MemberPicker.vue', import.meta.url), 'utf8')).descriptor.scriptSetup!.content;
const source = ts.createSourceFile('MemberPicker.ts', script, ts.ScriptTarget.Latest, true);
const names = ['loadMore', 'refreshVisiblePages', 'readMembers', 'unavailable'];
const compiled = ts.transpile(source.statements.filter(statement => {
  if (ts.isFunctionDeclaration(statement)) return names.includes(statement.name?.text ?? '');
  const text = statement.getText(source);
  return /^(let |const refreshTimer |watch\(search|onScopeDispose\()/.test(text);
}).map(statement => statement.getText(source)).join('\n'), { target: ts.ScriptTarget.ES2022 });
const scopes: ReturnType<typeof effectScope>[] = [];
afterEach(() => { scopes.splice(0).forEach(scope => scope.stop()); vi.useRealTimers(); });
function setup(isJoined?: (member: MemberOption) => boolean, recovery = false) {
  vi.useFakeTimers();
  const scope = effectScope(); scopes.push(scope);
  const load = vi.fn((_query: string, _offset: number, _signal: AbortSignal): Promise<{ members: MemberOption[]; hasMore: boolean }> =>
    Promise.resolve({ members: [{ userId: 'friend', nickname: '朋友', avatar: '' }], hasMore: false }));
  const state = { props: { load, isJoined, recovery, disabled: false }, loading: ref(false), error: ref(''), search: ref(''), scrollPosition: ref(0),
    results: ref<MemberOption[]>([]), hasMore: ref(false), list: ref<{ scrollHeight: number; scrollTop: number; clientHeight: number; firstElementChild?: { getBoundingClientRect(): { height: number } } } | null>(null) };
  const actions = scope.run(() => runInNewContext(`${compiled}; ({ loadMore, refreshVisiblePages, unavailable })`,
    { ...state, readWithRetry, nextTick, watch, onScopeDispose, AbortController, Error, document: { hidden: false }, setInterval, clearInterval, setTimeout, clearTimeout })) as { loadMore(): Promise<void>; refreshVisiblePages(): Promise<void>; unavailable(member: MemberOption): boolean };
  return { state, scope, ...actions };
}
it('搜索立即撤销旧请求，迟到结果不能覆盖新搜索，卸载取消后续读取', async () => {
  const f = setup();
  let complete!: (page: { members: MemberOption[]; hasMore: boolean }) => void;
  f.state.props.load.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const old = f.loadMore();
  const signal = f.state.props.load.mock.calls[0][2];
  f.state.search.value = '新'; await nextTick();
  expect(signal.aborted).toBe(true);
  complete({ members: [{ userId: 'old', nickname: '旧结果', avatar: '' }], hasMore: true }); await old;
  expect(f.state.results.value).toEqual([]);
  await vi.advanceTimersByTimeAsync(250);
  expect(f.state.props.load.mock.calls[1].slice(0, 2)).toEqual(['新', 0]);
  expect(f.state.results.value[0].userId).toBe('friend');
  f.state.search.value = '取消'; await nextTick(); f.scope.stop();
  await vi.advanceTimersByTimeAsync(250);
  expect(f.state.props.load).toHaveBeenCalledTimes(2);
});
it('滚动接近底部追加下一页，失败保留已有成员并从同一偏移重试', async () => {
  const f = setup();
  f.state.props.load.mockResolvedValueOnce({ members: [{ userId: 'first', nickname: '首位', avatar: '' }], hasMore: true });
  await f.loadMore();
  f.state.props.load.mockRejectedValueOnce(new Error('读取失败'));
  await f.loadMore();
  expect(f.state.results.value.map(member => member.userId)).toEqual(['first']);
  expect(f.state.error.value).toContain('关闭窗口后重新打开');
  await f.loadMore();
  expect(f.state.props.load.mock.calls.slice(1).map(call => call[1])).toEqual([1, 1]);
  expect(f.state.results.value.map(member => member.userId)).toEqual(['first', 'friend']);
});

it('返回列表恢复阅读位置，修改搜索时回到顶部', async () => {
  const f = setup();
  f.state.scrollPosition.value = 104;
  f.state.list.value = { scrollHeight: 1000, scrollTop: 0, clientHeight: 260 };
  await f.loadMore();
  expect(f.state.list.value.scrollTop).toBe(104);
  f.state.search.value = '朋友'; await nextTick();
  expect(f.state.scrollPosition.value).toBe(0);
  expect(f.state.list.value.scrollTop).toBe(0);
});

it('邀请窗口使用实时名单，浏览多页后不再每 15 秒重查候选人', async () => {
  const joined = new Set<string>();
  const f = setup(member => joined.has(member.userId));
  const member = { userId: 'first', nickname: '首位', avatar: '', joined: false };
  f.state.props.load.mockResolvedValueOnce({ members: [member], hasMore: true });
  await f.loadMore();
  await f.loadMore();
  f.state.list.value = { scrollHeight: 900, scrollTop: 120, clientHeight: 260 };
  joined.add(member.userId);
  expect(f.unavailable(member)).toBe(true);
  joined.clear();
  expect(f.unavailable({ ...member, joined: true })).toBe(false);
  await vi.advanceTimersByTimeAsync(45000);
  expect(f.state.props.load).toHaveBeenCalledTimes(2);
});

it('恢复入口只核对可见成员，不重查已滚过的区段，关闭即停止', async () => {
  const f = setup(undefined, true);
  f.state.search.value = '成员'; await nextTick();
  const members = Array.from({ length: 125 }, (_, i) => ({ userId: String(i), nickname: String(i), avatar: '' }));
  f.state.props.load.mockResolvedValueOnce({ members, hasMore: false });
  await vi.advanceTimersByTimeAsync(250);
  f.state.list.value = { scrollHeight: 6500, scrollTop: 5200, clientHeight: 260,
    firstElementChild: { getBoundingClientRect: () => ({ height: 52 }) } };
  f.state.props.load.mockResolvedValueOnce({ members: members.slice(100, 105).map(m => ({ ...m, pendingRecoveryId: 'new' })), hasMore: true });
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.state.props.load).toHaveBeenLastCalledWith('成员', 100, expect.any(AbortSignal), 5);
  expect(f.state.results.value).toHaveLength(125);
  expect(f.state.results.value[100].pendingRecoveryId).toBe('new');
  expect(f.state.list.value.scrollTop).toBe(5200);
  f.scope.stop(); await vi.advanceTimersByTimeAsync(30000);
  expect(f.state.props.load).toHaveBeenCalledTimes(2);
});

it('确认页隐藏列表时不刷新，加载下一批不禁用已有成员', async () => {
  const f = setup();
  f.state.list.value = { scrollHeight: 0, scrollTop: 0, clientHeight: 0 };
  await f.refreshVisiblePages();
  expect(f.state.props.load).not.toHaveBeenCalled();
  f.state.loading.value = true;
  const member = { userId: 'friend', nickname: '朋友', avatar: '' };
  expect(f.unavailable(member)).toBeFalsy();
  f.state.props.disabled = true;
  expect(f.unavailable(member)).toBe(true);
});
