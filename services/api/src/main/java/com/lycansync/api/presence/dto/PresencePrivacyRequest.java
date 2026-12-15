package com.lycansync.api.presence.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.PositiveOrZero;

/**
 * 本账号所有设备共享的展示设置。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Schema(description = "设置账号展示范围")
public record PresencePrivacyRequest(
        @NotNull @PositiveOrZero @Schema(description = "用户修改前看到的版本号") Long privacyVersion,
        @NotNull @Schema(description = "向朋友显示离线") Boolean invisible,
        @NotNull @Schema(description = "展示动态和最近游戏") Boolean showActivity,
        @NotNull @Schema(description = "展示上次公开在线时间") Boolean showLastOnline,
        @Schema(description = "仅供升级前的原会话首次迁移本机偏好") boolean migrate
) { }
