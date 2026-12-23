package com.lycansync.api.rtc.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import jakarta.validation.constraints.*;

import java.util.UUID;

/**
 * 当前语音连接发起的临时分组操作。
 *
 * @author Wreckloud
 * @since 2026-12-23
 */
public record VoiceGroupRequest(
        @NotNull @Schema(description = "群聊 ID") UUID groupId,
        @NotBlank @Size(max = 128) @Schema(description = "当前语音连接 SID") String participantSid,
        @NotNull @Schema(description = "分组操作") Action action,
        @NotNull @PositiveOrZero @Schema(description = "目标分组，默认组及创建时传 0") Long teamId,
        @Size(max = 3, message = "分组名称最多 3 个字。") @Schema(description = "分组名称，最多 3 个字，留空自动命名") String name,
        @Schema(description = "是否仅组内可看") Boolean restricted
) {
    public enum Action { CREATE, JOIN, EDIT, DISBAND }
}
