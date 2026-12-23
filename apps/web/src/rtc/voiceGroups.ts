import { computed, reactive, ref, shallowRef } from 'vue';
import { authenticatedFetch, readApiError } from '../auth/authApi';

interface Team { id: number; name: string; restricted: boolean }
interface Snapshot { version: number; groups: Team[]; membership: Record<string, number> }
type Action = 'CREATE' | 'JOIN' | 'EDIT' | 'DISBAND';

const lobby: Team = { id: 0, name: '分组1', restricted: false };

export function createVoiceGroups(self: string, groupId: string, participantSid: () => string) {
  const snapshot = shallowRef<Snapshot>({ version: 0, groups: [], membership: {} });
  const selected = ref(0);
  const busy = ref(false);
  const error = ref('');
  const groups = computed(() => [lobby, ...snapshot.value.groups]);
  const membership = computed(() => snapshot.value.membership);
  const groupOf = (identity: string) => membership.value[identity] ?? 0;
  const joined = computed(() => groupOf(self));
  const current = computed(() => groups.value.find(group => group.id === joined.value));
  const locked = computed(() => selected.value !== joined.value
    && groups.value.some(group => group.id === selected.value && group.restricted));

  function sameGroup(identity: string) {
    return groupOf(identity) === joined.value;
  }

  function canWatch(owner: string, viewer: string) {
    const team = groups.value.find(group => group.id === groupOf(owner));
    return !!team && (!team.restricted || team.id === groupOf(viewer));
  }

  function visible(identity: string, target = selected.value) {
    return groupOf(identity) === target && canWatch(identity, self);
  }

  function apply(next: Snapshot) {
    // HTTP 响应与房间推送可能交错。切换标签只影响浏览，实际归属完全来自房间。
    if (next.version <= snapshot.value.version) return;
    const previous = joined.value;
    snapshot.value = next;
    if (previous !== joined.value || !groups.value.some(group => group.id === selected.value)) {
      selected.value = joined.value;
    }
  }

  function sync(metadata?: string) {
    if (!metadata) return;
    const next = JSON.parse(metadata) as Snapshot;
    if (!Number.isSafeInteger(next.version) || !Array.isArray(next.groups) || !next.membership) {
      throw new Error('分组信息不完整，请重新加入语音。');
    }
    apply(next);
  }

  async function change(action: Action, teamId: number, name?: string, restricted?: boolean) {
    if (busy.value) return false;
    error.value = '';
    if (action === 'JOIN' && teamId === joined.value) {
      selected.value = teamId;
      return true;
    }
    const sid = participantSid();
    busy.value = true;
    try {
      const response = await authenticatedFetch('/api/rtc/voice-groups', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ groupId, participantSid: sid, action, teamId, name, restricted }),
      });
      if (!response.ok) throw await readApiError(response);
      const result = await response.text();
      if (sid !== participantSid()) return false;
      sync(result);
      return true;
    } catch (cause) {
      error.value = cause instanceof Error && cause.name === 'ApiRequestError'
        ? cause.message : '未能确认分组变更，请检查当前语音分组。';
      return false;
    } finally {
      busy.value = false;
    }
  }

  return reactive({ self, groups, membership, selected, joined, current, locked, busy, error,
    version: computed(() => snapshot.value.version), sameGroup, canWatch, visible, sync, change });
}

export type VoiceGroups = ReturnType<typeof createVoiceGroups>;
