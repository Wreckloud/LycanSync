package com.lycansync.api.auth.model;

import com.fasterxml.jackson.annotation.JsonIgnore;

import java.time.Instant;
import java.util.UUID;

/**
 * 链接兑换记录；不包含原始链接凭据。
 * @author Wreckloud
 * @since 2026-10-10
 */
public record AccessLink(UUID id, String kind, UUID creatorId, UUID targetId, String note,
                         Instant createdAt, Instant expiresAt, Instant consumedAt, Instant revokedAt,
                         UUID resultUserId, String lastFailure, Instant lastFailureAt,
                         @JsonIgnore UUID revokedById, @JsonIgnore RevocationReason revocationReason, UUID inviteGroupId,
                         int useLimit, int useCount, boolean registrationAllowed) {
    // 仅部署终端能签发没有应用内创建人的恢复链接，普通恢复必须由服主签发。
    public boolean ownerLogin() {
        return "RECOVERY".equals(kind) && creatorId == null;
    }

    public enum RevocationReason { MANUAL, REPLACED, ACCOUNT_CLOSED, OWNER_TRANSFERRED, INVITE_SCOPE_CHANGED }
}
