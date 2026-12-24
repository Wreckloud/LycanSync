package com.lycansync.api.chat.dto;

import com.lycansync.api.chat.model.ChatMessageType;
import com.lycansync.api.chat.model.ChatMessageView;
import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;
import java.util.UUID;

/**
 * 群聊消息的客户端响应。
 *
 * @author Wreckloud
 * @since 2026-09-14
 */
@Schema(description = "群聊消息")
public record ChatMessageResponse(
        @Schema(description = "消息 ID") UUID id,
        @Schema(description = "发送者用户 ID") UUID senderUserId,
        @Schema(description = "发送者昵称") String senderNickname,
        @Schema(description = "消息类型") ChatMessageType type,
        @Schema(description = "文本内容、图片说明、内置贴纸 ID 或系统记录文案") String content,
        @Schema(description = "发送时间") Instant createdAt,
        @Schema(description = "图片或文件附件；纯文本时为空") ChatAttachmentResponse attachment,
        @Schema(description = "发送者头像；精简查询为空") String senderAvatar,
        @Schema(description = "发送者注销时间；昵称统一为账号已注销、头像清空，历史消息保留") Instant senderDeletedAt,
        @Schema(description = "回复的原消息摘要；普通消息为空") ChatReplyResponse replyTo,
        @Schema(description = "消息已对全群删除") boolean deleted,
        @Schema(description = "群内最后一次修改序号，未修改为空") Long editSequence,
        @Schema(description = "最后修改时间") Instant editedAt,
        @Schema(description = "消息最初在群中的显示顺序") Long sequenceNumber,
        @Schema(description = "本条消息最近一次变更的群序号，不代表已收齐此前消息") Long changeSequence) {
    public ChatMessageResponse(UUID id, UUID senderUserId, String senderNickname, ChatMessageType type,
                               String content, Instant createdAt, ChatAttachmentResponse attachment) {
        this(id, senderUserId, senderNickname, type, content, createdAt, attachment, "", null, null, false, null, null, null, null);
    }

    public ChatMessageResponse(UUID id, UUID senderUserId, String senderNickname, ChatMessageType type, String content,
                               Instant createdAt, ChatAttachmentResponse attachment, String senderAvatar,
                               Instant senderDeletedAt, ChatReplyResponse replyTo) {
        this(id, senderUserId, senderNickname, type, content, createdAt, attachment, senderAvatar, senderDeletedAt, replyTo, false, null, null, null, null);
    }

    public static ChatMessageResponse from(ChatMessageView message, ChatReplyResponse replyTo) {
        ChatAttachmentResponse attachment = message.attachmentId() == null ? null : new ChatAttachmentResponse(
                message.attachmentId(), message.attachmentContentType(), message.attachmentWidth(),
                message.attachmentHeight(), message.attachmentByteSize(), message.attachmentFileName(), message.transferStatus());
        String memberName = message.senderDeletedAt() == null ? message.senderNickname() : "已注销的账号";
        String content = switch (message.type()) {
            case MEMBER_JOINED -> memberName + "加入了群聊";
            case OWNER_CHANGED -> memberName + "成为了群主";
            case GROUP_RENAMED -> "群名改为“" + message.content() + "”";
            case GROUP_EDITED -> memberName + message.content();
            default -> message.content();
        };
        return new ChatMessageResponse(message.id(), message.senderUserId(), message.senderNickname(), message.type(),
                content, message.createdAt(), attachment, message.senderAvatar(), message.senderDeletedAt(), replyTo, message.deleted(),
                message.editSequence(), message.editedAt(), message.sequenceNumber(), message.changeSequence());
    }
}
