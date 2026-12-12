import { authRequest, type AuthUser } from '../auth/authApi';

export async function loadServerMembers(search: string, offset: number, signal: AbortSignal) {
  const query = new URLSearchParams({ search, offset: String(offset) });
  const members = await authRequest<AuthUser[]>(`access/members?${query}`, 'GET', undefined, signal);
  return { members: members.map(member => ({ userId: member.id, nickname: member.nickname, avatar: member.avatar })), hasMore: members.length === 100 };
}

interface RecoveryMember extends Pick<AuthUser, 'id' | 'nickname' | 'avatar'> {
  pendingRecoveryId: string | null;
}

export async function loadRecoveryMembers(search: string, offset: number, signal: AbortSignal, limit = 100) {
  const query = new URLSearchParams({ search, offset: String(offset), limit: String(limit) });
  const members = await authRequest<RecoveryMember[]>(`access/recovery-members?${query}`, 'GET', undefined, signal);
  return {
    members: members.map(({ id, nickname, avatar, pendingRecoveryId }) => ({ userId: id, nickname, avatar, pendingRecoveryId })),
    hasMore: members.length === limit,
  };
}
