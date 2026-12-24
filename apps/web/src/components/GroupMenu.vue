<script setup lang="ts">
import { computed, ref } from 'vue';
import { ChevronDown, Pencil, Settings, UserPlus, UsersRound } from '@lucide/vue';
import type { GroupSummary } from '../group/groupApi';
import { useOutsidePress } from './useOutsidePress';

const props = defineProps<{ group: GroupSummary }>();
type GroupAction = 'edit' | 'invite' | 'settings' | 'members';
const emit = defineEmits<{ select: [action: GroupAction] }>();
const root = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);
const open = ref(false);
useOutsidePress(() => open.value ? root.value : null, () => { open.value = false; });
function disabledReason(allowed?: boolean) {
  if (props.group.role === 'OWNER') return '';
  if (props.group.suspendedAt) return '群组已停用';
  if (allowed === undefined) return '暂不可用';
  return allowed ? '' : '群主已关闭';
}
const inviteReason = computed(() => disabledReason(props.group.membersCanInvite));
const editReason = computed(() => disabledReason(props.group.membersCanEditProfile));
function dismissAfterFocus(event: FocusEvent) {
  if (event.relatedTarget && !root.value?.contains(event.relatedTarget as Node)) open.value = false;
}
function choose(action: GroupAction) {
  open.value = false;
  // 菜单项会卸载，后续对话框应记住仍存在的菜单入口。
  trigger.value?.focus();
  emit('select', action);
}
</script>

<template>
  <div ref="root" class="group-menu" @keydown.esc.stop="open = false; trigger?.focus()" @focusout="dismissAfterFocus">
    <button ref="trigger" type="button" class="group-menu-trigger" aria-label="群组菜单" :aria-expanded="open" @click="open = !open">
      <h1>{{ group.name }}</h1><ChevronDown :size="18" :class="{ 'is-open': open }" />
    </button>
    <Transition name="surface-down">
    <div v-if="open" class="group-menu-options menu-list" aria-label="群组操作">
      <button v-if="group.role !== 'OWNER'" type="button" :disabled="!!inviteReason" @click="choose('invite')">
        <UserPlus :size="15" aria-hidden="true" />邀请成员<small v-if="inviteReason">{{ inviteReason }}</small>
      </button>
      <button type="button" :disabled="!!editReason" @click="choose('edit')">
        <Pencil :size="15" aria-hidden="true" />编辑资料<small v-if="editReason">{{ editReason }}</small>
      </button>
      <button v-if="group.role === 'OWNER'" type="button" @click="choose('members')"><UsersRound :size="15" aria-hidden="true" />管理成员</button>
      <button type="button" @click="choose('settings')"><Settings :size="15" aria-hidden="true" />群组设置</button>
    </div>
    </Transition>
  </div>
</template>

<style scoped>
.group-menu { position: relative; min-width: 0; }
.group-menu-trigger { display: flex; align-items: center; gap: 8px; max-width: 100%; border: 0; padding: 0; background: transparent; text-align: left; }
.group-menu-trigger h1 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.group-menu-trigger svg { flex-shrink: 0; color: var(--muted); }
.group-menu-trigger svg.is-open { transform: rotate(180deg); }
.group-menu-trigger svg { transition: transform var(--motion-feedback-duration) ease; }
.group-menu-options button:disabled { color: var(--muted); opacity: 1; cursor: default; }
.group-menu-options small { margin-left: auto; padding-left: 6px; font-size: 12px; }
.group-menu-options { position: absolute; top: calc(100% + 8px); left: 0; z-index: 30; max-height: calc(100dvh - var(--titlebar-height) - 64px); overflow-y: auto; }
</style>
