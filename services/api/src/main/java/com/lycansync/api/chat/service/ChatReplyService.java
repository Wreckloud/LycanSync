package com.lycansync.api.chat.service;

import com.lycansync.api.chat.dto.ChatMessageResponse;
import com.lycansync.api.chat.dto.ChatReplyResponse;
import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.chat.model.ChatMessageView;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.exception.GroupException;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.function.Function;
import java.util.stream.Collectors;

/**
 * 校验同群的回复目标，并批量读取当前可展示的原消息摘要。
 *
 * @author Wreckloud
 * @since 2026-12-04
 */
@Service
public class ChatReplyService {
    private final ChatMapper mapper;

    public ChatReplyService(ChatMapper mapper) {
        this.mapper = mapper;
    }

    public ChatReplyResponse requireTarget(UUID groupId, UUID id) {
        if (id == null) return null;
        return mapper.findReplyTargets(groupId, List.of(id)).stream().findFirst()
                .orElseThrow(() -> new GroupException(HttpStatus.BAD_REQUEST, ApiErrorCode.INVALID_REQUEST, "原消息不可回复"));
    }

    public ChatMessageResponse response(UUID groupId, ChatMessageView message) {
        return responses(groupId, List.of(message)).get(0);
    }

    public List<ChatMessageResponse> responses(UUID groupId, List<ChatMessageView> messages) {
        List<UUID> targetIds = messages.stream().map(ChatMessageView::replyToMessageId).filter(Objects::nonNull).distinct().toList();
        Map<UUID, ChatReplyResponse> targets = targetIds.isEmpty() ? Map.of() : mapper.findReplyTargets(groupId, targetIds)
                .stream().collect(Collectors.toMap(ChatReplyResponse::id, Function.identity()));
        return messages.stream().map(message -> {
            UUID id = message.replyToMessageId();
            ChatReplyResponse target = id == null ? null : targets.get(id);
            if (id != null && target == null) target = new ChatReplyResponse(id, false, null, null, null, null);
            return ChatMessageResponse.from(message, target);
        }).toList();
    }
}
