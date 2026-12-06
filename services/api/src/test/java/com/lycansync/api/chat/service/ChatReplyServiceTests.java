package com.lycansync.api.chat.service;

import com.lycansync.api.chat.dto.ChatReplyResponse;
import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.chat.model.ChatMessageType;
import com.lycansync.api.chat.model.ChatMessageView;
import com.lycansync.api.group.exception.GroupException;
import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ChatReplyServiceTests {
    @Test
    void shouldFetchOneBatchAndKeepUnavailableReferences() {
        var mapper = mock(ChatMapper.class);
        var replies = new ChatReplyService(mapper);
        UUID group = UUID.randomUUID();
        UUID original = UUID.randomUUID();
        UUID missing = UUID.randomUUID();
        var target = new ChatReplyResponse(original, true, "队友", ChatMessageType.TEXT, "原文", null);
        when(mapper.findReplyTargets(group, List.of(original, missing))).thenReturn(List.of(target));
        var page = replies.responses(group, List.of(message(original), message(original), message(missing), message(null)));

        verify(mapper).findReplyTargets(group, List.of(original, missing));
        assertThat(page.get(0).replyTo()).isEqualTo(target);
        assertThat(page.get(1).replyTo()).isEqualTo(target);
        assertThat(page.get(2).replyTo()).isEqualTo(new ChatReplyResponse(missing, false, null, null, null, null));
        assertThat(page.get(3).replyTo()).isNull();
        when(mapper.findReplyTargets(group, List.of(missing))).thenReturn(List.of());
        assertThatThrownBy(() -> replies.requireTarget(group, missing)).isInstanceOf(GroupException.class)
                .hasMessage("原消息不可回复");
    }

    private ChatMessageView message(UUID replyTo) {
        return new ChatMessageView(UUID.randomUUID(), UUID.randomUUID(), "发送者", ChatMessageType.TEXT, "收到", Instant.EPOCH,
                null, null, null, null, null, null, "", null, null, replyTo, false);
    }
}
