package com.lycansync.api.group;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.dto.LocalRegistrationRequest;
import com.lycansync.api.auth.mapper.AccessLinkMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AccountLifecycleService;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.auth.service.LocalAuthService;
import com.lycansync.api.common.image.AvatarImageProcessor;
import com.lycansync.api.group.dto.CreateGroupRequest;
import com.lycansync.api.group.dto.UpdateGroupRequest;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.group.service.GroupService;
import com.lycansync.api.presence.dto.PresenceHeartbeatRequest;
import com.lycansync.api.presence.mapper.PresenceMapper;
import com.lycansync.api.presence.model.UserActivityType;
import com.lycansync.api.presence.model.UserPresenceStatus;
import com.lycansync.api.presence.service.PresenceService;
import com.lycansync.api.rtc.mapper.VoiceSessionMapper;
import com.lycansync.api.rtc.service.LocalRtcRoomSummaryService;
import io.livekit.server.RoomServiceClient;
import livekit.LivekitModels.Room;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.transaction.support.TransactionTemplate;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockingDetails;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.mockito.ArgumentMatchers.anyList;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.request;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 使用隔离 PostgreSQL 验证私密群成员资格、群主权限和邀请码。
 *
 * @author Wreckloud
 * @since 2026-09-10
 */
@Testcontainers
@SpringBootTest
@AutoConfigureMockMvc
// 容器随测试类关闭，上下文也应结束，避免旧定时任务继续访问已销毁的数据库。
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class GroupApplicationIT {

    private static final String PASSWORD = "group-test-password";
    private static final String AVATAR = "data:image/png;base64,"
            + "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    @Container
    static final PostgreSQLContainer<?> POSTGRES = new PostgreSQLContainer<>("postgres:18.6-bookworm");

    @DynamicPropertySource
    static void database(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
        registry.add("spring.flyway.url", POSTGRES::getJdbcUrl);
        registry.add("spring.flyway.user", POSTGRES::getUsername);
        registry.add("spring.flyway.password", POSTGRES::getPassword);
    }

    @Autowired
    private LocalAuthService localAuth;

    @Autowired
    private GroupService groupService;

    @MockitoSpyBean
    private GroupMapper groupMapper;

    @Autowired
    private PresenceService presenceService;

    @Autowired
    private AuthService authService;

    @Autowired
    private PresenceMapper presenceMapper;

    @Autowired
    private JdbcClient jdbc;

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private TransactionTemplate transactions;

    @Autowired
    private AccessLinkMapper accessLinks;

    @Autowired
    private AccountLifecycleService accounts;

    @BeforeEach
    void resetDatabase() {
        jdbc.sql("TRUNCATE diagnostic_automatic_upload, diagnostic_report, rtc_voice_time, system_state, auth_qq_identity, auth_access_link, user_presence, chat_attachment, chat_file_delivery, chat_file_attachment, chat_file_upload_reservation, chat_message_reedit, chat_priority_seen, chat_message, group_member, chat_group, auth_session, auth_local_credential, app_user").update();
        jdbc.sql("INSERT INTO system_state(id) VALUES (1)").update();
    }

    @Test
    void profileChangesRespectIndependentPermissionsAndOnlyAnnounceChangedFields() throws Exception {
        var owner = authService.authenticate(localAuth.register(new LocalRegistrationRequest("ProfileOwner", PASSWORD)).sessionToken());
        String token = localAuth.register(new LocalRegistrationRequest("ProfilePeer", PASSWORD)).sessionToken();
        var member = authService.authenticate(token);
        var group = groupService.createGroup(owner, new CreateGroupRequest("原名", "原描述", AVATAR));
        assertThat(group.membersCanEditProfile()).isTrue();
        assertThat(group.membersCanInvite()).isFalse();
        UUID id = group.id();
        groupService.addMember(id, owner, member.id());
        String path = "/api/groups/" + id;
        String header = "Bearer " + token;
        mvc.perform(put(path + "/member-profile-editing").header(HttpHeaders.AUTHORIZATION, header)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"membersCanEditProfile\":false}"))
                .andExpect(status().isForbidden());
        mvc.perform(put(path).header(HttpHeaders.AUTHORIZATION, header)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"name\":\" 新名 \"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.name").value("新名"))
                .andExpect(jsonPath("$.description").value("原描述")).andExpect(jsonPath("$.avatar").value(group.avatar()));
        groupService.setMemberInvitations(id, owner, true);
        String code = groupService.inviteCode(id, member, false);
        assertThat(groupService.setMemberProfileEditing(id, owner, false).membersCanInvite()).isTrue();
        assertThat(groupService.inviteCode(id, member, false)).isEqualTo(code);
        assertThatThrownBy(() -> groupService.inviteCode(id, member, true)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> groupService.findCandidates(id, member, "", 0)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> groupService.addMember(id, member, owner.id())).isInstanceOf(GroupException.class);
        mvc.perform(put(path).header(HttpHeaders.AUTHORIZATION, header)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"description\":\"越权\"}"))
                .andExpect(status().isForbidden());
        groupService.setMemberProfileEditing(id, owner, true);
        assertThat(groupService.setMemberInvitations(id, owner, false).membersCanEditProfile()).isTrue();
        assertThat(groupService.inviteCode(id, owner, false)).isNotEqualTo(code);
        for (int i = 0; i < 2; i++) {
            mvc.perform(put(path).header(HttpHeaders.AUTHORIZATION, header)
                            .contentType(MediaType.APPLICATION_JSON).content("{\"description\":\"\",\"avatar\":\"\"}"))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.name").value("新名"))
                    .andExpect(jsonPath("$.description").value("")).andExpect(jsonPath("$.avatar").value(""));
        }
        mvc.perform(get(path + "/messages").header(HttpHeaders.AUTHORIZATION, header))
                .andExpect(jsonPath("$.messages.length()").value(3))
                .andExpect(jsonPath("$.messages[1].content").value("ProfilePeer将群名改为“新名”"))
                .andExpect(jsonPath("$.messages[2].content").value("ProfilePeer移除了群头像，清空了群描述"));
        groupService.updateGroup(id, owner, new UpdateGroupRequest(null, "先保存", null));
        assertThat(groupService.updateGroup(id, member, new UpdateGroupRequest(null, "最后保存", AVATAR)).description())
                .isEqualTo("最后保存");
        mvc.perform(get(path + "/messages").header(HttpHeaders.AUTHORIZATION, header))
                .andExpect(jsonPath("$.messages[4].content").value("ProfilePeer更换了群头像，修改了群描述"));
        jdbc.sql("UPDATE chat_group SET suspended_at = now(), suspension_reason = 'MODERATION' WHERE id = ?").param(id).update();
        mvc.perform(put(path).header(HttpHeaders.AUTHORIZATION, header)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"name\":\"停用时改名\"}"))
                .andExpect(status().isForbidden());
    }

    @Test
    void waitingProfileSaveMergesOtherFieldsAndRechecksPermissionAfterLock() throws Exception {
        var owner = authService.authenticate(localAuth.register(new LocalRegistrationRequest("EditOwner", PASSWORD)).sessionToken());
        var member = authService.authenticate(localAuth.register(new LocalRegistrationRequest("EditPeer", PASSWORD)).sessionToken());
        UUID id = groupService.createGroup(owner, new CreateGroupRequest("原名", "", "")).id();
        groupService.addMember(id, owner, member.id());
        var workers = Executors.newFixedThreadPool(2);
        try {
            for (boolean revoke : List.of(false, true)) {
                var held = new CountDownLatch(1);
                var release = new CountDownLatch(1);
                var attempted = new CountDownLatch(1);
                var pid = new AtomicInteger();
                var first = workers.submit(() -> transactions.executeWithoutResult(status -> {
                    if (revoke) groupService.setMemberProfileEditing(id, owner, false);
                    else groupService.updateGroup(id, owner, new UpdateGroupRequest("并发新名", null, null));
                    held.countDown();
                    awaitRelease(release);
                }));
                assertThat(held.await(5, TimeUnit.SECONDS)).isTrue();
                var second = workers.submit(() -> transactions.execute(status -> {
                    pid.set(jdbc.sql("SELECT pg_backend_pid()").query(Integer.class).single());
                    attempted.countDown();
                    return groupService.updateGroup(id, member, new UpdateGroupRequest(null, revoke ? "越权" : "保留", null));
                }));
                try {
                    assertThat(attempted.await(5, TimeUnit.SECONDS)).isTrue();
                    awaitDatabaseLock(pid.get());
                } finally {
                    release.countDown();
                }
                first.get(5, TimeUnit.SECONDS);
                if (revoke) assertThatThrownBy(() -> second.get(5, TimeUnit.SECONDS)).hasRootCauseInstanceOf(GroupException.class);
                else assertThat(second.get(5, TimeUnit.SECONDS).name()).isEqualTo("并发新名");
            }
            assertThat(groupService.findGroup(id, owner).description()).isEqualTo("保留");
            assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE group_id = ? AND type = 'GROUP_EDITED'")
                    .param(id).query(Integer.class).single()).isEqualTo(2);
        } finally {
            workers.shutdownNow();
            assertThat(workers.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void shouldAllowOtherGroupWritesWhileKeepingAccountChangesExclusive() throws Exception {
        var first = authService.authenticate(localAuth.register(new LocalRegistrationRequest("FirstGroupOwner", PASSWORD)).sessionToken());
        var second = authService.authenticate(localAuth.register(new LocalRegistrationRequest("OtherGroupOwner", PASSWORD)).sessionToken());
        UUID firstGroup = groupService.createGroup(first, new CreateGroupRequest("第一个群", "", "")).id();
        UUID secondGroup = groupService.createGroup(second, new CreateGroupRequest("另一个群", "", "")).id();
        var held = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var accountAttempted = new CountDownLatch(1);
        var accountPid = new AtomicInteger();
        var workers = Executors.newFixedThreadPool(2);
        try {
            var holding = workers.submit(() -> transactions.executeWithoutResult(transaction -> {
                groupMapper.lockAccountState();
                groupMapper.lockOwner(firstGroup);
                held.countDown();
                awaitRelease(release);
            }));
            assertThat(held.await(5, TimeUnit.SECONDS)).isTrue();
            // 别群应能完成；注销/服主变更的排他屏障仍须等待正在进行的群操作。
            var otherGroup = workers.submit(() -> groupService.inviteCode(secondGroup, second, true));
            assertThat(otherGroup.get(5, TimeUnit.SECONDS)).isNotBlank();
            var accountChange = workers.submit(() -> transactions.executeWithoutResult(transaction -> {
                accountPid.set(jdbc.sql("SELECT pg_backend_pid()").query(Integer.class).single());
                accountAttempted.countDown();
                accessLinks.lockInitialization();
            }));
            assertThat(accountAttempted.await(5, TimeUnit.SECONDS)).isTrue();
            awaitDatabaseLock(accountPid.get());
            assertThat(accountChange.isDone()).isFalse();
            release.countDown();
            holding.get(5, TimeUnit.SECONDS);
            accountChange.get(5, TimeUnit.SECONDS);
        } finally {
            release.countDown();
            workers.shutdownNow();
            assertThat(workers.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void shouldAllowConcurrentRtcIssuanceWhileMemberRemovalWaits() throws Exception {
        var owner = authService.authenticate(localAuth.register(new LocalRegistrationRequest("RtcGroupOwner", PASSWORD)).sessionToken());
        var member = authService.authenticate(localAuth.register(new LocalRegistrationRequest("RtcGroupMember", PASSWORD)).sessionToken());
        UUID groupId = groupService.createGroup(owner, new CreateGroupRequest("语音签发测试", "", "")).id();
        groupService.joinByCode(member, groupService.inviteCode(groupId, owner, true));
        var issuing = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var removing = new CountDownLatch(1);
        var removed = new CountDownLatch(1);
        var commitRemoval = new CountDownLatch(1);
        var lateIssuing = new CountDownLatch(1);
        var removalPid = new AtomicInteger();
        var lateIssuancePid = new AtomicInteger();
        var workers = Executors.newFixedThreadPool(2);
        try {
            var first = workers.submit(() -> transactions.executeWithoutResult(transaction -> {
                groupService.lockMemberRoomKey(groupId, owner);
                issuing.countDown();
                awaitRelease(release);
            }));
            assertThat(issuing.await(5, TimeUnit.SECONDS)).isTrue();
            var second = workers.submit(() -> transactions.execute(transaction -> groupService.lockMemberRoomKey(groupId, member)));
            assertThat(second.get(5, TimeUnit.SECONDS)).isNotNull();

            var removal = workers.submit(() -> transactions.executeWithoutResult(transaction -> {
                removalPid.set(jdbc.sql("SELECT pg_backend_pid()").query(Integer.class).single());
                removing.countDown();
                groupService.removeMember(groupId, owner, member.id());
                removed.countDown();
                awaitRelease(commitRemoval);
            }));
            assertThat(removing.await(5, TimeUnit.SECONDS)).isTrue();
            awaitDatabaseLock(removalPid.get());
            release.countDown();
            first.get(5, TimeUnit.SECONDS);
            assertThat(removed.await(5, TimeUnit.SECONDS)).isTrue();
            var lateIssuance = workers.submit(() -> transactions.execute(transaction -> {
                lateIssuancePid.set(jdbc.sql("SELECT pg_backend_pid()").query(Integer.class).single());
                lateIssuing.countDown();
                return groupService.lockMemberRoomKey(groupId, member);
            }));
            assertThat(lateIssuing.await(5, TimeUnit.SECONDS)).isTrue();
            awaitDatabaseLock(lateIssuancePid.get());
            commitRemoval.countDown();
            removal.get(5, TimeUnit.SECONDS);
            assertThatThrownBy(() -> lateIssuance.get(5, TimeUnit.SECONDS)).hasCauseInstanceOf(GroupException.class);
        } finally {
            release.countDown();
            commitRemoval.countDown();
            workers.shutdownNow();
            assertThat(workers.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void shouldRejectGroupCreationAfterAConcurrentAccountClosureCommits() throws Exception {
        localAuth.register(new LocalRegistrationRequest("ServerOwner", PASSWORD));
        var user = authService.authenticate(localAuth.register(new LocalRegistrationRequest("ClosingMember", PASSWORD)).sessionToken());
        var closed = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var createAttempted = new CountDownLatch(1);
        var createPid = new AtomicInteger();
        var workers = Executors.newFixedThreadPool(2);
        try {
            var closing = workers.submit(() -> transactions.executeWithoutResult(transaction -> {
                accounts.closeAccount(user, user.nickname());
                closed.countDown();
                awaitRelease(release);
            }));
            assertThat(closed.await(5, TimeUnit.SECONDS)).isTrue();
            var creating = workers.submit(() -> transactions.execute(transaction -> {
                createPid.set(jdbc.sql("SELECT pg_backend_pid()").query(Integer.class).single());
                createAttempted.countDown();
                return groupService.createGroup(user, new CreateGroupRequest("不能创建", "", ""));
            }));
            assertThat(createAttempted.await(5, TimeUnit.SECONDS)).isTrue();
            awaitDatabaseLock(createPid.get());
            release.countDown();
            closing.get(5, TimeUnit.SECONDS);
            assertThatThrownBy(() -> creating.get(5, TimeUnit.SECONDS)).hasCauseInstanceOf(GroupException.class);
            assertThat(jdbc.sql("SELECT count(*) FROM chat_group WHERE owner_user_id = ?").param(user.id()).query(Long.class).single()).isZero();
        } finally {
            release.countDown();
            workers.shutdownNow();
            assertThat(workers.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        }
    }

    private void awaitRelease(CountDownLatch release) {
        try {
            if (!release.await(10, TimeUnit.SECONDS)) throw new IllegalStateException("并发验证未及时释放事务");
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("并发验证被中断", exception);
        }
    }

    private void awaitDatabaseLock(int pid) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (System.nanoTime() < deadline) {
            if (jdbc.sql("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid = ? AND wait_event_type = 'Lock')")
                    .param(pid).query(Boolean.class).single()) return;
            Thread.sleep(20);
        }
        throw new AssertionError("未观察到预期的数据库锁等待，pid=" + pid);
    }

    @Test
    @SuppressWarnings("unchecked")
    void shouldReadRoomOccupanciesWithOneQueryWithoutLoadingGroupProfiles() throws Exception {
        UUID own = UUID.randomUUID();
        UUID other = UUID.randomUUID();
        UUID empty = UUID.randomUUID();
        for (UUID id : List.of(own, other, empty)) {
            jdbc.sql("INSERT INTO app_user(id,nickname,avatar,administrator,created_at) VALUES (?,'语音查询测试','',false,now())")
                    .param(id).update();
        }
        var groupIds = new ArrayList<UUID>();
        var roomNames = new ArrayList<String>();
        Instant createdAt = Instant.parse("2026-11-16T00:00:00Z");
        for (int index = 0; index < 17; index++) {
            UUID groupId = UUID.randomUUID();
            UUID roomKey = UUID.randomUUID();
            UUID owner = index < 16 && index % 2 == 0 ? own : other;
            jdbc.sql("INSERT INTO chat_group(id,name,description,avatar,owner_user_id,created_at,updated_at,rtc_room_key) VALUES (?,'查询测试','',?,?,?,?,?)")
                    .params(groupId, "x".repeat(64 * 1024), owner,
                            java.sql.Timestamp.from(createdAt.plusSeconds(index)),
                            java.sql.Timestamp.from(createdAt.plusSeconds(index)), roomKey).update();
            jdbc.sql("INSERT INTO group_member(group_id,user_id,joined_at) VALUES (?,?,now())")
                    .params(groupId, owner).update();
            if (index < 16 && !owner.equals(own)) {
                jdbc.sql("INSERT INTO group_member(group_id,user_id,joined_at) VALUES (?,?,now())")
                        .params(groupId, own).update();
            }
            if (index < 16) {
                groupIds.add(groupId);
                roomNames.add("lycan-sync-group-" + roomKey);
            }
        }
        RoomServiceClient rooms = mock(RoomServiceClient.class);
        retrofit2.Call<List<Room>> call = mock(retrofit2.Call.class);
        when(rooms.listRooms(anyList())).thenReturn(call);
        when(call.execute()).thenReturn(retrofit2.Response.success(List.of(
                Room.newBuilder().setName(roomNames.get(0)).setNumParticipants(3).build(),
                Room.newBuilder().setName(roomNames.get(0)).setNumParticipants(2).build(),
                Room.newBuilder().setName("lycan-sync-group-" + UUID.randomUUID()).setNumParticipants(99).build())));
        var summaries = new LocalRtcRoomSummaryService(rooms, groupService, mock(VoiceSessionMapper.class));
        var user = new AuthenticatedUser(own, "语音查询测试", false);

        clearInvocations(groupMapper);
        var occupancies = summaries.getOccupancies(user);
        int queries = mockingDetails(groupMapper).getInvocations().size();
        System.out.println("Room occupancy GroupMapper calls for 16 groups: " + queries);
        assertThat(occupancies).extracting("groupId").containsExactlyElementsOf(groupIds);
        assertThat(occupancies.get(0).participantCount()).isEqualTo(3);
        assertThat(occupancies.subList(1, occupancies.size())).allMatch(item -> item.participantCount() == 0);
        verify(rooms).listRooms(org.mockito.ArgumentMatchers.argThat(names -> names.size() == 16
                && names.containsAll(roomNames)));
        assertThat(queries).isLessThanOrEqualTo(1);

        jdbc.sql("DELETE FROM group_member WHERE group_id = ? AND user_id = ?").params(groupIds.get(0), own).update();
        assertThat(summaries.getOccupancies(user)).extracting("groupId")
                .containsExactlyElementsOf(groupIds.subList(1, groupIds.size()));
        clearInvocations(rooms);
        assertThat(summaries.getOccupancies(new AuthenticatedUser(empty, "无群成员", false))).isEmpty();
        verifyNoInteractions(rooms);
    }

    @Test
    void shouldExposeOnlySignatureToCurrentSameGroupMembers() throws Exception {
        var ownerSession = localAuth.register(new LocalRegistrationRequest("ProfileOwner", PASSWORD));
        var friendSession = localAuth.register(new LocalRegistrationRequest("ProfileFriend", PASSWORD));
        var outsiderSession = localAuth.register(new LocalRegistrationRequest("ProfileOutsider", PASSWORD));
        UUID ownerId = ownerSession.user().id();
        UUID friendId = friendSession.user().id();
        String ownerToken = ownerSession.sessionToken();
        String friendToken = friendSession.sessionToken();
        jdbc.sql("UPDATE app_user SET signature = :signature WHERE id = :id")
                .param("signature", "今晚开黑").param("id", friendId).update();
        var created = mvc.perform(post("/api/groups").header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"name\":\"资料测试\",\"description\":\"\"}"))
                .andExpect(status().isCreated()).andReturn();
        String groupId = objectMapper.readTree(created.getResponse().getContentAsString()).get("id").asText();
        mvc.perform(post("/api/groups/{groupId}/members", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"userId\":\"" + friendId + "\"}"))
                .andExpect(status().isOk());
        String path = "/api/groups/" + groupId + "/members/" + friendId + "/profile";
        var profile = mvc.perform(get(path).header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isOk()).andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andExpect(jsonPath("$.userId").value(friendId.toString()))
                .andExpect(jsonPath("$.signature").value("今晚开黑"))
                .andExpect(jsonPath("$.sharedVoiceSeconds").value(0))
                .andExpect(jsonPath("$.deletedAt").isEmpty()).andReturn();
        var memberProfile = objectMapper.readTree(profile.getResponse().getContentAsString());
        assertThat(memberProfile.size()).isEqualTo(4);
        mvc.perform(get(path)).andExpect(status().isUnauthorized());
        mvc.perform(get(path).header(HttpHeaders.AUTHORIZATION, "Bearer " + outsiderSession.sessionToken()))
                .andExpect(status().isNotFound());
        mvc.perform(get("/api/groups/{groupId}/members/{userId}/profile", groupId, outsiderSession.user().id())
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isNotFound());
        mvc.perform(delete("/api/groups/{groupId}/members/{userId}", groupId, friendId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)).andExpect(status().isNoContent());
        mvc.perform(get(path).header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)).andExpect(status().isNotFound());
        mvc.perform(get("/api/groups/{groupId}/members/{userId}/profile", groupId, ownerId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken)).andExpect(status().isNotFound());
    }

    @Test
    void shouldOnlyShowGroupAfterOwnerAddsMember() throws Exception {
        String ownerToken = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String friendToken = localAuth.register(new LocalRegistrationRequest("Friend", PASSWORD)).sessionToken();

        String response = mvc.perform(post("/api/groups")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"  周末开黑  \",\"description\":\"  周六晚上  \"}"))
                .andExpect(status().isCreated())
                .andExpect(header().string(HttpHeaders.LOCATION,
                        org.hamcrest.Matchers.matchesPattern("/api/groups/[0-9a-f-]+")))
                .andExpect(jsonPath("$.name").value("周末开黑"))
                .andExpect(jsonPath("$.description").value("周六晚上"))
                .andExpect(jsonPath("$.role").value("OWNER"))
                .andExpect(jsonPath("$.memberCount").value(1))
                .andExpect(jsonPath("$.members[0].nickname").value("Owner"))
                .andExpect(jsonPath("$.members[0].role").value("OWNER"))
                .andReturn().getResponse().getContentAsString();

        String groupId = objectMapper.readTree(response).get("id").asText();
        mvc.perform(get("/api/groups").header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken))
                .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(0));
        mvc.perform(get("/api/groups/{groupId}", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken))
                .andExpect(status().isNotFound());
        mvc.perform(get("/api/groups/{groupId}/messages", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken))
                .andExpect(status().isNotFound());
        UUID friendId = authService.authenticate(friendToken).id();
        mvc.perform(post("/api/groups/{groupId}/members", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"userId\":\"" + friendId + "\"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.memberCount").value(2));
        mvc.perform(get("/api/groups").header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].id").value(groupId))
                .andExpect(jsonPath("$[0].role").value("MEMBER"))
                .andExpect(jsonPath("$[0].memberCount").value(2));
        mvc.perform(get("/api/groups/{groupId}", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.role").value("MEMBER"))
                .andExpect(jsonPath("$.members.length()").value(2));
        assertThat(jdbc.sql("SELECT count(*) FROM chat_group WHERE owner_user_id IS NOT NULL")
                .query(Long.class).single()).isOne();
    }

    @ParameterizedTest
    @EnumSource(UserActivityType.class)
    void shouldUpdateOnlineStatusAfterHeartbeat(UserActivityType activityType) throws Exception {
        String activityName = activityType == UserActivityType.MUSIC ? "测试歌曲" : "Core Keeper";
        String ownerToken = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String response = mvc.perform(post("/api/groups")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"心跳测试\"}"))
                .andExpect(status().isCreated())
                .andReturn().getResponse().getContentAsString();
        String groupId = objectMapper.readTree(response).get("id").asText();

        mvc.perform(post("/api/presence/heartbeat")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"status\":\"ONLINE\",\"activity\":null}"))
                .andExpect(status().isNoContent());

        mvc.perform(post("/api/presence/heartbeat")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"status\":\"ONLINE\",\"activity\":{\"type\":\"%s\",\"name\":\"%s\"}}"
                                .formatted(activityType, activityName)))
                .andExpect(status().isNoContent());

        mvc.perform(get("/api/groups/{groupId}", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.members[0].nickname").value("Owner"))
                .andExpect(jsonPath("$.members[0].status").doesNotExist())
                .andExpect(jsonPath("$.members[0].activityName").doesNotExist());

        mvc.perform(get("/api/groups/{groupId}/presences", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].status").value("ONLINE"))
                .andExpect(jsonPath("$[0].lastSeenAt").isNotEmpty())
                .andExpect(jsonPath("$[0].activityType").value(activityType.name()))
                .andExpect(jsonPath("$[0].activityName").value(activityName))
                .andExpect(jsonPath("$[0].activityStartedAt").isNotEmpty());

        jdbc.sql("UPDATE user_presence SET last_seen_at = now() - interval '2 minutes'").update();
        presenceService.markExpiredOffline();
        mvc.perform(get("/api/groups/{groupId}/presences", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].status").value("OFFLINE"))
                .andExpect(jsonPath("$[0].lastSeenAt").isEmpty());

        mvc.perform(post("/api/presence/heartbeat")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"status\":\"ONLINE\",\"activity\":{\"type\":\"%s\",\"name\":\" \"}}".formatted(activityType)))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
    }

    @Test
    void shouldAuthorizePresenceWaitWithoutLoadingGroupDetails() throws Exception {
        var owner = localAuth.register(new LocalRegistrationRequest("WaitGroupOwner", PASSWORD));
        var session = localAuth.register(new LocalRegistrationRequest("LightweightWaiter", PASSWORD));
        var outsider = localAuth.register(new LocalRegistrationRequest("WaitOutsider", PASSWORD));
        var user = authService.authenticate(session.sessionToken());
        var groupOwner = authService.authenticate(owner.sessionToken());
        UUID groupId = groupService.createGroup(groupOwner, new CreateGroupRequest("轻量等待", "", "")).id();
        groupService.addMember(groupId, groupOwner, user.id());
        jdbc.sql("""
                INSERT INTO app_user(id, nickname, avatar, administrator, created_at)
                SELECT gen_random_uuid(), 'SyntheticMember', repeat('x', 65536), FALSE, now()
                FROM generate_series(1, 64)
                """).update();
        jdbc.sql("""
                INSERT INTO group_member(group_id, user_id, joined_at)
                SELECT :groupId, id, now() FROM app_user WHERE nickname = 'SyntheticMember'
                """).param("groupId", groupId).update();
        clearInvocations(groupMapper);

        var waiting = mvc.perform(get("/api/groups/{groupId}/presence-changes", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + session.sessionToken())
                        .param("clientId", UUID.randomUUID().toString()).param("requestId", "1"))
                .andExpect(request().asyncStarted()).andReturn();
        mvc.perform(asyncDispatch(waiting)).andExpect(status().isOk())
                .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "no-store"))
                .andExpect(jsonPath("$.length()").value(4)).andExpect(jsonPath("$.changed").value(true));
        System.out.println("Presence wait GroupMapper calls: " + mockingDetails(groupMapper).getInvocations().stream()
                .map(invocation -> invocation.getMethod().getName()).toList());
        verify(groupMapper, never()).findGroup(groupId, user.id());
        verify(groupMapper, never()).findMembers(groupId);
        verify(groupMapper).memberExists(groupId, user.id());

        mvc.perform(get("/api/groups/{groupId}/presence-changes", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + outsider.sessionToken())
                        .param("clientId", UUID.randomUUID().toString()).param("requestId", "1"))
                .andExpect(status().isNotFound());
        mvc.perform(get("/api/groups/{groupId}/presence-changes", UUID.randomUUID())
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + session.sessionToken())
                        .param("clientId", UUID.randomUUID().toString()).param("requestId", "1"))
                .andExpect(status().isNotFound());
        mvc.perform(delete("/api/groups/{groupId}/members/{userId}", groupId, user.id())
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner.sessionToken()))
                .andExpect(status().isNoContent());
        mvc.perform(get("/api/groups/{groupId}/presence-changes", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + session.sessionToken())
                        .param("clientId", UUID.randomUUID().toString()).param("requestId", "2"))
                .andExpect(status().isNotFound());
    }

    @Test
    void shouldWakeGroupPresenceWaitersOnlyAfterACommittedStatusChange() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("PresenceWaiter", PASSWORD)).sessionToken();
        String groupBody = mvc.perform(post("/api/groups")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"name\":\"状态等待\"}"))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        String groupId = objectMapper.readTree(groupBody).get("id").asText();
        String clientId = UUID.randomUUID().toString();

        MvcResult initialWait = mvc.perform(get("/api/groups/{groupId}/presence-changes", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .param("clientId", clientId).param("requestId", "1"))
                .andExpect(request().asyncStarted()).andReturn();
        String initialBody = mvc.perform(asyncDispatch(initialWait))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.changed").value(true))
                .andExpect(jsonPath("$.version").value(0))
                .andExpect(jsonPath("$.detailVersion").value(0))
                .andExpect(jsonPath("$.length()").value(4))
                .andReturn().getResponse().getContentAsString();
        String serverInstanceId = objectMapper.readTree(initialBody).get("serverInstanceId").asText();
        String secondClientId = UUID.randomUUID().toString();
        MvcResult secondInitialWait = mvc.perform(get("/api/groups/{groupId}/presence-changes", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .param("clientId", secondClientId).param("requestId", "1"))
                .andExpect(request().asyncStarted()).andReturn();
        mvc.perform(asyncDispatch(secondInitialWait))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.version").value(0));

        MvcResult firstWaiting = mvc.perform(get("/api/groups/{groupId}/presence-changes", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .param("clientId", clientId).param("requestId", "2")
                        .param("serverInstanceId", serverInstanceId).param("version", "0"))
                .andExpect(request().asyncStarted()).andReturn();
        MvcResult secondWaiting = mvc.perform(get("/api/groups/{groupId}/presence-changes", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .param("clientId", secondClientId).param("requestId", "2")
                        .param("serverInstanceId", serverInstanceId).param("version", "0"))
                .andExpect(request().asyncStarted()).andReturn();
        mvc.perform(post("/api/presence/heartbeat")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"status\":\"AWAY\",\"activity\":{\"type\":\"GAME\",\"name\":\"Core Keeper\"}}"))
                .andExpect(status().isNoContent());

        mvc.perform(asyncDispatch(firstWaiting))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.serverInstanceId").value(serverInstanceId))
                .andExpect(jsonPath("$.version").value(1))
                .andExpect(jsonPath("$.changed").value(true));
        mvc.perform(asyncDispatch(secondWaiting))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.version").value(1))
                .andExpect(jsonPath("$.changed").value(true));

        MvcResult offlineWaiting = mvc.perform(get("/api/groups/{groupId}/presence-changes", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .param("clientId", clientId).param("requestId", "3")
                        .param("serverInstanceId", serverInstanceId).param("version", "1"))
                .andExpect(request().asyncStarted()).andReturn();
        mvc.perform(post("/api/presence/heartbeat")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"status\":\"OFFLINE\",\"activity\":null}"))
                .andExpect(status().isNoContent());
        mvc.perform(asyncDispatch(offlineWaiting))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.version").value(2))
                .andExpect(jsonPath("$.changed").value(true));
        mvc.perform(get("/api/groups/{groupId}/presences", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].status").value("OFFLINE"))
                .andExpect(jsonPath("$[0].activityName").doesNotExist());
    }

    @Test
    void shouldRejectAnOfflineWriteFromAReplacedLoginSession() {
        String oldToken = localAuth.register(new LocalRegistrationRequest("PresenceSession", PASSWORD)).sessionToken();
        AuthenticatedUser oldSession = authService.authenticate(oldToken);
        localAuth.login(new com.lycansync.api.auth.dto.LocalLoginRequest("PresenceSession", PASSWORD));

        presenceService.heartbeat(oldSession, new PresenceHeartbeatRequest(UserPresenceStatus.OFFLINE, null, null, null));

        assertThat(jdbc.sql("SELECT count(*) FROM user_presence WHERE user_id = ?")
                .param(oldSession.id()).query(Long.class).single()).isZero();
    }

    @Test
    void shouldRejectAnInFlightPresenceWaitAfterItsSessionWasReplaced() throws Exception {
        String oldToken = localAuth.register(new LocalRegistrationRequest("PresenceOldWait", PASSWORD)).sessionToken();
        String groupBody = mvc.perform(post("/api/groups")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + oldToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"name\":\"状态会话\"}"))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        String groupId = objectMapper.readTree(groupBody).get("id").asText();
        String clientId = UUID.randomUUID().toString();
        MvcResult initialWait = mvc.perform(get("/api/groups/{groupId}/presence-changes", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + oldToken)
                        .param("clientId", clientId).param("requestId", "1"))
                .andExpect(request().asyncStarted()).andReturn();
        String initialBody = mvc.perform(asyncDispatch(initialWait))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        String serverInstanceId = objectMapper.readTree(initialBody).get("serverInstanceId").asText();

        MvcResult waiting = mvc.perform(get("/api/groups/{groupId}/presence-changes", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + oldToken)
                        .param("clientId", clientId).param("requestId", "2")
                        .param("serverInstanceId", serverInstanceId).param("version", "0"))
                .andExpect(request().asyncStarted()).andReturn();
        String newToken = localAuth.login(new com.lycansync.api.auth.dto.LocalLoginRequest(
                "PresenceOldWait", PASSWORD)).sessionToken();
        mvc.perform(post("/api/presence/heartbeat")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + newToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"status\":\"ONLINE\"}"))
                .andExpect(status().isNoContent());

        mvc.perform(asyncDispatch(waiting)).andExpect(status().isUnauthorized());
    }

    @Test
    void shouldNotLetAnOlderHeartbeatResurrectAnOfflinePresence() {
        String token = localAuth.register(new LocalRegistrationRequest("PresenceRace", PASSWORD)).sessionToken();
        AuthenticatedUser user = authService.authenticate(token);
        presenceService.heartbeat(user, new PresenceHeartbeatRequest(UserPresenceStatus.ONLINE, null, null, null));
        Instant delayedHeartbeatAt = Instant.now();
        presenceService.heartbeat(user, new PresenceHeartbeatRequest(UserPresenceStatus.OFFLINE, null, null, null));

        int delayedUpdateCount = presenceMapper.upsert(new com.lycansync.api.presence.model.UserPresence(
                user.id(), UserPresenceStatus.ONLINE, delayedHeartbeatAt, null, null, null, delayedHeartbeatAt,
                true, true, delayedHeartbeatAt, null, null, null), user.sessionHash());

        assertThat(delayedUpdateCount).isZero();
        assertThat(jdbc.sql("SELECT status FROM user_presence WHERE user_id = ?")
                .param(user.id()).query(String.class).single()).isEqualTo("OFFLINE");
    }

    @Test
    void shouldReturnTheSameOfflineSnapshotAcrossInvisibleHeartbeats() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("InvisibleMember", PASSWORD)).sessionToken();
        AuthenticatedUser user = authService.authenticate(token);
        UUID groupId = groupService.createGroup(user, new CreateGroupRequest("隐身测试", null, null)).id();
        presenceService.heartbeat(user, new PresenceHeartbeatRequest(UserPresenceStatus.ONLINE,
                new PresenceHeartbeatRequest.Activity(UserActivityType.GAME, "游戏"), null, null));
        jdbc.sql("UPDATE user_presence SET activity_started_at = now() - interval '30 minutes'").update();
        String previous = null;
        for (int heartbeat = 0; heartbeat < 2; heartbeat++) {
            presenceService.heartbeat(user, new PresenceHeartbeatRequest(UserPresenceStatus.OFFLINE,
                    new PresenceHeartbeatRequest.Activity(UserActivityType.GAME, "不应公开的活动"), null, null));
            String body = mvc.perform(get("/api/groups/{groupId}/presences", groupId)
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$[0].status").value("OFFLINE"))
                    .andExpect(jsonPath("$[0].lastSeenAt").isEmpty())
                    .andExpect(jsonPath("$[0].activityType").isEmpty())
                    .andExpect(jsonPath("$[0].activityName").isEmpty())
                    .andExpect(jsonPath("$[0].activityStartedAt").isEmpty())
                    .andExpect(jsonPath("$[0].lastOnlineAt").isNotEmpty())
                    .andExpect(jsonPath("$[0].recentGame.name").value("游戏"))
                    .andReturn().getResponse().getContentAsString();
            if (previous != null) assertThat(body).isEqualTo(previous);
            previous = body;
        }
    }

    @Test
    void shouldPersistRecentGameAndIndependentVisibilityAcrossOfflineRequests() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("RecentGame", PASSWORD)).sessionToken();
        AuthenticatedUser user = authService.authenticate(token);
        UUID groupId = groupService.createGroup(user, new CreateGroupRequest("最近游戏", null, null)).id();
        var game = new PresenceHeartbeatRequest.Activity(UserActivityType.GAME, "最终幻想14");
        presenceService.heartbeat(user, new PresenceHeartbeatRequest(UserPresenceStatus.ONLINE, game, true, true));
        // 按数据库微秒精度截断起点，避免向上舍入跨过1800秒断言的边界。
        jdbc.sql("UPDATE user_presence SET activity_started_at = ?")
                .param(java.sql.Timestamp.from(Instant.now().minusSeconds(1800).truncatedTo(ChronoUnit.MICROS))).update();
        presenceService.heartbeat(user, new PresenceHeartbeatRequest(UserPresenceStatus.ONLINE, null, null, null));
        mvc.perform(get("/api/groups/{groupId}/presences", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].status").value("ONLINE"))
                .andExpect(jsonPath("$[0].lastOnlineAt").isEmpty())
                .andExpect(jsonPath("$[0].recentGame.name").value("最终幻想14"));
        assertThat(presenceMapper.findByUserForUpdate(user.id()).recentGamePlayedSeconds()).isGreaterThanOrEqualTo(1800L);

        mvc.perform(post("/api/presence/heartbeat").header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"status\":\"ONLINE\",\"showActivity\":false,\"showLastOnline\":true}"))
                .andExpect(status().isNoContent());
        presenceService.heartbeat(user, new PresenceHeartbeatRequest(UserPresenceStatus.OFFLINE, null, null, null));
        mvc.perform(get("/api/groups/{groupId}/presences", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].lastOnlineAt").isNotEmpty())
                .andExpect(jsonPath("$[0].recentGame").isEmpty());
        assertThat(presenceMapper.findByUserForUpdate(user.id()).showActivity()).isFalse();

        presenceService.heartbeat(user, new PresenceHeartbeatRequest(UserPresenceStatus.ONLINE, game, true, false));
        jdbc.sql("UPDATE user_presence SET activity_started_at = now() - interval '20 minutes'").update();
        presenceService.heartbeat(user, new PresenceHeartbeatRequest(UserPresenceStatus.OFFLINE, null, null, null));
        mvc.perform(get("/api/groups/{groupId}/presences", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].lastOnlineAt").isEmpty())
                .andExpect(jsonPath("$[0].recentGame.name").value("最终幻想14"));
        assertThat(presenceMapper.findByUserForUpdate(user.id()).showLastOnline()).isFalse();
    }

    @Test
    void shouldEndExpiredGameAtLastHeartbeatWithoutCountingTheOfflineWait() {
        String token = localAuth.register(new LocalRegistrationRequest("ExpiredGame", PASSWORD)).sessionToken();
        AuthenticatedUser user = authService.authenticate(token);
        presenceService.heartbeat(user, new PresenceHeartbeatRequest(UserPresenceStatus.ONLINE,
                new PresenceHeartbeatRequest.Activity(UserActivityType.GAME, "游戏"), true, true));
        jdbc.sql("""
                UPDATE user_presence SET activity_started_at = now() - interval '5 minutes',
                    last_seen_at = now() - interval '2 minutes', last_online_at = now() - interval '2 minutes'
                """).update();
        var previous = presenceMapper.findByUserForUpdate(user.id());
        presenceService.markExpiredOffline();
        var ended = presenceMapper.findByUserForUpdate(user.id());
        assertThat(ended.status()).isEqualTo(UserPresenceStatus.OFFLINE);
        assertThat(ended.lastOnlineAt()).isEqualTo(previous.lastOnlineAt());
        assertThat(ended.recentGameEndedAt()).isEqualTo(previous.lastSeenAt());
        assertThat(ended.recentGamePlayedSeconds()).isEqualTo(180L);
    }

    @Test
    void shouldStoreNormalizedGroupAvatar() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String body = objectMapper.writeValueAsString(new CreateGroupRequest("有头像的小队", "", AVATAR));
        String normalizedAvatar = AvatarImageProcessor.normalize(AVATAR);
        mvc.perform(post("/api/groups")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .contentType(MediaType.APPLICATION_JSON).content(body))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.avatar").value(normalizedAvatar));
        mvc.perform(get("/api/groups").header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].avatar").value(normalizedAvatar));
        assertThat(jdbc.sql("SELECT avatar FROM chat_group").query(String.class).single()).isEqualTo(normalizedAvatar);
    }

    @Test
    void shouldNotImplicitlyIncludeNewAccounts() throws Exception {
        String ownerToken = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupBody = mvc.perform(post("/api/groups")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"开黑小队\"}"))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.memberCount").value(1))
                .andReturn().getResponse().getContentAsString();
        String groupId = objectMapper.readTree(groupBody).get("id").asText();

        String newToken = localAuth.register(new LocalRegistrationRequest("NewFriend", PASSWORD)).sessionToken();
        mvc.perform(get("/api/groups/{groupId}", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + newToken))
                .andExpect(status().isNotFound());
        mvc.perform(get("/api/groups").header(HttpHeaders.AUTHORIZATION, "Bearer " + newToken))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.length()").value(0));
        mvc.perform(post("/api/groups/{groupId}/members", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"username\":\"NewFriend\"}"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void shouldRejectAnonymousAndInvalidRequests() throws Exception {
        mvc.perform(get("/api/groups")).andExpect(status().isUnauthorized());
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        mvc.perform(post("/api/groups")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"   \",\"description\":\"description\"}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
        assertThat(jdbc.sql("SELECT count(*) FROM chat_group").query(Long.class).single()).isZero();

        mvc.perform(post("/api/groups")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"坏头像\",\"avatar\":\"data:image/png;base64,AAAA\"}"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
        assertThat(jdbc.sql("SELECT count(*) FROM chat_group").query(Long.class).single()).isZero();

        mvc.perform(get("/api/groups/abc").header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isBadRequest()).andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
        mvc.perform(get("/api/groups/{groupId}", UUID.randomUUID())
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isNotFound()).andExpect(jsonPath("$.code").value("GROUP_NOT_FOUND"));
        mvc.perform(post("/api/groups")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"无描述群组\"}"))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.description").value(""));
    }

    @Test
    void shouldNotSaveGroupWithUnknownOwner() {
        AuthenticatedUser missingUser = new AuthenticatedUser(UUID.randomUUID(), "不存在", false);
        assertThatThrownBy(() -> groupService.createGroup(missingUser, new CreateGroupRequest("回滚测试", null, null)))
                .isInstanceOf(com.lycansync.api.group.exception.GroupException.class);
        assertThat(jdbc.sql("SELECT count(*) FROM chat_group").query(Long.class).single()).isZero();
    }

    @Test
    void shouldJoinTransferRemoveAndInvalidatePreviousCode() throws Exception {
        String ownerToken = localAuth.register(new LocalRegistrationRequest("PrivateOwner", PASSWORD)).sessionToken();
        String memberToken = localAuth.register(new LocalRegistrationRequest("PrivateMember", PASSWORD)).sessionToken();
        UUID ownerId = authService.authenticate(ownerToken).id();
        UUID memberId = authService.authenticate(memberToken).id();
        String groupBody = mvc.perform(post("/api/groups").header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"name\":\"私密小队\"}"))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        String groupId = objectMapper.readTree(groupBody).path("id").asText();
        String codeBody = mvc.perform(post("/api/groups/{id}/invite-code", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
        String originalCode = objectMapper.readTree(codeBody).path("code").asText();
        mvc.perform(post("/api/groups/join").header(HttpHeaders.AUTHORIZATION, "Bearer " + memberToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"code\":\"" + originalCode + "\"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.role").value("MEMBER"));
        mvc.perform(post("/api/groups/{id}/invite-code", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + memberToken))
                .andExpect(status().isForbidden());
        mvc.perform(get("/api/groups/{id}/candidates", groupId).param("search", "Private")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isOk()).andExpect(jsonPath("$.members.length()").value(2));
        mvc.perform(put("/api/groups/{id}/member-profile-editing", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"membersCanEditProfile\":false}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.membersCanEditProfile").value(false));
        mvc.perform(post("/api/groups/{id}/owner", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"userId\":\"" + memberId + "\"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.role").value("MEMBER"));
        mvc.perform(put("/api/groups/{id}", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"name\":\"无权限修改\"}"))
                .andExpect(status().isForbidden());
        mvc.perform(put("/api/groups/{id}", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + memberToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"name\":\"新的群主\"}"))
                .andExpect(status().isOk()).andExpect(jsonPath("$.name").value("新的群主"));
        String outsider = localAuth.register(new LocalRegistrationRequest("PrivateOutsider", PASSWORD)).sessionToken();
        mvc.perform(post("/api/groups/join").header(HttpHeaders.AUTHORIZATION, "Bearer " + outsider)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"code\":\"" + originalCode + "\"}"))
                .andExpect(status().isBadRequest());
        String keyBefore = jdbc.sql("SELECT rtc_room_key::text FROM chat_group WHERE id = ?")
                .param(UUID.fromString(groupId)).query(String.class).single();
        mvc.perform(delete("/api/groups/{id}/members/{userId}", groupId, ownerId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + memberToken))
                .andExpect(status().isNoContent());
        assertThat(jdbc.sql("SELECT rtc_room_key::text FROM chat_group WHERE id = ?")
                .param(UUID.fromString(groupId)).query(String.class).single()).isEqualTo(keyBefore);
        mvc.perform(get("/api/groups/{id}/messages", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isNotFound());
        mvc.perform(get("/api/groups/{id}/presences", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isNotFound());
        mvc.perform(delete("/api/groups/{id}", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + memberToken))
                .andExpect(status().isNoContent());
        assertThat(jdbc.sql("SELECT count(*) FROM group_member").query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT count(*) FROM chat_group").query(Long.class).single()).isZero();
    }

    @Test
    void shouldMigrateMusicActivityWithoutRewritingExistingPresence() {
        String schema = "activity_upgrade";
        Flyway.configure().dataSource(POSTGRES.getJdbcUrl(), POSTGRES.getUsername(), POSTGRES.getPassword())
                .schemas(schema).target("14").load().migrate();
        String url = POSTGRES.getJdbcUrl() + (POSTGRES.getJdbcUrl().contains("?") ? "&" : "?") + "currentSchema=" + schema;
        var isolated = JdbcClient.create(new DriverManagerDataSource(url, POSTGRES.getUsername(), POSTGRES.getPassword()));
        UUID userId = UUID.randomUUID();
        isolated.sql("INSERT INTO app_user(id, nickname, avatar, created_at) VALUES (?, '旧成员', '', now())")
                .param(userId).update();
        isolated.sql("""
                        INSERT INTO user_presence(user_id, status, activity_type, activity_name, activity_started_at)
                        VALUES (?, 'ONLINE', 'GAME', '原游戏', now())
                        """)
                .param(userId).update();
        var previous = isolated.sql("SELECT * FROM user_presence WHERE user_id = ?").param(userId).query().singleRow();
        UUID invisibleId = UUID.randomUUID();
        isolated.sql("INSERT INTO app_user(id, nickname, avatar, created_at) VALUES (?, '隐身成员', '', now())")
                .param(invisibleId).update();
        isolated.sql("INSERT INTO user_presence(user_id, status) VALUES (?, 'OFFLINE')").param(invisibleId).update();
        assertThatThrownBy(() -> isolated.sql("UPDATE user_presence SET activity_type = 'MUSIC' WHERE user_id = ?")
                .param(userId).update()).isInstanceOf(org.springframework.dao.DataIntegrityViolationException.class);

        var migration = Flyway.configure().dataSource(POSTGRES.getJdbcUrl(), POSTGRES.getUsername(), POSTGRES.getPassword())
                .schemas(schema).target("16").load().migrate();
        assertThat(migration.migrationsExecuted).isEqualTo(2);
        assertThat(isolated.sql("SELECT * FROM user_presence WHERE user_id = ?").param(userId).query().singleRow())
                .containsAllEntriesOf(previous);
        assertThat(isolated.sql("SELECT last_online_at FROM user_presence WHERE user_id = ?").param(userId).query(java.time.OffsetDateTime.class).single()).isNotNull();
        assertThat(isolated.sql("SELECT count(*) FROM app_user").query(Long.class).single()).isEqualTo(2);
        assertThat(isolated.sql("SELECT last_online_at IS NULL FROM user_presence WHERE user_id = ?")
                .param(invisibleId).query(Boolean.class).single()).isTrue();
        assertThat(isolated.sql("UPDATE user_presence SET activity_type = 'MUSIC' WHERE user_id = ?")
                .param(userId).update()).isOne();
        assertThatThrownBy(() -> isolated.sql("UPDATE user_presence SET activity_type = 'OTHER' WHERE user_id = ?")
                .param(userId).update()).isInstanceOf(org.springframework.dao.DataIntegrityViolationException.class);
    }

    @Test
    void shouldMigrateLegacyPublicGroupsWithoutGrantingEveryoneMembership() {
        String schema = "group_upgrade";
        var oldVersion = Flyway.configure().dataSource(POSTGRES.getJdbcUrl(), POSTGRES.getUsername(), POSTGRES.getPassword())
                .schemas(schema).target("13").load();
        oldVersion.migrate();
        String url = POSTGRES.getJdbcUrl() + (POSTGRES.getJdbcUrl().contains("?") ? "&" : "?") + "currentSchema=" + schema;
        var isolated = JdbcClient.create(new DriverManagerDataSource(url, POSTGRES.getUsername(), POSTGRES.getPassword()));
        UUID owner = UUID.randomUUID(); UUID friend = UUID.randomUUID(); UUID group = UUID.randomUUID();
        for (UUID user : java.util.List.of(owner, friend)) {
            isolated.sql("INSERT INTO app_user(id, nickname, avatar, created_at) VALUES (?, '旧成员', '', now())").param(user).update();
        }
        isolated.sql("INSERT INTO chat_group(id, name, description, avatar, owner_user_id, created_at, updated_at) VALUES (?, '旧群', '', '', ?, now(), now())")
                .param(group).param(owner).update();
        isolated.sql("INSERT INTO chat_message(id, group_id, sender_user_id, type, content, created_at, sequence_number) VALUES (?, ?, ?, 'TEXT', '旧消息', now(), 1)")
                .param(UUID.randomUUID()).param(group).param(owner).update();
        Flyway.configure().dataSource(POSTGRES.getJdbcUrl(), POSTGRES.getUsername(), POSTGRES.getPassword())
                .schemas(schema).target("49").load().migrate();
        isolated.sql("UPDATE chat_group SET members_can_invite = true").update();
        Flyway.configure().dataSource(POSTGRES.getJdbcUrl(), POSTGRES.getUsername(), POSTGRES.getPassword()).schemas(schema).load().migrate();
        assertThat(isolated.sql("SELECT members_can_invite FROM chat_group").query(Boolean.class).single()).isTrue();
        assertThat(isolated.sql("SELECT count(*) FROM app_user").query(Long.class).single()).isEqualTo(2);
        assertThat(isolated.sql("SELECT count(*) FROM chat_message").query(Long.class).single()).isOne();
        assertThat(isolated.sql("SELECT user_id::text FROM group_member").query(String.class).single()).isEqualTo(owner.toString());
        assertThat(isolated.sql("SELECT members_can_edit_profile FROM chat_group").query(Boolean.class).single()).isTrue();
        assertThat(isolated.sql("SELECT rtc_room_key::text FROM chat_group").query(String.class).single()).isNotEqualTo(group.toString());
    }
}
