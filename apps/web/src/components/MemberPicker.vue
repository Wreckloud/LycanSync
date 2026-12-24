<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, watch } from 'vue';
import { Crown } from '@lucide/vue';
import Avatar from './Avatar.vue';
import { readWithRetry } from '../auth/readWithRetry';
import { useListEnd } from './useListEnd';
import InlineFeedback from './InlineFeedback.vue';

export interface MemberOption { userId: string; nickname: string; avatar: string; role?: string; joined?: boolean; pendingRecoveryId?: string | null }
const props = defineProps<{
  members?: MemberOption[]; pendingMembers?: boolean; membersError?: string;
  recovery?: boolean;
  load?: (search: string, offset: number, signal: AbortSignal, limit?: number) => Promise<{ members: MemberOption[]; hasMore: boolean }>;
  disabled?: boolean; selected?: string; action?: string; label?: string; isJoined?: (member: MemberOption) => boolean;
}>();
const emit = defineEmits<{ select: [member: MemberOption] }>();
const scrollPosition = defineModel<number>('scrollPosition', { default: 0 });
const search = defineModel<string>('search', { default: '' });
const results = ref<MemberOption[]>([]);
const loading = ref(false);
const error = ref('');
const hasMore = ref(false);
const list = ref<HTMLElement | null>(null);
const visibleMembers = computed(() => props.load ? results.value : (props.members ?? [])
  .filter(member => member.nickname.toLowerCase().includes(search.value.trim().toLowerCase())));
let request: AbortController | undefined;
let refresh: AbortController | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function readMembers(start: number, current: AbortController, limit?: number) {
  const searchTerm = search.value.trim();
  return readWithRetry(() => props.load!(searchTerm, start, current.signal, limit), () => !current.signal.aborted);
}
async function loadMore() {
  if (!props.load || loading.value || props.disabled) return;
  refresh?.abort();
  const current = new AbortController(); request = current;
  loading.value = true; error.value = '';
  try {
    const page = await readMembers(results.value.length, current);
    if (current.signal.aborted) return;
    const known = new Set(results.value.map(member => member.userId));
    const added = page.members.filter(member => !known.has(member.userId));
    results.value.push(...added);
    hasMore.value = page.hasMore && added.length > 0;
    await nextTick();
    if (list.value && !current.signal.aborted) list.value.scrollTop = scrollPosition.value;
  } catch {
    if (!current.signal.aborted) error.value = '成员加载失败，请关闭窗口后重新打开。';
  } finally {
    if (!current.signal.aborted) loading.value = false;
  }
}
useListEnd(list, () => hasMore.value && !loading.value && !props.disabled && !error.value, loadMore);

async function refreshVisiblePages() {
  const viewport = list.value;
  if (!props.load || props.disabled || loading.value || refresh || !viewport?.clientHeight || document.hidden) return;
  const height = viewport.firstElementChild?.getBoundingClientRect().height;
  if (!height || !results.value.length) return;
  // 恢复入口只查视口覆盖的人。交接入口仍按原接口每批 100 人查询。
  const first = Math.floor(viewport.scrollTop / height);
  const start = props.recovery ? first : Math.floor(first / 100) * 100;
  const limit = props.recovery ? Math.ceil((viewport.scrollTop + viewport.clientHeight) / height) - first : 100;
  const current = refresh = new AbortController();
  try {
    const page = await readMembers(start, current, limit);
    if (current.signal.aborted || props.disabled) return;
    const ids = new Set(page.members.map(member => member.userId));
    const before = results.value.slice(0, start).filter(member => !ids.has(member.userId));
    const after = page.hasMore ? results.value.slice(start + limit).filter(member => !ids.has(member.userId)) : [];
    results.value = [...before, ...page.members, ...after];
    if (!page.hasMore) hasMore.value = false;
    error.value = '';
  } catch {
    if (!current.signal.aborted) error.value = '成员信息更新失败，请关闭窗口后重新打开。';
  } finally {
    refresh = undefined;
  }
}
function unavailable(member: MemberOption) {
  return props.disabled || member.role === 'OWNER' || props.isJoined?.(member);
}
watch(search, () => {
  refresh?.abort();
  request?.abort(); clearTimeout(timer); results.value = []; hasMore.value = false; error.value = '';
  scrollPosition.value = 0;
  if (list.value) list.value.scrollTop = 0;
  loading.value = !!props.load;
  timer = setTimeout(() => { loading.value = false; void loadMore(); }, 250);
});
watch(() => [props.load, props.disabled], () => {
  if (!props.load || props.disabled) return;
  if (!results.value.length) void loadMore();
  else if (props.recovery) void refreshVisiblePages();
}, { immediate: true, flush: 'post' });
onMounted(() => {
  if (list.value && !props.load) list.value.scrollTop = scrollPosition.value;
});
// 有实时群名单的邀请窗口无需定时重读所有已浏览的候选页。
const refreshTimer = props.load && !props.isJoined ? setInterval(refreshVisiblePages, props.recovery ? 5000 : 15000) : undefined;
onScopeDispose(() => { refresh?.abort(); request?.abort(); clearTimeout(timer); clearInterval(refreshTimer); });
</script>

<template>
  <div class="member-picker" :class="{ 'has-members-error': membersError }">
    <div class="member-picker-search">
      <input v-model="search" type="search" :disabled="disabled" maxlength="100" :aria-label="label ?? '搜索群成员'" placeholder="搜索成员" />
      <slot name="search-action" />
    </div>
    <div ref="list" class="member-picker-list" :aria-label="label ?? '群成员'" :aria-busy="loading || (pendingMembers && !membersError)" @scroll.passive="scrollPosition = ($event.target as HTMLElement).scrollTop">
      <div v-for="member in visibleMembers" :key="member.userId" class="member-picker-row">
        <Avatar :src="member.avatar" :icon-size="36" />
        <strong><span>{{ member.nickname }}</span><Crown v-if="member.role === 'OWNER'" :size="13" aria-label="群主" /></strong>
        <button type="button" :disabled="unavailable(member)" :aria-pressed="selected === member.userId" @click="emit('select', member)"><slot name="action-label" :member="member">{{ isJoined?.(member) ? '已加入' : selected === member.userId ? '已选择' : action ?? '选择' }}</slot></button>
      </div>
      <p v-if="!pendingMembers && !loading && !error && !visibleMembers.length">没有匹配的成员</p>
      <InlineFeedback class="list-feedback" :message="error" :pending="loading || (pendingMembers && !membersError) ? '正在查找成员…' : ''" />
    </div>
    <InlineFeedback :message="membersError" />
  </div>
</template>

<style scoped>
.member-picker { display: grid; gap: 12px; min-width: 0; }
.member-picker.has-members-error { height: 312px; grid-template-rows: 40px minmax(0, 1fr) auto; }
.member-picker.has-members-error .member-picker-list { height: auto; }
.member-picker-search { display: flex; gap: 10px; min-width: 0; }
.member-picker-search input { flex: 1; min-width: 0; height: 40px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--panel); color: var(--text); font: inherit; }
.member-picker-list { height: 260px; overflow-y: auto; overscroll-behavior: contain; }
.member-picker-row { display: flex; align-items: center; gap: 10px; min-height: 52px; padding: 5px 0; }
.member-picker-row img { width: 36px; height: 36px; border-radius: 50%; object-fit: cover; }
.member-picker-row > svg { flex-shrink: 0; }
.member-picker-row strong { display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; font-weight: 500; }
.member-picker-row strong span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.member-picker-row strong svg { flex-shrink: 0; color: var(--warning); }
.member-picker-row button { flex-shrink: 0; min-width: 64px; }
.member-picker-list > p { color: var(--muted); font-size: 13px; }
</style>
