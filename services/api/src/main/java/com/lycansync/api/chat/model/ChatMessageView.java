package com.lycansync.api.chat.model;

import java.time.Instant;
import java.util.UUID;
import org.apache.ibatis.annotations.AutomapConstructor;

/**
 * 群聊列表的消息查询投影。
 *
 * @author Wreckloud
 * @since 2026-09-14
 */
public record ChatMessageView(UUID id, UUID senderUserId, String senderNickname, ChatMessageType type,
                              String content, Instant createdAt, UUID attachmentId, String attachmentContentType,
                              Integer attachmentWidth, Integer attachmentHeight, Long attachmentByteSize,
                              String attachmentFileName, String senderAvatar, Instant senderDeletedAt, String transferStatus,
                              UUID replyToMessageId, boolean deleted, Long editSequence, Instant editedAt,
                              Long sequenceNumber, Long changeSequence) {
    @AutomapConstructor
    public ChatMessageView { }
    public ChatMessageView(UUID id, UUID senderUserId, String senderNickname, ChatMessageType type,
                              String content, Instant createdAt, UUID attachmentId, String attachmentContentType,
                              Integer attachmentWidth, Integer attachmentHeight, Long attachmentByteSize,
                              String attachmentFileName, String senderAvatar, Instant senderDeletedAt, String transferStatus,
                              UUID replyToMessageId, boolean deleted, Long editSequence, Instant editedAt) {
        this(id, senderUserId, senderNickname, type, content, createdAt, attachmentId, attachmentContentType,
                attachmentWidth, attachmentHeight, attachmentByteSize, attachmentFileName, senderAvatar, senderDeletedAt,
                transferStatus, replyToMessageId, deleted, editSequence, editedAt, null, null);
    }
    public ChatMessageView(UUID id, UUID senderUserId, String senderNickname, ChatMessageType type,
                              String content, Instant createdAt, UUID attachmentId, String attachmentContentType,
                              Integer attachmentWidth, Integer attachmentHeight, Long attachmentByteSize,
                              String attachmentFileName, String senderAvatar, Instant senderDeletedAt, String transferStatus,
                              UUID replyToMessageId, boolean deleted) {
        this(id, senderUserId, senderNickname, type, content, createdAt, attachmentId, attachmentContentType,
                attachmentWidth, attachmentHeight, attachmentByteSize, attachmentFileName, senderAvatar, senderDeletedAt,
                transferStatus, replyToMessageId, deleted, null, null);
    }
    public ChatMessageView(UUID id, UUID senderUserId, String senderNickname, ChatMessageType type,
                           String content, Instant createdAt, UUID attachmentId, String attachmentContentType,
                           Integer attachmentWidth, Integer attachmentHeight, Long attachmentByteSize, String attachmentFileName) {
        this(id, senderUserId, senderNickname, type, content, createdAt, attachmentId, attachmentContentType,
                attachmentWidth, attachmentHeight, attachmentByteSize, attachmentFileName, "", null, null, null, false);
    }
}
