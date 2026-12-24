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
