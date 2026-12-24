package com.lycansync.api.chat.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import com.fasterxml.jackson.annotation.JsonProperty;
import java.util.List;
import java.util.UUID;

/**
 * 群聊消息的单页响应。
 *
 * @author Wreckloud
 * @since 2026-09-14
 */
@Schema(description = "群聊消息列表")
public record ChatMessagePageResponse(
        @Schema(description = "按群内消息序号正序排列的消息") List<ChatMessageResponse> messages,
        @Schema(description = "是否还有更早消息") boolean hasMore,
        @Schema(description = "当前服务器是否支持消息回复") boolean replySupported,
        @Schema(description = "已读取的群聊删除游标") Long deletionCursor,
        @Schema(description = "删除游标之后已删除的原消息 ID") List<UUID> deletedMessageIds,
        @Schema(description = "群内修改游标") Long editCursor,
        @Schema(description = "发生修改的原消息，按修改序号递增") List<ChatMessageResponse> editedMessages) {
    public ChatMessagePageResponse(List<ChatMessageResponse> messages, boolean hasMore, boolean replySupported,
                                   Long deletionCursor, List<UUID> deletedMessageIds) {
        this(messages, hasMore, replySupported, deletionCursor, deletedMessageIds, null, List.of());
    }

    public ChatMessagePageResponse(List<ChatMessageResponse> messages, boolean hasMore) {
        this(messages, hasMore, true, null, List.of());
    }

    @JsonProperty("senderProfiles")
    @Schema(description = "支持按发送者批量读取头像")
    public boolean senderProfiles() { return true; }

    @JsonProperty("reeditSupported")
    @Schema(description = "当前服务器支持同一登录会话重新编辑")
    public boolean reeditSupported() { return true; }
}
