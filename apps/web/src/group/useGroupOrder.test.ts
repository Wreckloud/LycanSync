import { effectScope, nextTick, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import type { GroupSummary } from './groupApi';
import { useGroupOrder } from './useGroupOrder';

const groupsOf = (...ids: string[]) => ids.map(id => ({ id }) as GroupSummary);
afterEach(() => { vi.unstubAllGlobals(); });

it('刷新只保留仍可见的群，新群和重新加入的群排在末尾，不改请求原数组', async () => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });
  const scope = effectScope();
  const groups = ref(groupsOf('a', 'b', 'c'));
  const notice = vi.fn();
  try {
    const { railGroups, moveGroup } = scope.run(() => useGroupOrder(groups, 'server', 'self', notice))!;
    moveGroup(2, 0);
    expect(groups.value).toEqual(groupsOf('a', 'b', 'c'));
    expect(railGroups.value).toEqual(groupsOf('c', 'a', 'b'));
    const other = scope.run(() => useGroupOrder(groups, 'other', 'self', notice))!;
    expect(other.railGroups.value).toEqual(groups.value);
    groups.value = groupsOf('d', 'b', 'c');
    await nextTick();
    groups.value = groupsOf('a', 'b', 'c', 'd');
    await nextTick();
    expect(railGroups.value).toEqual(groupsOf('c', 'b', 'd', 'a'));
    groups.value = [];
    await nextTick();
    expect(saved.size).toBe(0);
    expect(notice).not.toHaveBeenCalled();
  } finally { scope.stop(); }
});

it('读取异常用默认顺序且不覆盖旧记录，写入失败保留本次排序并提示', () => {
  const setItem = vi.fn(() => { throw new Error('Storage full'); });
  vi.stubGlobal('localStorage', { getItem: () => '{', setItem });
  const scope = effectScope();
  const notice = vi.fn();
  const groups = ref(groupsOf('a', 'b'));
  try {
    const { railGroups, moveGroup } = scope.run(() => useGroupOrder(groups, 'server', 'self', notice))!;
    expect(railGroups.value).toEqual(groups.value);
    expect(setItem).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith('无法读取上次的群组顺序，已按默认顺序显示。');
    moveGroup(1, 0);
    expect(railGroups.value).toEqual(groupsOf('b', 'a'));
    expect(notice).toHaveBeenLastCalledWith('群组顺序未能保存，仅本次生效。');
  } finally { scope.stop(); }
});
