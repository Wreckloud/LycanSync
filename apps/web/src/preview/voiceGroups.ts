import { computed, reactive, ref, type InjectionKey } from 'vue';

export interface VoiceGroup {
  id: number;
  name: string;
  private: boolean;
}

// 仅由离线预览入口提供，正式会话不创建本地分组或修改媒体权限。
export function createVoiceGroups(self: string) {
  const groups = ref<VoiceGroup[]>([]);
  const membership = ref<Record<string, number>>({});
  const selected = ref(0);
  const joined = computed(() => membership.value[self]);
  const current = computed(() => groups.value.find(group => group.id === joined.value));
  const locked = computed(() => selected.value !== joined.value
    && groups.value.some(group => group.id === selected.value && group.private));

  function count(id: number) {
    return Object.values(membership.value).filter(value => value === id).length;
  }

  function visible(identity: string, target = selected.value) {
    const id = membership.value[identity];
    const group = groups.value.find(item => item.id === id);
    return !!group && (!target || target === id) && (!group.private || id === joined.value);
  }

  function join(id: number) {
    if (!groups.value.some(group => group.id === id)) return;
    membership.value[self] = id;
    selected.value = id;
    groups.value = groups.value.filter(group => !group.id || count(group.id));
  }

  function disband() {
    const id = joined.value;
    if (!id) return;
    for (const identity of Object.keys(membership.value)) {
      if (membership.value[identity] === id) membership.value[identity] = 0;
    }
    join(0);
  }

  return reactive({ groups, membership, joined, selected, current, locked, visible, count, join, disband });
}

export type VoiceGroups = ReturnType<typeof createVoiceGroups>;
export const voiceGroupsKey: InjectionKey<VoiceGroups> = Symbol('voiceGroups');
