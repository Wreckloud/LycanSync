package com.lycansync.api.chat.dto;

import com.lycansync.api.auth.service.DefaultAvatar;
import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;
import java.util.UUID;

/**
 * 按发送者复用的群聊头像；注销状态优先于客户端缓存。
 *
 * @author Wreckloud
 * @since 2026-12-24
 */
@Schema(description = "本群历史消息发送者")
public record ChatSenderResponse(
        @Schema(description = "发送者 ID") UUID userId,
        @Schema(description = "注销时间") Instant deletedAt,
        @Schema(description = "头像版本；default 表示内置头像") String version,
        @Schema(description = "自定义头像；版本未变或使用内置头像时省略") String avatar) {

    public ChatSenderResponse forClient(String known) {
        if (deletedAt != null || DefaultAvatar.value().equals(avatar)) {
            return new ChatSenderResponse(userId, deletedAt, "default", null);
        }
        return version.equals(known) ? new ChatSenderResponse(userId, null, version, null) : this;
    }
}
