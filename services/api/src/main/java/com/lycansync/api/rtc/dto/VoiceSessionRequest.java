package com.lycansync.api.rtc.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

import java.util.UUID;

/**
 * 仅对本会话指定的入房操作生效。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
public record VoiceSessionRequest(
        @NotNull @Schema(description = "本次主动加入的操作 ID") UUID operationId,
        @Size(max = 128) @Schema(description = "申请开放媒体时必须提供当前连接的参与者 SID") String participantSid
) { }
