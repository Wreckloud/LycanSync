package com.lycansync.api.group.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.PositiveOrZero;
import jakarta.validation.constraints.Size;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * 服主面板的配置、群组和账号管理数据。
 * @author Wreckloud
 * @since 2026-12-06
 */
public interface ServerManagement {
    @Schema(description = "普通成员建群权限")
    record GroupCreation(@NotNull Boolean membersCanCreateGroups) { }

    @Schema(description = "本人建群资格与额度占用")
    record CreationAccess(boolean unlimited, int freeGroupSlots, long usedGroupSlots) { }

    @Schema(description = "调整空闲建群额度，已占用的额度不变")
    record SlotChange(@NotNull @PositiveOrZero Integer expected, @NotNull @PositiveOrZero Integer available) { }

    @Schema(description = "群组停用原因")
    enum SuspensionReason { SERVICE_ENDED, MODERATION }

    @Schema(description = "限制原因及是否暂停附件下载")
    record Restriction(@NotBlank @Size(max = 100) String reason, @NotNull Boolean downloadsBlocked) { }

    @Schema(description = "服主确认将受限群主的群交接给指定群成员")
    record Handover(@NotNull UUID ownerId, @NotNull UUID memberId, @NotBlank @Size(max = 100) String confirmation) { }

    record Suspension(@NotNull SuspensionReason reason) { }

    record Dissolution(@NotNull @Size(max = 100) String confirmation) { }

    @Schema(description = "全服群组列表记录")
    record Group(UUID id, String name, String avatar, String ownerNickname, String ownerAvatar,
                 long memberCount, Instant createdAt, Instant suspendedAt, SuspensionReason suspensionReason,
                 UUID restrictedOwnerId) { }

    @Schema(description = "本服账号列表记录")
    record Member(UUID id, String nickname, String avatar, boolean administrator, Instant createdAt,
                  Instant bannedAt, Instant deletedAt, int freeGroupSlots, long usedGroupSlots,
                  String restrictionReason, boolean downloadsBlocked, String appeal) { }

    record Page<T>(List<T> items, boolean hasMore) { }

    @Schema(description = "最近的服主管理操作")
    record Event(String actorNickname, String action, String reason, Instant createdAt) { }
}
