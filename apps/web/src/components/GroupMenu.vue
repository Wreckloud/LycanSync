<script setup lang="ts">
import { onMounted, onScopeDispose, ref } from 'vue';
import { ArrowRightLeft, ChevronDown, LogOut, Pencil, Settings, Trash2, UserPlus, UsersRound } from '@lucide/vue';
import type { GroupSummary } from '../group/groupApi';

defineProps<{ group: GroupSummary }>();
type GroupAction = 'edit' | 'invite' | 'invitationSettings' | 'members' | 'transfer' | 'leave' | 'dissolve';
const emit = defineEmits<{ select: [action: GroupAction] }>();
const root = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);
const open = ref(false);
function dismiss(event: PointerEvent) { if (!root.value?.contains(event.target as Node)) open.value = false; }
function dismissAfterFocus(event: FocusEvent) {
  if (event.relatedTarget && !root.value?.contains(event.relatedTarget as Node)) open.value = false;
}
function choose(action: GroupAction) {
  open.value = false;
  // 菜单项会卸载，后续对话框应记住仍存在的菜单入口。
  trigger.value?.focus();
  emit('select', action);
}
onMounted(() => document.addEventListener('pointerdown', dismiss));
onScopeDispose(() => document.removeEventListener('pointerdown', dismiss));
</script>

<template>
  <div ref="root" class="group-menu" @keydown.esc.stop="open = false; trigger?.focus()" @focusout="dismissAfterFocus">
    <button ref="trigger" type="button" class="group-menu-trigger" aria-label="群组菜单" :aria-expanded="open" @click="open = !open">
      <h1>{{ group.name }}</h1><ChevronDown :size="18" :class="{ 'is-open': open }" />
    </button>
    <Transition name="group-menu">
    <div v-if="open" class="group-menu-options" aria-label="群组操作">
      <template v-if="group.role === 'OWNER'">
        <button type="button" @click="choose('edit')"><Pencil :size="15" aria-hidden="true" />编辑群组资料</button>
        <button type="button" :disabled="!!group.suspendedAt" @click="choose('invite')"><UserPlus :size="15" aria-hidden="true" />邀请成员</button>
        <button type="button" :disabled="!!group.suspendedAt" @click="choose('invitationSettings')"><Settings :size="15" aria-hidden="true" />邀请设置</button>
        <button type="button" @click="choose('members')"><UsersRound :size="15" aria-hidden="true" />管理成员</button>
        <button type="button" @click="choose('transfer')"><ArrowRightLeft :size="15" aria-hidden="true" />转让群主</button>
        <div class="group-menu-session">
          <button type="button" class="group-danger" @click="choose('dissolve')"><Trash2 :size="15" aria-hidden="true" />解散群聊</button>
        </div>
      </template>
      <template v-else>
        <button v-if="group.membersCanInvite" type="button" :disabled="!!group.suspendedAt" @click="choose('invite')"><UserPlus :size="15" aria-hidden="true" />邀请成员</button>
        <button type="button" class="group-danger" @click="choose('leave')"><LogOut :size="15" aria-hidden="true" />退出群聊</button>
      </template>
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
.group-menu-options { position: absolute; top: calc(100% + 8px); left: 0; z-index: 30; display: grid; min-width: 180px; padding: 6px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel-raised); }
.group-menu-options button { display: flex; align-items: center; justify-content: flex-start; gap: 8px; width: 100%; min-height: 32px; padding: 6px 10px; border: 0; border-radius: 5px; background: transparent; font-size: 14px; line-height: 20px; text-align: left; }
.group-menu-options button > svg { flex-shrink: 0; }
.group-menu-options button:hover { background: var(--panel-soft); }
.group-menu-session { margin-top: 4px; padding-top: 4px; border-top: 1px solid var(--border-soft); }
.group-menu-options .group-danger { color: var(--danger); }
</style>
