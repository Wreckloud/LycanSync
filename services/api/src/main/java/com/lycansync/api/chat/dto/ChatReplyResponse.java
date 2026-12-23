package com.lycansync.api.chat.dto;

import com.lycansync.api.chat.model.ChatMessageType;
import io.swagger.v3.oas.annotations.media.Schema;

import java.time.Instant;
import java.util.UUID;
import org.apache.ibatis.annotations.AutomapConstructor;

/**
 * 回复中可展示的一层原消息信息。
 *
 * @author Wreckloud
 * @since 2026-12-04
 */
@Schema(description = "群聊回复的原消息摘要")
public record ChatReplyResponse(
        @Schema(description = "被回复消息的 ID") UUID id,
        @Schema(description = "原消息是否仍可查看") boolean available,
        @Schema(description = "原消息发送者的当前公开昵称") String senderNickname,
        @Schema(description = "原消息的类型") ChatMessageType type,
        @Schema(description = "截短后的文本摘要或内置贴纸 ID") String preview,
        @Schema(description = "原文件名称") String fileName,
        @Schema(description = "原消息最后修改时间") Instant editedAt,
        @Schema(description = "原消息修改序号") Long editSequence) {
    @AutomapConstructor
    public ChatReplyResponse { }

    public ChatReplyResponse(UUID id, boolean available, String senderNickname, ChatMessageType type,
                             String preview, String fileName) {
        this(id, available, senderNickname, type, preview, fileName, null, null);
    }
}
