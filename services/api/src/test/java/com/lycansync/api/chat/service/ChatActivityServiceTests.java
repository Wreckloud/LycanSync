package com.lycansync.api.chat.service;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.dto.ChatGroupActivityResponse;
import com.lycansync.api.chat.event.ChatMessageCreatedEvent;
import com.lycansync.api.chat.mapper.ChatMapper;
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
            new ChatGroupActivityResponse(firstGroup, 3, 0L, null, null, null, null),
            new ChatGroupActivityResponse(otherGroup, 7, 0L, null, null, null, null));
    private final List<ChatGroupActivityResponse> incoming = List.of(
            baseline.get(0), new ChatGroupActivityResponse(otherGroup, 9, 2L, null, null, null, null));

    @Test
    void unsupportedServerRejectsSnapshotRequestsAndReadWrites() {
        var single = new ChatActivityService(mapper, events, false);
        assertThatThrownBy(() -> single.await(userId, clientId, 1, null, true)).hasMessageContaining("未开启");
        var user = new AuthenticatedUser(userId, "读者", false);
        assertThatThrownBy(() -> single.confirmRead(user, firstGroup, UUID.randomUUID(), UUID.randomUUID()))
                .hasMessageContaining("未开启");
    }

    @Test
    void initialRequestReturnsTheBaselineAndOneWaiterCanReceiveAnotherGroupsMessages() {
        when(mapper.findGroupActivity(userId, null)).thenReturn(baseline);
        assertThat(service.await(userId, clientId, 1, null, false).getResult()).isEqualTo(baseline);
        when(mapper.findGroupActivity(userId, cursors)).thenReturn(baseline, baseline, incoming);
        var pending = service.await(userId, clientId, 2, cursors, false);
        service.messageCreated(new ChatMessageCreatedEvent(UUID.randomUUID()));
        assertThat(pending.getResult()).isNull();
        service.messageCreated(new ChatMessageCreatedEvent(otherGroup));
        assertThat(pending.getResult()).isEqualTo(incoming);
    }

    @Test
    void committedMessageDuringWaiterRegistrationIsReturned() {
        when(mapper.findGroupActivity(userId, cursors)).thenReturn(baseline, incoming);
        assertThat(service.await(userId, clientId, 1, cursors, false).getResult()).isEqualTo(incoming);
    }

    @Test
    void leavingGroupDropsItFromTheSnapshotAndSupersededWaitersDoNotConsumeTheNextChange() {
        when(mapper.findGroupActivity(userId, cursors)).thenReturn(baseline);
        var previous = service.await(userId, clientId, 1, cursors, false);
        var pending = service.await(userId, clientId, 2, cursors, false);
        assertThat(previous.getResult()).isEqualTo(baseline);
        var remaining = baseline.subList(0, 1);
        when(mapper.findGroupActivity(userId, cursors)).thenReturn(remaining);
        service.groupChanged(new GroupChangedEvent(otherGroup, false));
        assertThat(pending.getResult()).isEqualTo(remaining);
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
        assertThat(query.getParameterMappings()).hasSize(6);
        assertThat(query.getSql()).contains("m.deletion_sequence IS NULL", "membership.user_id", "g.suspended_at IS NULL");
    }
}
