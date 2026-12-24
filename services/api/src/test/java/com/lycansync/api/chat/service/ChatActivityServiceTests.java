package com.lycansync.api.chat.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.dto.ChatGroupActivityResponse;
import com.lycansync.api.chat.event.ChatMessageCreatedEvent;
import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.chat.model.ChatMessageType;
import com.lycansync.api.chat.model.ChatNotificationMode;
import com.lycansync.api.group.event.GroupChangedEvent;
import org.apache.ibatis.builder.xml.XMLMapperBuilder;
import org.apache.ibatis.session.Configuration;
import org.junit.jupiter.api.Test;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.core.io.ClassPathResource;

import java.io.IOException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * 多群提醒的基线、提交交错和成员资格校验回归。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
class ChatActivityServiceTests {
    private final ChatMapper mapper = mock(ChatMapper.class);
    private final ApplicationEventPublisher events = mock(ApplicationEventPublisher.class);
    private final ChatActivityService service = new ChatActivityService(mapper, events, true);
    private final UUID userId = UUID.randomUUID();
    private final UUID clientId = UUID.randomUUID();
    private final UUID firstGroup = UUID.randomUUID();
    private final UUID otherGroup = UUID.randomUUID();
    private final Map<UUID, Long> cursors = Map.of(firstGroup, 3L, otherGroup, 7L);
    private final List<ChatGroupActivityResponse> baseline = List.of(
            delta(firstGroup, 3, 0), delta(otherGroup, 7, 0));
    private final List<ChatGroupActivityResponse> incoming = List.of(
            baseline.get(0), delta(otherGroup, 9, 2));

    private ChatGroupActivityResponse delta(UUID groupId, long cursor, long count) {
        return new ChatGroupActivityResponse(groupId, cursor, count, null, null, null, null,
                new ChatGroupActivityResponse.Notifications(userId, ChatNotificationMode.ALL), null, null, null);
    }

    @Test
    void unsupportedServerRejectsSnapshotRequestsAndReadWrites() {
        var single = new ChatActivityService(mapper, events, false);
        assertThatThrownBy(() -> single.await(userId, clientId, 1, null, true, null)).hasMessageContaining("未开启");
        var user = new AuthenticatedUser(userId, "读者", false);
        assertThatThrownBy(() -> single.confirmRead(user, firstGroup, UUID.randomUUID(), UUID.randomUUID()))
                .hasMessageContaining("未开启");
    }

    @Test
    void initialRequestReturnsTheBaselineAndOneWaiterCanReceiveAnotherGroupsMessages() {
        when(mapper.findGroupActivity(userId, null, null)).thenReturn(baseline);
        assertThat(service.await(userId, clientId, 1, null, false, "session").getResult()).isEqualTo(baseline);
        when(mapper.findGroupActivity(userId, cursors, null)).thenReturn(baseline, baseline, incoming);
        var pending = service.await(userId, clientId, 2, cursors, false, null);
        service.messageCreated(new ChatMessageCreatedEvent(UUID.randomUUID()));
        assertThat(pending.getResult()).isNull();
        service.messageCreated(new ChatMessageCreatedEvent(otherGroup));
        assertThat(pending.getResult()).isEqualTo(incoming);
    }

    @Test
    void committedMessageDuringWaiterRegistrationIsReturned() {
        when(mapper.findGroupActivity(userId, cursors, null)).thenReturn(baseline, incoming);
        assertThat(service.await(userId, clientId, 1, cursors, false, null).getResult()).isEqualTo(incoming);
    }

    @Test
    void leavingGroupDropsItFromTheSnapshotAndSupersededWaitersDoNotConsumeTheNextChange() {
        when(mapper.findGroupActivity(userId, cursors, null)).thenReturn(baseline);
        var previous = service.await(userId, clientId, 1, cursors, false, null);
        var pending = service.await(userId, clientId, 2, cursors, false, null);
        assertThat(previous.getResult()).isEqualTo(baseline);
        var remaining = baseline.subList(0, 1);
        when(mapper.findGroupActivity(userId, cursors, null)).thenReturn(remaining);
        service.groupChanged(new GroupChangedEvent(otherGroup, false));
        assertThat(pending.getResult()).isEqualTo(remaining);
    }

    @Test
    void notificationPreviewIsOptionalAndDoesNotSplitEmojiOrExposeMapperFields() {
        var json = new ObjectMapper();
        assertThat(json.valueToTree(baseline.get(0)).has("preview")).isFalse();
        var messageId = UUID.randomUUID();
        var response = new ChatGroupActivityResponse(firstGroup, 5, null, UUID.randomUUID(), 1L, 5L,
                messageId.toString(), UUID.randomUUID(), ChatNotificationMode.ALL, null, null, messageId, "小狼", ChatMessageType.TEXT, "🐺".repeat(121), null);
        var body = json.valueToTree(response);
        assertThat(body.has("unreadIds")).isFalse();
        assertThat(body.path("preview").path("content").asText()).isEqualTo("🐺".repeat(119) + "…");
        assertThat(body.path("preview").path("messageId").asText()).isEqualTo(messageId.toString());
        assertThat(body.path("preview").has("fileName")).isFalse();
    }

    @Test
    void mapperBindsEveryGroupAndSequenceInOneStatement() throws IOException {
        var configuration = new Configuration();
        var resource = "mapper/chat/ChatMapper.xml";
        try (var input = new ClassPathResource(resource).getInputStream()) {
            new XMLMapperBuilder(input, configuration, resource, configuration.getSqlFragments()).parse();
        }
        var statement = configuration.getMappedStatement(ChatMapper.class.getName() + ".findGroupActivity");
        var parameters = new HashMap<String, Object>();
        parameters.put("userId", userId);
        assertThat(statement.getBoundSql(parameters).getSql()).doesNotContain("VALUES");
        parameters.put("cursors", cursors);
        var query = statement.getBoundSql(parameters);
        assertThat(query.getParameterMappings()).hasSize(5);
        assertThat(query.getSql()).contains("m.deletion_sequence IS NULL", "membership.user_id", "g.suspended_at IS NULL");
        assertThat(query.getSql()).doesNotContain("preview.content");
        parameters.put("previewSessionHash", "session");
        for (String method : List.of("findGroupActivity", "findUnreadActivity")) {
            var preview = configuration.getMappedStatement(ChatMapper.class.getName() + "." + method).getBoundSql(parameters);
            assertThat(preview.getSql()).contains("preview.content", "session.token_hash", "session.expires_at",
                    "unread.latest", "m.sender_user_id != membership.user_id", "chat_file_delivery");
        }
    }
}
