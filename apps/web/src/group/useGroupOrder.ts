import { computed, shallowRef, watch, type Ref } from 'vue';
import type { GroupSummary } from './groupApi';

export function useGroupOrder(groups: Ref<GroupSummary[]>, serverOrigin: string, userId: string, notice: (message: string) => void) {
  const key = `lycansync.group-order.v1:${serverOrigin}:${userId}`;
  const order = shallowRef<string[]>([]);
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(saved) || !saved.every(id => typeof id === 'string')) throw new Error('Invalid group order');
    order.value = saved;
  } catch {
    notice('无法读取上次的群组顺序，已按默认顺序显示。');
  }

  // 只排列当前有权访问的群，保留服务器列表及其条件请求标记。
  const railGroups = computed(() => {
    if (!order.value.length) return groups.value;
    const positions = new Map(order.value.map((id, index) => [id, index]));
    const position = (group: GroupSummary) => positions.get(group.id) ?? order.value.length;
    return [...groups.value].sort((a, b) => position(a) - position(b));
  });

  function save(ids: string[]) {
    order.value = ids;
    try {
      if (ids.length) localStorage.setItem(key, JSON.stringify(ids));
      else localStorage.removeItem(key);
    } catch {
      notice('群组顺序未能保存，仅本次生效。');
    }
  }

  function moveGroup(from: number, to: number) {
    const ids = railGroups.value.map(group => group.id);
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved);
    save(ids);
  }

  watch(groups, () => {
    if (!order.value.length) return;
    const ids = railGroups.value.map(group => group.id);
    if (ids.length !== order.value.length || ids.some((id, i) => id !== order.value[i])) save(ids);
  });
  return { railGroups, moveGroup };
}
