package com.lycansync.api.chat.service;

import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.chat.model.ChatMessage;
import com.lycansync.api.chat.model.ChatMessageType;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.exception.GroupException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.util.UUID;

/**
 * 在群组变更的同一事务中保存群聊系统记录。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
@Service
@Transactional(propagation = Propagation.MANDATORY)
public class ChatSystemNoticeService {
    private final ChatMapper mapper;

    public ChatSystemNoticeService(ChatMapper mapper) {
        this.mapper = mapper;
    }

    public void memberJoined(UUID groupId, UUID memberId, Instant now) {
        append(groupId, memberId, ChatMessageType.MEMBER_JOINED, "", now);
    }

    public void ownerChanged(UUID groupId, UUID ownerId, Instant now) {
        append(groupId, ownerId, ChatMessageType.OWNER_CHANGED, "", now);
    }

    public void groupProfileChanged(UUID groupId, UUID userId, String changes, Instant now) {
        append(groupId, userId, ChatMessageType.GROUP_EDITED, changes, now);
    }

    private void append(UUID groupId, UUID userId, ChatMessageType type, String content, Instant now) {
        Long sequence = mapper.allocateMessageSequence(groupId);
        if (sequence == null) throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在");
        // 沿用群组变更事件，提交后同时唤醒群资料和群聊的等待读取。
        mapper.insertMessage(new ChatMessage(UUID.randomUUID(), groupId, userId, type, content, now, sequence, null));
    }
}
