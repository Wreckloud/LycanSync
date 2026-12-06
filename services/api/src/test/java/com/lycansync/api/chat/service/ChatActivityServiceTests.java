package com.lycansync.api.chat.service;

import com.lycansync.api.chat.dto.ChatGroupActivityResponse;
import com.lycansync.api.chat.event.ChatMessageCreatedEvent;
import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.group.event.GroupChangedEvent;
import org.apache.ibatis.builder.xml.XMLMapperBuilder;
import org.apache.ibatis.session.Configuration;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;

import java.io.IOException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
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
    private final ChatActivityService service = new ChatActivityService(mapper);
    private final UUID userId = UUID.randomUUID();
    private final UUID clientId = UUID.randomUUID();
    private final UUID firstGroup = UUID.randomUUID();
    private final UUID otherGroup = UUID.randomUUID();
    private final Map<UUID, Long> cursors = Map.of(firstGroup, 3L, otherGroup, 7L);
    private final List<ChatGroupActivityResponse> baseline = List.of(
            new ChatGroupActivityResponse(firstGroup, 3, 0), new ChatGroupActivityResponse(otherGroup, 7, 0));
    private final List<ChatGroupActivityResponse> incoming = List.of(
            new ChatGroupActivityResponse(firstGroup, 3, 0), new ChatGroupActivityResponse(otherGroup, 9, 2));

    @Test
    void initialRequestReturnsTheBaselineAndOneWaiterCanReceiveAnotherGroupsMessages() {
        when(mapper.findGroupActivity(userId, null)).thenReturn(baseline);
        assertThat(service.await(userId, clientId, 1, null).getResult()).isEqualTo(baseline);
        when(mapper.findGroupActivity(userId, cursors)).thenReturn(baseline, baseline, incoming);
        var pending = service.await(userId, clientId, 2, cursors);
        service.messageCreated(new ChatMessageCreatedEvent(UUID.randomUUID()));
        assertThat(pending.getResult()).isNull();
        service.messageCreated(new ChatMessageCreatedEvent(otherGroup));
        assertThat(pending.getResult()).isEqualTo(incoming);
    }

    @Test
    void committedMessageDuringWaiterRegistrationIsReturned() {
        when(mapper.findGroupActivity(userId, cursors)).thenReturn(baseline, incoming);
        assertThat(service.await(userId, clientId, 1, cursors).getResult()).isEqualTo(incoming);
    }

    @Test
    void leavingGroupDropsItFromTheSnapshotAndSupersededWaitersDoNotConsumeTheNextChange() {
        when(mapper.findGroupActivity(userId, cursors)).thenReturn(baseline);
        var previous = service.await(userId, clientId, 1, cursors);
        var pending = service.await(userId, clientId, 2, cursors);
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
