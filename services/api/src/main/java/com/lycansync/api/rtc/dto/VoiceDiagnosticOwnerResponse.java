package com.lycansync.api.rtc.dto;

import io.swagger.v3.oas.annotations.media.Schema;

/**
 * 同一语音内允许接收直连诊断的服主连接。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
@Schema(description = "服主当前语音连接，仅在双方同房时返回")
public record VoiceDiagnosticOwnerResponse(
        @Schema(description = "LiveKit 分配的本次连接 SID，无可用接收方时为空") String participantSid
) {
}
