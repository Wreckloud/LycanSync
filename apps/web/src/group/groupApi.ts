import { authenticatedFetch, readApiError } from '../auth/authApi';
import type { UserActivityType, UserPresenceStatus } from '../presence/presenceApi';
import type { AccessLinkRecord } from '../auth/accountAccess';

export type GroupRole = 'OWNER' | 'MEMBER';

export interface GroupSummary {
  id: string;
  name: string;
  description: string;
  avatar: string;
  role: GroupRole;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
  suspendedAt?: string | null;
  suspensionReason?: 'SERVICE_ENDED' | 'MODERATION' | null;
  membersCanInvite?: boolean;
  membersCanEditProfile?: boolean;
}

export interface GroupMember {
  userId: string;
  nickname: string;
  avatar: string;
  /** 旧服务端及其本地成员列表缓存可能缺少签名。 */
  signature?: string;
  role: GroupRole;
  joinedAt: string;
}

export interface GroupMemberProfile {
  userId: string;
  signature: string;
  sharedVoiceSeconds: number | null;
  deletedAt?: string | null;
}

export interface RecentGame {
  name: string;
  endedAt: string;
  playedSeconds: number;
}

export interface GroupPresence {
  userId: string;
  status: UserPresenceStatus;
  lastSeenAt: string | null;
  activityType: UserActivityType | null;
  activityName: string | null;
  activityStartedAt: string | null;
  lastOnlineAt?: string | null;
  recentGame?: RecentGame | null;
}

export function findGroupMemberProfile(groupId: string, userId: string, signal: AbortSignal): Promise<GroupMemberProfile> {
  return groupRequest(`/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}/profile`, 'GET', undefined, signal);
}

export interface GroupPresenceChangeCursor {
  serverInstanceId: string;
  version: number;
  detailVersion: number;
  changed: boolean;
}

const PRESENCE_CLIENT_ID_KEY = 'lycan-sync-presence-client-id';
const PRESENCE_REQUEST_SEQUENCE_KEY = 'lycan-sync-presence-request-sequence';
const presenceClientId = (() => {
  try {
    const existing = sessionStorage.getItem(PRESENCE_CLIENT_ID_KEY);
    if (existing) return existing;
    const created = crypto.randomUUID();
    sessionStorage.setItem(PRESENCE_CLIENT_ID_KEY, created);
    return created;
  } catch {
    return crypto.randomUUID();
  }
})();
let presenceRequestSequence = (() => {
  try { return Number(sessionStorage.getItem(PRESENCE_REQUEST_SEQUENCE_KEY)) || 0; }
  catch { return 0; }
})();

export function nextPresenceWaitRequest() {
  presenceRequestSequence++;
  try { sessionStorage.setItem(PRESENCE_REQUEST_SEQUENCE_KEY, String(presenceRequestSequence)); }
  catch { /* 本页仍以内存序号保持请求顺序，不因存储失败中断状态同步。 */ }
  return { clientId: presenceClientId, requestId: presenceRequestSequence };
}

export interface GroupDetail extends GroupSummary {
  members: GroupMember[];
}

async function groupRequest<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await authenticatedFetch('/api/groups' + path, {
    method,
    headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
  });
  if (!response.ok) throw await readApiError(response);
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

// 只有原列表仍在使用时才复用校验值，编辑、失权或切换账号后重新取完整列表。
const groupListTags = new WeakMap<GroupSummary[], string>();

export async function findGroups(signal?: AbortSignal, previous?: GroupSummary[]) {
  const tag = previous && groupListTags.get(previous);
  const response = await authenticatedFetch('/api/groups', {
    method: 'GET', headers: { Accept: 'application/json', ...(tag ? { 'If-None-Match': tag } : {}) },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
  });
  if (response.status === 304 && tag && previous) return previous;
  if (!response.ok) throw await readApiError(response);
  const groups: GroupSummary[] = await response.json();
  const nextTag = response.headers.get('ETag');
  if (nextTag) groupListTags.set(groups, nextTag);
  return groups;
}

export const findGroup = (groupId: string, signal?: AbortSignal) =>
  groupRequest<GroupDetail>('/' + encodeURIComponent(groupId), 'GET', undefined, signal);
export const findGroupPresences = (groupId: string, signal?: AbortSignal) =>
  groupRequest<GroupPresence[]>('/' + encodeURIComponent(groupId) + '/presences', 'GET', undefined, signal);
export async function waitForGroupPresenceChanges(
  groupId: string, clientId: string, requestId: number,
  cursor: Pick<GroupPresenceChangeCursor, 'serverInstanceId' | 'version'> | null,
  signal: AbortSignal,
): Promise<GroupPresenceChangeCursor> {
  const query = new URLSearchParams({ clientId, requestId: String(requestId) });
  if (cursor) {
    query.set('serverInstanceId', cursor.serverInstanceId);
    query.set('version', String(cursor.version));
  }
  const response = await authenticatedFetch(`/api/groups/${encodeURIComponent(groupId)}/presence-changes?${query}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(50_000)]),
  });
  if (!response.ok) throw await readApiError(response);
  return response.json() as Promise<GroupPresenceChangeCursor>;
}
export const createGroup = (name: string, description: string, avatar: string) =>
  groupRequest<GroupDetail>('', 'POST', { name, description, avatar });

export interface GroupCandidate { userId: string; nickname: string; avatar: string; joined: boolean }
export interface GroupCandidatePage { members: GroupCandidate[]; hasMore: boolean }
export function updateGroup(original: GroupSummary, name: string, description: string, avatar: string) {
  // 以打开窗口时的资料为基准，空字符串表示主动清空。旧服只支持群主整体保存。
  const changes = original.membersCanEditProfile === undefined ? { name, description, avatar } : {
    name: name === original.name ? undefined : name,
    description: description === original.description ? undefined : description,
    avatar: avatar === original.avatar ? undefined : avatar,
  };
  return groupRequest<GroupDetail>('/' + encodeURIComponent(original.id), 'PUT', changes);
}
export const joinGroupByCode = (code: string) => groupRequest<GroupDetail>('/join', 'POST', { code });
export const findGroupCandidates = (groupId: string, search: string, offset: number, signal?: AbortSignal) =>
  groupRequest<GroupCandidatePage>(`/${encodeURIComponent(groupId)}/candidates?${new URLSearchParams({ search, offset: String(offset) })}`, 'GET', undefined, signal);
export const addGroupMember = (groupId: string, userId: string) =>
  groupRequest<GroupDetail>(`/${encodeURIComponent(groupId)}/members`, 'POST', { userId });
export const removeGroupMember = (groupId: string, userId: string) =>
  groupRequest<void>(`/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}`, 'DELETE');
export const transferGroupOwner = (groupId: string, userId: string) =>
  groupRequest<GroupDetail>(`/${encodeURIComponent(groupId)}/owner`, 'POST', { userId });
export const getGroupInviteCode = (groupId: string, refresh = false, signal?: AbortSignal) =>
  groupRequest<{ code: string }>(`/${encodeURIComponent(groupId)}/invite-code${refresh ? '/refresh' : ''}`, 'POST', undefined, signal);
export const setGroupMemberProfileEditing = (groupId: string, membersCanEditProfile: boolean) =>
  groupRequest<GroupDetail>(`/${encodeURIComponent(groupId)}/member-profile-editing`, 'PUT', { membersCanEditProfile });
export const setGroupMemberInvitations = (groupId: string, membersCanInvite: boolean) =>
  groupRequest<GroupDetail>(`/${encodeURIComponent(groupId)}/member-invitations`, 'PUT', { membersCanInvite });
export interface GroupAccountInvitation { record: AccessLinkRecord; usedByNickname: string | null }
const accountInvitationsPath = (groupId: string) => `/${encodeURIComponent(groupId)}/account-invitations`;
export const getGroupAccountInvitationPolicy = (groupId: string, signal: AbortSignal) =>
  groupRequest<{ canInviteNewAccounts: boolean }>(`${accountInvitationsPath(groupId)}/policy`, 'GET', undefined, signal);
export const listGroupAccountInvitations = (groupId: string, offset: number, signal: AbortSignal) =>
  groupRequest<GroupAccountInvitation[]>(`${accountInvitationsPath(groupId)}?offset=${offset}`, 'GET', undefined, signal);
export const createGroupAccountInvitation = (groupId: string, signal: AbortSignal) =>
  groupRequest<{ record: AccessLinkRecord; url: string }>(accountInvitationsPath(groupId), 'POST', undefined, signal);
export const readGroupAccountInvitation = (groupId: string, linkId: string, signal: AbortSignal) =>
  groupRequest<{ record: AccessLinkRecord; url: string }>(`${accountInvitationsPath(groupId)}/${encodeURIComponent(linkId)}/url`, 'GET', undefined, signal);
export const revokeGroupAccountInvitation = (groupId: string, linkId: string, signal: AbortSignal) =>
  groupRequest<void>(`${accountInvitationsPath(groupId)}/${encodeURIComponent(linkId)}`, 'DELETE', undefined, signal);
export const dissolveGroup = (groupId: string) => groupRequest<void>('/' + encodeURIComponent(groupId), 'DELETE');
