package com.lycansync.api.group.service;

import com.lycansync.api.group.dto.GroupPresenceChangeResponse;
import com.lycansync.api.group.event.GroupChangedEvent;
import com.lycansync.api.group.event.GroupDetailsChangedEvent;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.presence.event.PresenceChangedEvent;
import org.apache.ibatis.builder.xml.XMLMapperBuilder;
import org.apache.ibatis.session.Configuration;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.web.context.request.async.DeferredResult;

import java.io.IOException;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class GroupPresenceChangeServiceTests {

    @Test
    void firstSubscriptionAndChangedVersionRequireSnapshotRefresh() {
        UUID userId = UUID.randomUUID();
        UUID groupId = UUID.randomUUID();
        UUID clientId = UUID.randomUUID();
        GroupPresenceChangeService service = service(groupId);

        GroupPresenceChangeResponse first = response(service.await(userId, groupId, clientId, 1, null, null));
        assertThat(first.changed()).isTrue();
        assertThat(first.version()).isZero();

        DeferredResult<GroupPresenceChangeResponse> waiting = service.await(userId, groupId, clientId, 2,
                first.serverInstanceId(), first.version());
        assertThat(waiting.getResult()).isNull();
        service.presenceChanged(new PresenceChangedEvent(Set.of(userId)));
        GroupPresenceChangeResponse changed = response(waiting);
        assertThat(changed.serverInstanceId()).isEqualTo(first.serverInstanceId());
        assertThat(changed.version()).isEqualTo(first.version() + 1);
        assertThat(changed.changed()).isTrue();
    }

    @Test
    void newClientStartsWithAChangedResponseAfterServiceRestart() {
        UUID userId = UUID.randomUUID();
        UUID groupId = UUID.randomUUID();
        UUID clientId = UUID.randomUUID();
        GroupPresenceChangeService previous = service(groupId);
        GroupPresenceChangeResponse cursor = response(previous.await(userId, groupId, clientId, 1, null, null));

        GroupPresenceChangeResponse restarted = response(service(groupId)
                .await(userId, groupId, clientId, 1, cursor.serverInstanceId(), cursor.version()));

        assertThat(restarted.serverInstanceId()).isNotEqualTo(cursor.serverInstanceId());
        assertThat(restarted.changed()).isTrue();
    }

    @Test
    void aNewRequestReplacesThePreviousWaitWithoutWaitingForItsTimeout() {
        UUID userId = UUID.randomUUID();
        UUID groupId = UUID.randomUUID();
        UUID clientId = UUID.randomUUID();
        GroupPresenceChangeService service = service(groupId);
        GroupPresenceChangeResponse cursor = response(service.await(userId, groupId, clientId, 1, null, null));

        DeferredResult<GroupPresenceChangeResponse> previous = service.await(userId, groupId, clientId, 2,
                cursor.serverInstanceId(), cursor.version());
        DeferredResult<GroupPresenceChangeResponse> replacement = service.await(userId, groupId, clientId, 3,
                cursor.serverInstanceId(), cursor.version());

        assertThat(response(previous).changed()).isTrue();
        assertThat(replacement.getResult()).isNull();
        service.presenceChanged(new PresenceChangedEvent(Set.of(userId)));
        assertThat(response(replacement).version()).isEqualTo(1);
    }

    private static GroupPresenceChangeResponse response(DeferredResult<GroupPresenceChangeResponse> result) {
        return (GroupPresenceChangeResponse) result.getResult();
    }

    private static GroupPresenceChangeService service(UUID groupId) {
        GroupMapper mapper = mock(GroupMapper.class);
        when(mapper.findGroupIdsByMember(any())).thenReturn(List.of(groupId.toString()));
        return new GroupPresenceChangeService(mapper);
    }

    @Test
    void onlyGroupsContainingChangedUsersAreWokenOnce() {
        UUID groupId = UUID.randomUUID();
        UUID otherGroup = UUID.randomUUID();
        UUID userId = UUID.randomUUID();
        GroupMapper mapper = mock(GroupMapper.class);
        when(mapper.findDistinctGroupIdsByMembers(any())).thenReturn(List.of(groupId.toString()));
        GroupPresenceChangeService service = new GroupPresenceChangeService(mapper);
        GroupPresenceChangeResponse cursor = response(service.await(userId, groupId, UUID.randomUUID(), 1, null, null));
        GroupPresenceChangeResponse other = response(service.await(userId, otherGroup, UUID.randomUUID(), 1, null, null));
        var waiting = service.await(userId, groupId, UUID.randomUUID(), 2, cursor.serverInstanceId(), cursor.version());
        var unrelated = service.await(userId, otherGroup, UUID.randomUUID(), 2, other.serverInstanceId(), other.version());
        Set<UUID> changed = new HashSet<>();
        while (changed.size() < 100) changed.add(UUID.randomUUID());
        service.presenceChanged(new PresenceChangedEvent(changed));
        verify(mapper).findDistinctGroupIdsByMembers(List.copyOf(changed));
        verifyNoMoreInteractions(mapper);
        assertThat(response(waiting).version()).isEqualTo(1);
        assertThat(unrelated.getResult()).isNull();
    }

    @Test
    void mapperBindsEveryChangedMemberInOneQuery() throws IOException {
        var configuration = new Configuration();
        var resource = "mapper/group/GroupMapper.xml";
        try (var input = new ClassPathResource(resource).getInputStream()) {
            new XMLMapperBuilder(input, configuration, resource, configuration.getSqlFragments()).parse();
        }
        var statement = configuration.getMappedStatement(GroupMapper.class.getName() + ".findDistinctGroupIdsByMembers");
        var query = statement.getBoundSql(Map.of("userIds", List.of(UUID.randomUUID(), UUID.randomUUID())));
        assertThat(query.getParameterMappings()).hasSize(2);
        assertThat(query.getSql()).contains("SELECT DISTINCT group_id", "WHERE user_id IN");
    }

    @Test
    void shouldPublishOnceWhenTheSameGroupAppearsInTwoBatches() {
        UUID groupId = UUID.randomUUID();
        UUID userId = UUID.randomUUID();
        GroupMapper mapper = mock(GroupMapper.class);
        when(mapper.findDistinctGroupIdsByMembers(any())).thenReturn(List.of(groupId.toString()));
        var service = new GroupPresenceChangeService(mapper);
        var first = response(service.await(userId, groupId, UUID.randomUUID(), 1, null, null));
        Set<UUID> changed = new HashSet<>();
        while (changed.size() < 501) changed.add(UUID.randomUUID());
        service.presenceChanged(new PresenceChangedEvent(changed));
        List<UUID> members = List.copyOf(changed);
        verify(mapper).findDistinctGroupIdsByMembers(members.subList(0, 500));
        verify(mapper).findDistinctGroupIdsByMembers(members.subList(500, 501));
        verifyNoMoreInteractions(mapper);
        var latest = response(service.await(userId, groupId, UUID.randomUUID(), 2, null, null));
        assertThat(latest.version()).isEqualTo(first.version() + 1);
    }

    @Test
    void presenceChangesDoNotInvalidateMemberDetailsButProfileOrMembershipChangesDo() {
        UUID groupId = UUID.randomUUID();
        UUID userId = UUID.randomUUID();
        GroupPresenceChangeService service = service(groupId);
        var cursor = response(service.await(userId, groupId, UUID.randomUUID(), 1, null, null));
        service.presenceChanged(new PresenceChangedEvent(Set.of(userId)));
        var presence = response(service.await(userId, groupId, UUID.randomUUID(), 2, null, null));
        assertThat(presence.detailVersion()).isEqualTo(cursor.detailVersion());
        service.groupChanged(new GroupChangedEvent(groupId, false));
        var details = response(service.await(userId, groupId, UUID.randomUUID(), 3, null, null));
        assertThat(details.detailVersion()).isEqualTo(presence.detailVersion() + 1);
        var waiting = service.await(userId, groupId, UUID.randomUUID(), 4, details.serverInstanceId(), details.version());
        service.groupDetailsChanged(new GroupDetailsChangedEvent(groupId));
        assertThat(response(waiting).detailVersion()).isEqualTo(details.detailVersion() + 1);
    }
}
