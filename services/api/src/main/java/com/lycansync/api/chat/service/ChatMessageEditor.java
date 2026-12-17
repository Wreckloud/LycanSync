package com.lycansync.api.chat.service;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.event.ChatMessageEditedEvent;
import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.chat.model.ChatMessageType;
import com.lycansync.api.chat.model.ChatMessageView;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.group.service.GroupService;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import java.time.Clock;
import java.util.List;
import java.util.Objects;
import java.util.UUID;

/**
 * 在正文或附件提交的同一事务中核对原消息，并更新原位置的内容。
 *
 * @author Wreckloud
 * @since 2026-12-16
 */
@Service
public class ChatMessageEditor {
    private final ChatMapper mapper;
    private final GroupService groupService;
    private final Clock systemClock;
    private final ApplicationEventPublisher events;

    public ChatMessageEditor(ChatMapper mapper, GroupService groupService, Clock systemClock, ApplicationEventPublisher events) {
        this.mapper = mapper;
        this.groupService = groupService;
        this.systemClock = systemClock;
        this.events = events;
    }

    // 文件替换在上传提交事务内调用。未指定新类型表示仅改正文，原附件和引用保持不变。
    @Transactional(propagation = Propagation.MANDATORY)
    public void updateMessage(UUID groupId, UUID messageId, AuthenticatedUser user, long version,
                              String text, ChatMessageType replacement) {
        if (mapper.lockGroupForMessageSend(groupId) == null) {
            throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在");
        }
        groupService.lockChatWriteAccess(groupId, user);
        ChatMessageView original = mapper.findMessage(groupId, messageId);
        if (original == null || !original.senderUserId().equals(user.id()) || original.deleted()
                || original.transferStatus() != null || !List.of(ChatMessageType.TEXT, ChatMessageType.IMAGE,
                ChatMessageType.FILE).contains(original.type())) {
            throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.CHAT_MESSAGE_NOT_FOUND, "消息不存在或无法修改。");
        }
        if (version != Objects.requireNonNullElse(original.editSequence(), 0L)) {
            throw new GroupException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST, "这条消息已在其他设备修改，请取消后重新修改。");
        }
        ChatMessageType type = replacement == null ? original.type() : replacement;
        if (type == ChatMessageType.TEXT && text.isBlank()) {
            throw new GroupException(HttpStatus.BAD_REQUEST, ApiErrorCode.INVALID_REQUEST, "消息不能为空。");
        }
        boolean attachmentChanged = replacement != null && (type != ChatMessageType.TEXT || original.type() != type);
        if (!attachmentChanged && text.equals(original.content())) return;
        if (replacement != null && original.type() == ChatMessageType.IMAGE) mapper.deleteImageAttachment(messageId);
        UUID removedFile = null;
        if (replacement != null && original.type() == ChatMessageType.FILE) {
            String storageId = mapper.deleteFileAttachment(messageId);
            if (storageId != null) removedFile = UUID.fromString(storageId);
        }
        long sequence = mapper.allocateMessageSequence(groupId);
        if (mapper.editMessage(groupId, messageId, user.id(), version, text, type.name(), sequence, systemClock.instant()) != 1) {
            throw new GroupException(HttpStatus.CONFLICT, ApiErrorCode.CHAT_MESSAGE_NOT_FOUND, "消息已不可用。");
        }
        events.publishEvent(new ChatMessageEditedEvent(groupId, removedFile));
    }
}
