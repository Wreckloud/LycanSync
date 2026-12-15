package com.lycansync.api.presence.dto;

import com.lycansync.api.presence.model.UserActivityType;
import com.lycansync.api.presence.model.UserPresenceStatus;
import io.swagger.v3.oas.annotations.media.Schema;

import java.time.Instant;
import java.util.UUID;

/**
 * 本人可见的账号汇总与本会话的运行标识。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Schema(description = "本人在线展示设置与当前公开状态")
public record OwnPresenceResponse(
        @Schema(description = "当前会话最近一次运行标识") UUID runId,
        @Schema(description = "是否可迁移原电脑偏好") boolean canMigrate,
        long privacyVersion, boolean invisible, boolean showActivity, boolean showLastOnline,
        UserPresenceStatus status, UserActivityType activityType, String activityName, Instant activityStartedAt
) { }
