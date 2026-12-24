package com.lycansync.api.chat.dto;

import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;
import com.lycansync.api.chat.model.ChatMessageType;
import com.lycansync.api.chat.model.ChatNotificationMode;
import io.swagger.v3.oas.annotations.media.Schema;
import org.apache.ibatis.annotations.AutomapConstructor;

import java.util.Arrays;
import java.util.List;
import java.util.UUID;

/**
 * 群聊提醒的游标、计数与可选消息摘要。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
@JsonInclude(JsonInclude.Include.NON_NULL)
@Schema(description = "旧版返回增量，多端返回本人未读快照。游标只能原样回传")
public record ChatGroupActivityResponse(UUID groupId, long cursor,
                                        @Schema(description = "旧版消息增量") Long newMessages,
                                        @Schema(description = "当次入群标识") UUID membershipId,
                                        @Schema(description = "未读总数，游标未变时省略") Long unreadCount,
                                        @Schema(description = "最新一条未读的交付序号") Long lastUnreadSequence,
                                        @JsonIgnore String unreadIds,
                                        @Schema(description = "本人当前群的通知偏好") Notifications notifications,
                                        @Schema(description = "最近一条优先未读的消息 ID") UUID priorityMessageId,
                                        @Schema(description = "最近一条优先未读的交付序号") Long prioritySequence,
                                        @Schema(description = "设备请求时提供的最新可读消息摘要") MessagePreview preview) {
    @AutomapConstructor
    public ChatGroupActivityResponse(UUID groupId, long cursor, Long newMessages, UUID membershipId, Long unreadCount,
                                     Long lastUnreadSequence, String unreadIds, UUID notificationMembershipId,
                                     ChatNotificationMode mode, UUID priorityMessageId, Long prioritySequence,
                                     UUID messageId, String senderNickname,
                                     ChatMessageType type, String content, String fileName) {
        this(groupId, cursor, newMessages, membershipId, unreadCount, lastUnreadSequence, unreadIds,
                new Notifications(notificationMembershipId, mode), priorityMessageId, prioritySequence,
                messageId == null ? null : new MessagePreview(messageId, senderNickname, type, content, fileName));
    }

    // 旧版增量客户端用顶层 membershipId 区分多端快照，不能给增量加同名字段。
    public record Notifications(UUID membershipId, ChatNotificationMode mode) {
    }

    /**
     * 各设备自行决定通知的展示方式，不携带附件地址和原始文件。
     *
     * @author Wreckloud
     * @since 2026-12-16
     */
    @JsonInclude(JsonInclude.Include.NON_NULL)
    public record MessagePreview(@Schema(description = "消息 ID") UUID messageId,
                                 @Schema(description = "发送者昵称") String senderNickname,
                                 @Schema(description = "消息类型") ChatMessageType type,
                                 @Schema(description = "正文、配文或内置贴纸 ID，超过 120 个字符时截短并标记省略") String content,
                                 @Schema(description = "文件名") String fileName) {
        public MessagePreview {
            if (content != null && content.codePointCount(0, content.length()) > 120) {
                content = content.substring(0, content.offsetByCodePoints(0, 119)) + "…";
            }
        }
    }

    @JsonProperty("unreadMessageIds")
    @Schema(description = "按交付先后排列的前 30 条未读消息 ID")
    public List<UUID> unreadMessageIds() {
        if (unreadCount == null) return null;
        return unreadIds == null ? List.of() : Arrays.stream(unreadIds.split(",")).map(UUID::fromString).toList();
    }
}
