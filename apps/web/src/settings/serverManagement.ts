import { authRequest } from '../auth/authApi';

export interface GroupCreationPolicy { membersCanCreateGroups: boolean }
export type SuspensionReason = 'SERVICE_ENDED' | 'MODERATION';
export const suspensionLabels: Record<SuspensionReason, string> = { SERVICE_ENDED: '服务到期', MODERATION: '管理处理' };

export interface ManagedGroup {
  id: string;
  name: string;
  avatar: string;
  restrictedOwnerId?: string | null;
  ownerNickname: string;
  ownerAvatar: string;
  memberCount: number;
  storedBytes?: number;
  createdAt: string;
  suspendedAt: string | null;
  suspensionReason: SuspensionReason | null;
}

export interface ManagedMember {
  id: string;
  nickname: string;
  avatar: string;
  administrator: boolean;
  createdAt: string;
  freeGroupSlots: number;
  usedGroupSlots: number;
  restrictionReason?: string | null;
  downloadsBlocked?: boolean;
  appeal?: string | null;
  bannedAt: string | null;
  deletedAt: string | null;
}

export interface ManagementPage<T> { items: T[]; hasMore: boolean }
export interface ManagementEvent { actorNickname: string; action: string; createdAt: string; reason?: string | null }

const prefix = 'server-management/';
export function managementRequest<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) {
  return authRequest<T>(prefix + path, method, body, signal);
}

export const managementTitles = { groups: '群组管理', members: '成员管理', overview: '运行统计', history: '管理记录' };
export type ManagementMode = keyof typeof managementTitles;

export interface ServerOverview {
  pendingRetry: boolean;
  totals: { groups: number; accounts: number; storedBytes: number };
  media: { voice: number; shares: number; sampledAt: string } | null;
  days: { day: string; activeAccounts: number; uploadedBytes: number; downloadedBytes: number;
    peakVoice: number | null; peakShares: number | null }[];
}

export interface ServerActivity {
  actor: string | null;
  actorId: string | null;
  target: string | null;
  targetId: string | null;
  related: string | null;
  relatedId: string | null;
  action: string;
  reason: string | null;
  createdAt: string;
}

export const eventLabel: Record<string, string> = {
  CREATE_GROUP: '创建群组', CREATE_WITH_SLOT: '使用额度建群', DISSOLVE_GROUP: '解散群聊',
  TRANSFER_GROUP: '转让群主', TRANSFER_SERVER: '接任服主', CLOSE_ACCOUNT: '注销账号',
  JOIN_GROUP: '使用邀请入群', LEAVE_GROUP: '退出群聊', REMOVE_MEMBER: '移出成员',
  CREATE_INVITE: '创建邀请', REVOKE_INVITE: '撤销邀请', EXPIRE_INVITE: '邀请到期', USE_INVITE: '邀请注册',
  CREATE_RECOVERY: '创建恢复链接', USE_RECOVERY: '恢复账号', REDEEM_FAILED: '兑换失败',
  ALLOW_GROUP_EDIT: '开放资料编辑', DENY_GROUP_EDIT: '关闭资料编辑',
  ALLOW_GROUP_INVITE: '开放成员邀请', DENY_GROUP_INVITE: '关闭成员邀请',
  ALLOW_OWNER_INVITES: '开放新人注册', RESTRICT_OWNER_INVITES: '限制新人注册',
  ALLOW_GROUP_CREATION: '开放自由建群', RESTRICT_GROUP_CREATION: '关闭自由建群',
  RESTRICT_MEMBER: '限制使用', RESTRICT_DOWNLOADS: '限制使用和下载', RESTORE_MEMBER: '解除限制', HANDOVER_GROUP: '交接群主',
  SET_GROUP_SLOTS: '调整建群额度', SUSPEND_GROUP: '停用群组', RESUME_GROUP: '恢复群组', BAN_MEMBER: '封禁账号', UNBAN_MEMBER: '解除封禁' };

const reasons: Record<string, string> = {
  ...suspensionLabels, EXHAUSTED: '次数用完', MANUAL: '主动撤销', REPLACED: '已更换',
  ACCOUNT_CLOSED: '账号注销', OWNER_TRANSFERRED: '服主转让', INVITE_SCOPE_CHANGED: '邀请权限变化',
};

export function eventReason(reason: string) {
  return Object.hasOwn(reasons, reason) ? reasons[reason] : reason;
}
