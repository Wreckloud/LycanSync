package com.lycansync.api.rtc.dto;

import io.swagger.v3.oas.annotations.media.Schema;

import java.util.UUID;

/**
 * 仅供本人查看的语音归属，不含其他设备的登录凭据。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
public record VoiceSessionResponse(
        @Schema(description = "决定是否切换时使用的版本") long version,
        @Schema(description = "IDLE、WAITING、ACTIVE、STOPPING 或 GRANTING") String state,
        @Schema(description = "当前语音群") UUID groupId,
        @Schema(description = "是否属于本次登录") boolean currentDevice,
        @Schema(description = "设备描述，可能未设置") String deviceName
) { }
