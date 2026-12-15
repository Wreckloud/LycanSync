package com.lycansync.api.presence.dto;

import com.lycansync.api.presence.model.UserPresenceStatus;
import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Positive;
import jakarta.validation.constraints.PositiveOrZero;

import java.util.UUID;

/**
 * 一次客户端运行中的本机在线事实。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Schema(description = "设备心跳，登录设备由当前会话确定")
public record DeviceHeartbeatRequest(
        @NotNull @Schema(description = "本次运行随机标识") UUID runId,
        @Schema(description = "启动时读取的上一次运行标识，首次运行为空") UUID previousRunId,
        @NotNull @Positive @Schema(description = "本次运行内单调递增的请求序号") Long sequence,
        @NotNull @PositiveOrZero @Schema(description = "检测动态时已知的隐私版本") Long privacyVersion,
        @NotNull @Schema(description = "本机状态，OFFLINE 仅结束本次运行") UserPresenceStatus status,
        @Valid @Schema(description = "允许展示时的本机动态") PresenceHeartbeatRequest.Activity activity
) { }
