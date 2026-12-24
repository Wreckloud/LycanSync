package com.lycansync.api.rtc;

import com.lycansync.api.group.GroupMembershipFixture;
import org.springframework.context.annotation.Import;
import com.auth0.jwt.JWT;
import com.auth0.jwt.algorithms.Algorithm;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.rtc.dto.LocalRtcTokenRequest;
import com.lycansync.api.rtc.dto.RtcRoomOccupancyResponse;
import com.lycansync.api.rtc.dto.RtcTokenResponse;
import com.lycansync.api.rtc.dto.VoiceSessionRequest;
import com.lycansync.api.rtc.dto.VoiceSessionResponse;
import com.lycansync.api.rtc.exception.RtcRevocationPendingException;
import com.lycansync.api.rtc.mapper.VoiceSessionMapper;
import com.lycansync.api.rtc.service.GroupRtcAccessService;
import com.lycansync.api.rtc.service.SharedVoiceTimeService;
import com.lycansync.api.rtc.service.VoiceSessionService;
import io.livekit.server.RoomServiceClient;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocketHandshakeException;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.verify;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 在固定媒体服务与网关验证跨群接管、刷新凭据和迟到授权。信令测试不发送媒体。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@TestPropertySource(properties = "lycansync.multi-device.enabled=true")
@Import(GroupMembershipFixture.class)
class VoiceSessionApplicationIT extends RtcApplicationFixture {
    @Autowired
    private GroupMembershipFixture membership;

    @Autowired
    private RoomServiceClient rooms;
    @Autowired
    private JdbcClient jdbc;
    @Autowired
    private VoiceSessionMapper sessions;
    @Autowired
    private VoiceSessionService voice;
    @MockitoSpyBean
    private SharedVoiceTimeService time;

    private String second;

    @BeforeEach
    void addDevice() {
        second = AuthSecrets.generate();
        authMapper.insertSession(AuthSecrets.hash(second), userId, Instant.now().plusSeconds(600));
    }

    @Test
    void concurrentRequestsHaveOneWinnerAndOldLeaveCannotCancelANewJoin() throws Exception {
        UUID group = createGroup();
        var a = new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L);
        var b = new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L);
        var pool = Executors.newFixedThreadPool(2);
        try {
            var first = pool.submit(() -> token(sessionToken, a).andReturn().getResponse().getStatus());
            var other = pool.submit(() -> token(second, b).andReturn().getResponse().getStatus());
            assertThat(List.of(first.get(10, TimeUnit.SECONDS), other.get(10, TimeUnit.SECONDS)))
                    .containsExactlyInAnyOrder(200, 409);
        } finally {
            pool.shutdownNow();
        }
        var current = state(sessionToken);
        assertThat(current.state()).isEqualTo("WAITING");
        var next = new LocalRtcTokenRequest(group, UUID.randomUUID(), current.version());
        var joined = join(second, next);
        assertThat(join(second, next)).isEqualTo(joined);
        leave(sessionToken, a).andExpect(status().isNoContent());
        leave(second, b).andExpect(status().isNoContent());
        assertThat(state(second).currentDevice()).isTrue();
        leave(second, next).andExpect(status().isNoContent());
        assertThat(state(second).state()).isEqualTo("IDLE");
        token(second, next).andExpect(status().isConflict());
    }

    @Test
    void twoDevicesCompeteForActiveCallAndOldDeviceCannotReclaimIt() throws Exception {
        UUID group = createGroup();
        String desktop = AuthSecrets.generate();
        authMapper.insertSession(AuthSecrets.hash(desktop), userId, Instant.now().plusSeconds(600));
        var original = new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L);
        var credential = join(desktop, original);
        String gatewayUrl = "ws://" + gatewayAddress();
        var old = new JoinResponseListener();
        var connection = connect(gatewayUrl, credential, old);
        try {
            var sid = old.joinResponse.get(10, TimeUnit.SECONDS).getParticipant().getSid();
            activate(desktop, original, sid).andExpect(status().isNoContent());
            var phone = new LocalRtcTokenRequest(group, UUID.randomUUID(), state(sessionToken).version());
            var tablet = new LocalRtcTokenRequest(group, UUID.randomUUID(), state(second).version());
            summary(group, 1);
            assertThat(state(desktop).currentDevice()).isTrue();

            var pool = Executors.newFixedThreadPool(2);
            boolean phoneWon;
            try {
                var first = pool.submit(() -> token(sessionToken, phone).andReturn().getResponse().getStatus());
                var other = pool.submit(() -> token(second, tablet).andReturn().getResponse().getStatus());
                int firstStatus = first.get(10, TimeUnit.SECONDS);
                assertThat(List.of(firstStatus, other.get(10, TimeUnit.SECONDS))).containsExactlyInAnyOrder(200, 409);
                phoneWon = firstStatus == 200;
            } finally {
                pool.shutdownNow();
            }
            old.leftRoom.get(10, TimeUnit.SECONDS);
            String winner = phoneWon ? sessionToken : second;
            String otherDevice = phoneWon ? second : sessionToken;
            var request = phoneWon ? phone : tablet;
            var listener = new JoinResponseListener();
            var active = connect(gatewayUrl, join(winner, request), listener);
            try {
                var newSid = listener.joinResponse.get(10, TimeUnit.SECONDS).getParticipant().getSid();
                activate(winner, request, newSid).andExpect(status().isNoContent());
                var current = state(winner);
                assertThat(current.state()).isEqualTo("ACTIVE");
                assertThat(current.currentDevice()).isTrue();
                assertThat(state(otherDevice).currentDevice()).isFalse();

                // 旧设备恢复网络后只能看到新归属，重连和延迟离房都不能改动新通话。
                assertThat(state(desktop).currentDevice()).isFalse();
                assertThatThrownBy(() -> connect(gatewayUrl, credential, new JoinResponseListener()))
                        .hasCauseInstanceOf(WebSocketHandshakeException.class);
                leave(desktop, original).andExpect(status().isNoContent());
                mockMvc.perform(post("/api/auth/logout").header("Authorization", "Bearer " + desktop))
                        .andExpect(status().isNoContent());
                mockMvc.perform(get("/api/auth/me").header("Authorization", "Bearer " + desktop))
                        .andExpect(status().isUnauthorized());
                assertThat(state(winner)).isEqualTo(current);
                assertThat(state(otherDevice).state()).isEqualTo("ACTIVE");
                summary(group, 1);
                assertThat(listener.leftRoom).isNotDone();
                leave(winner, request).andExpect(status().isNoContent());
                listener.leftRoom.get(10, TimeUnit.SECONDS);
            } finally { active.abort(); }
        } finally { connection.abort(); }
    }

    @Test
    void switchedIdentityCannotResumeOrRegainMediaAfterPreflight() throws Exception {
        UUID group = createGroup();
        UUID other = createGroup();
        var a = new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L);
        var initial = join(sessionToken, a);
        var listener = new JoinResponseListener();
        String gatewayUrl = "ws://" + gatewayAddress();
        var connection = connect(gatewayUrl, initial, listener);
        try {
            var participant = listener.joinResponse.get(10, TimeUnit.SECONDS).getParticipant();
            assertThat(participant.getPermission().getHidden()).isTrue();
            assertThat(participant.getPermission().getCanSubscribe()).isFalse();
            assertThat(participant.getPermission().getCanPublish()).isFalse();
            assertThat(participant.getPermission().getCanPublishData()).isFalse();
            summary(group, 0);
            activate(second, a, participant.getSid()).andExpect(status().isConflict());
            activate(sessionToken, a, participant.getSid()).andExpect(status().isNoContent());
            verify(time).activated(eq(sessions.find(userId).roomSid()),
                    argThat(grant -> grant.getSid().equals(participant.getSid())), eq(userId), any());
            summary(group, 1);
            var granted = rooms.getParticipant(initial.roomName(), initial.participantIdentity()).execute().body();
            assertThat(granted.getPermission().getCanSubscribe()).isTrue();
            assertThat(granted.getPermission().getCanPublish()).isTrue();
            assertThat(granted.getPermission().getCanPublishData()).isTrue();
            assertThat(state(second).currentDevice()).isFalse();
            var current = state(second);
            token(second, new LocalRtcTokenRequest(UUID.randomUUID(), UUID.randomUUID(), current.version()))
                    .andExpect(status().isNotFound());
            assertThat(listener.leftRoom).isNotDone();

            // 模拟已刷新的令牌携带完整权限，预检必须将其降权。
            String refreshed = JWT.create().withIssuer(API_KEY).withSubject(initial.participantIdentity())
                    .withClaim("name", "小狼").withExpiresAt(Instant.now().plusSeconds(120))
                    .withClaim("video", Map.of("room", initial.roomName(), "roomJoin", true,
                            "canSubscribe", true, "canPublish", true, "canPublishData", true))
                    .sign(Algorithm.HMAC256(API_SECRET));
            String forwarded = mockMvc.perform(get("/internal/rtc/access").header("X-Lycan-Rtc-Gateway", "2")
                            .header("Authorization", "Bearer " + refreshed))
                    .andExpect(status().isNoContent()).andReturn().getResponse().getHeader("Authorization");
            var rejoining = new JoinResponseListener();
            var retry = HttpClient.newHttpClient().newWebSocketBuilder()
                    .buildAsync(URI.create(gatewayUrl + "/rtc?protocol=15&access_token=" + refreshed), rejoining)
                    .get(10, TimeUnit.SECONDS);
            try {
                var resumed = rejoining.joinResponse.get(10, TimeUnit.SECONDS).getParticipant();
                assertThat(resumed.getPermission().getCanSubscribe()).isFalse();
                assertThat(resumed.getPermission().getCanPublish()).isFalse();
                assertThat(resumed.getSid()).isNotEqualTo(granted.getSid());
                activate(sessionToken, a, resumed.getSid()).andExpect(status().isNoContent());
                var b = new LocalRtcTokenRequest(other, UUID.randomUUID(), current.version());
                var switched = join(second, b);
                rejoining.leftRoom.get(10, TimeUnit.SECONDS);
                assertThat(switched.participantIdentity()).isNotEqualTo(initial.participantIdentity());
                assertThatThrownBy(() -> connect(gatewayUrl, initial, new JoinResponseListener()))
                        .hasCauseInstanceOf(WebSocketHandshakeException.class);
                assertThatThrownBy(() -> HttpClient.newHttpClient().newWebSocketBuilder().buildAsync(
                        URI.create(gatewayUrl + "/rtc?protocol=15&access_token=" + refreshed + "&reconnect=1"),
                        new JoinResponseListener()).get(10, TimeUnit.SECONDS)).hasCauseInstanceOf(WebSocketHandshakeException.class);
                var active = new JoinResponseListener();
                var secondConnection = connect(gatewayUrl, switched, active);
                try {
                    var secondSid = active.joinResponse.get(10, TimeUnit.SECONDS).getParticipant().getSid();
                    activate(second, b, secondSid).andExpect(status().isNoContent());
                    // 模拟第一次预检已结束，但 LiveKit 迟至接管后才收到该请求。
                    var lateListener = new JoinResponseListener();
                    var late = HttpClient.newHttpClient().newWebSocketBuilder().header("Authorization", forwarded)
                            .buildAsync(URI.create(initial.serverUrl() + "/rtc?protocol=15"), lateListener)
                            .get(10, TimeUnit.SECONDS);
                    try {
                        var old = lateListener.joinResponse.get(10, TimeUnit.SECONDS).getParticipant();
                        assertThat(old.getPermission().getCanSubscribe()).isFalse();
                        assertThat(old.getPermission().getCanPublish()).isFalse();
                        activate(sessionToken, a, old.getSid()).andExpect(status().isConflict());
                        leave(sessionToken, a).andExpect(status().isNoContent());
                        summary(group, 0);
                        summary(other, 1);
                        assertThat(active.leftRoom).isNotDone();
                    } finally { late.abort(); }
                    var again = new LocalRtcTokenRequest(group, UUID.randomUUID(), state(sessionToken).version());
                    var back = join(sessionToken, again);
                    assertThat(back.participantIdentity()).isNotEqualTo(initial.participantIdentity());
                    active.leftRoom.get(10, TimeUnit.SECONDS);
                } finally { secondConnection.abort(); }
            } finally { retry.abort(); }
        } finally { connection.abort(); }
    }

    @Test
    void sameGroupTakeoverIgnoresDelayedRemovalAndStaleObservation() throws Exception {
        UUID group = createGroup();
        var a = new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L);
        var original = join(sessionToken, a);
        String gatewayUrl = "ws://" + gatewayAddress();
        var first = new JoinResponseListener();
        var oldConnection = connect(gatewayUrl, original, first);
        try {
            var old = first.joinResponse.get(10, TimeUnit.SECONDS);
            activate(sessionToken, a, old.getParticipant().getSid()).andExpect(status().isNoContent());
            var b = new LocalRtcTokenRequest(group, UUID.randomUUID(), state(second).version());
            var switched = join(second, b);
            first.leftRoom.get(10, TimeUnit.SECONDS);
            var next = new JoinResponseListener();
            var connection = connect(gatewayUrl, switched, next);
            try {
                var actual = next.joinResponse.get(10, TimeUnit.SECONDS);
                activate(second, b, actual.getParticipant().getSid()).andExpect(status().isNoContent());
                rooms.removeParticipant(original.roomName(), original.participantIdentity()).execute();
                sessions.left(old.getRoom().getSid(), old.getParticipant().getSid(), Instant.now());
                sessions.missingRooms(List.of(), Instant.EPOCH);
                sessions.missingMembers(actual.getRoom().getSid(), List.of(actual.getParticipant().getSid()), Instant.now());
                assertThat(state(second).state()).isEqualTo("ACTIVE");
                summary(group, 1);
                assertThat(next.leftRoom).isNotDone();
                mockMvc.perform(post("/api/auth/logout").header("Authorization", "Bearer " + second))
                        .andExpect(status().isNoContent());
                next.leftRoom.get(10, TimeUnit.SECONDS);
                assertThatThrownBy(() -> connect(gatewayUrl, switched, new JoinResponseListener()))
                        .hasCauseInstanceOf(WebSocketHandshakeException.class);
            } finally { connection.abort(); }
        } finally { oldConnection.abort(); }
    }

    @Test
    void timeoutDoesNotGrantOldCredentialsAndUncertainGrantBlocksAnotherJoin() throws Exception {
        UUID group = createGroup();
        var a = new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L);
        var original = join(sessionToken, a);
        jdbc.sql("UPDATE rtc_voice_session SET changed_at = now() - interval '60 seconds' WHERE user_id = ?")
                .param(userId).update();
        voice.expire();
        assertThat(state(sessionToken).state()).isEqualTo("IDLE");
        assertThatThrownBy(() -> connect("ws://" + gatewayAddress(), original, new JoinResponseListener()))
                .hasCauseInstanceOf(WebSocketHandshakeException.class);
        var b = new LocalRtcTokenRequest(group, UUID.randomUUID(), state(second).version());
        join(second, b);
        var waiting = sessions.find(userId);
        sessions.grant(waiting, "PA_pending", Instant.now().minusSeconds(60));
        leave(second, b).andExpect(status().isNoContent());
        voice.expire();
        assertThat(sessions.find(userId).cancelled()).isTrue();
        assertThat(sessions.activate(sessions.find(userId), "RM_stale", Instant.now())).isZero();
        token(sessionToken, new LocalRtcTokenRequest(group, UUID.randomUUID(), state(sessionToken).version()))
                .andExpect(status().isConflict());
    }

    @Test
    void recoverOnlyConsumedAdmissionAfterInterruptedGrantAndRejectLateCompletion() throws Exception {
        UUID group = createGroup();
        var a = new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L);
        var original = join(sessionToken, a);
        String gateway = "ws://" + gatewayAddress();
        var listener = new JoinResponseListener();
        var connection = connect(gateway, original, listener);
        try {
            var first = listener.joinResponse.get(10, TimeUnit.SECONDS);
            var waiting = sessions.find(userId);
            assertThat(waiting.admissions()).isEqualTo(1);
            assertThat(sessions.grant(waiting, first.getParticipant().getSid(), Instant.now().minusSeconds(60))).isOne();
            var interrupted = sessions.find(userId);
            assertThatThrownBy(() -> connect(gateway, original, new JoinResponseListener()))
                    .hasCauseInstanceOf(WebSocketHandshakeException.class);
            // 模拟进程在外部授权发出后退出，连接也已消失。清理只依赖数据库与媒体服务。
            rooms.removeParticipant(original.roomName(), original.participantIdentity()).execute();
            listener.leftRoom.get(10, TimeUnit.SECONDS);
            voice.expire();
            assertThat(state(second).state()).isEqualTo("IDLE");
            var b = new LocalRtcTokenRequest(group, UUID.randomUUID(), state(second).version());
            var next = join(second, b);
            assertThat(next.participantIdentity()).isNotEqualTo(original.participantIdentity());
            assertThat(sessions.activate(interrupted, first.getRoom().getSid(), Instant.now())).isZero();
            assertThat(rooms.updateParticipant(original.roomName(), original.participantIdentity(), null, null,
                    livekit.LivekitModels.ParticipantPermission.newBuilder().setCanSubscribe(true).build()).execute()
                    .isSuccessful()).isFalse();
            assertThatThrownBy(() -> connect(gateway, original, new JoinResponseListener()))
                    .hasCauseInstanceOf(WebSocketHandshakeException.class);
            assertThat(state(second).state()).isEqualTo("WAITING");
        } finally { connection.abort(); }
    }

    @Test
    void secondPreflightKeepsUnknownGrantBlockedUntilMediaConfirmsIt() throws Exception {
        var a = new LocalRtcTokenRequest(createGroup(), UUID.randomUUID(), 0L);
        var original = join(sessionToken, a);
        var listener = new JoinResponseListener();
        var connection = connect("ws://" + gatewayAddress(), original, listener);
        try {
            var first = listener.joinResponse.get(10, TimeUnit.SECONDS);
            mockMvc.perform(get("/internal/rtc/access").header("X-Lycan-Rtc-Gateway", "2")
                    .header("Authorization", "Bearer " + original.token())).andExpect(status().isNoContent());
            var waiting = sessions.find(userId);
            assertThat(waiting.admissions()).isEqualTo(2);
            sessions.grant(waiting, first.getParticipant().getSid(), Instant.now().minusSeconds(60));
            voice.expire();
            assertThat(state(second).state()).isEqualTo("GRANTING");
            assertThat(rooms.updateParticipant(original.roomName(), original.participantIdentity(), null, null,
                    livekit.LivekitModels.ParticipantPermission.newBuilder().setCanSubscribe(true).build()).execute()
                    .isSuccessful()).isTrue();
            voice.expire();
            listener.leftRoom.get(10, TimeUnit.SECONDS);
            assertThat(state(second).state()).isEqualTo("IDLE");
        } finally { connection.abort(); }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void revokingMemberDuringGrantBlocksLateActivationWithoutDisconnectingOwner(boolean restriction) throws Exception {
        UUID group = createGroup();
        var member = new AuthUser(UUID.randomUUID(), "待移出成员", "", false, "", Instant.now());
        authMapper.insertUser(member, Instant.now());
        String memberToken = AuthSecrets.generate();
        authMapper.insertSession(AuthSecrets.hash(memberToken), member.id(), Instant.now().plusSeconds(600));
        membership.join(group, member.id());
        String gateway = "ws://" + gatewayAddress();
        var request = new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L);
        var ownerListener = new JoinResponseListener();
        var owner = connect(gateway, join(sessionToken, request), ownerListener);
        try {
            var ownerSid = ownerListener.joinResponse.get(10, TimeUnit.SECONDS).getParticipant().getSid();
            activate(sessionToken, request, ownerSid).andExpect(status().isNoContent());
            var credential = join(memberToken, new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L));
            var listener = new JoinResponseListener();
            var connection = connect(gateway, credential, listener);
            try {
                var joined = listener.joinResponse.get(10, TimeUnit.SECONDS);
                sessions.grant(sessions.find(member.id()), joined.getParticipant().getSid(), Instant.now());
                var pending = sessions.find(member.id());
                if (restriction) {
                    jdbc.sql("UPDATE system_state SET initialized_at = now() WHERE id = 1").update();
                    jdbc.sql("UPDATE app_user SET administrator = true WHERE id = ?").param(userId).update();
                    try {
                        mockMvc.perform(put("/api/auth/server-management/members/{id}/restriction", member.id())
                                        .contentType("application/json").content("{\"reason\":\"只读\",\"downloadsBlocked\":false}")
                                        .header("Authorization", "Bearer " + sessionToken)).andExpect(status().isNoContent());
                    } finally {
                        jdbc.sql("UPDATE app_user SET administrator = false WHERE id = ?").param(userId).update();
                        jdbc.sql("UPDATE system_state SET initialized_at = NULL WHERE id = 1").update();
                    }
                } else {
                    mockMvc.perform(delete("/api/groups/{id}/members/{userId}", group, member.id())
                                    .header("Authorization", "Bearer " + sessionToken)).andExpect(status().isNoContent());
                }
                listener.leftRoom.get(10, TimeUnit.SECONDS);
                assertThat(sessions.find(member.id()).cancelled()).isTrue();
                assertThat(sessions.activate(pending, joined.getRoom().getSid(), Instant.now())).isZero();
                assertThatThrownBy(() -> connect(gateway, credential, new JoinResponseListener()))
                        .hasCauseInstanceOf(WebSocketHandshakeException.class);
                voice.expire();
                assertThat(state(memberToken).state()).isEqualTo("IDLE");
                assertThat(ownerListener.leftRoom).isNotDone();
                summary(group, 1);
            } finally { connection.abort(); }
        } finally { owner.abort(); }
    }

    @Test
    void dissolvingGroupCanCancelAnUnconfirmedGrant() throws Exception {
        UUID group = createGroup();
        join(sessionToken, new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L));
        sessions.grant(sessions.find(userId), "PA_unconfirmed", Instant.now());
        mockMvc.perform(delete("/api/groups/{id}", group).header("Authorization", "Bearer " + sessionToken))
                .andExpect(status().isNoContent());
        assertThat(sessions.find(userId).cancelled()).isTrue();
        token(second, new LocalRtcTokenRequest(group, UUID.randomUUID(), state(second).version()))
                .andExpect(status().isNotFound());
    }

    @Test
    void multiplePreflightsReportUncertainGrantEvenWhenGroupDeletionSucceeded() throws Exception {
        UUID group = createGroup();
        var credential = join(sessionToken, new LocalRtcTokenRequest(group, UUID.randomUUID(), 0L));
        for (int i = 0; i < 2; i++) {
            mockMvc.perform(get("/internal/rtc/access").header("X-Lycan-Rtc-Gateway", "2")
                    .header("Authorization", "Bearer " + credential.token())).andExpect(status().isNoContent());
        }
        sessions.grant(sessions.find(userId), "PA_pending", Instant.now());
        var pending = sessions.find(userId);
        mockMvc.perform(delete("/api/groups/{id}", group).header("Authorization", "Bearer " + sessionToken))
                .andExpect(status().isServiceUnavailable())
                .andExpect(jsonPath("$.code").value("RTC_SERVICE_UNAVAILABLE"))
                .andExpect(jsonPath("$.detail").value("权限变更已生效，语音断开尚未确认，服务器将继续重试。"));
        assertThat(sessions.find(userId).cancelled()).isTrue();
        assertThat(sessions.activate(pending, "RM_old", Instant.now())).isZero();
        token(second, new LocalRtcTokenRequest(group, UUID.randomUUID(), state(second).version()))
                .andExpect(status().isNotFound());
        voice.expire();
        assertThat(state(second).state()).isEqualTo("GRANTING");
    }

    @Test
    void expiredRemovalBudgetReportsPendingAfterCommitAndCleanupRetries(
            @Autowired GroupRtcAccessService access,
            @Autowired TransactionTemplate transactions) throws Exception {
        var credential = join(sessionToken, new LocalRtcTokenRequest(createGroup(), UUID.randomUUID(), 0L));
        var listener = new JoinResponseListener();
        var connection = connect("ws://" + gatewayAddress(), credential, listener);
        try {
            String sid = listener.joinResponse.get(10, TimeUnit.SECONDS).getParticipant().getSid();
            sessions.grant(sessions.find(userId), sid, Instant.now());
            UUID room = sessions.find(userId).roomKey();
            assertThatThrownBy(() -> transactions.executeWithoutResult(status ->
                    access.removeParticipantFromRooms(List.of(room), userId, Duration.ZERO)))
                    .isInstanceOf(RtcRevocationPendingException.class);
            assertThat(sessions.find(userId).cancelled()).isTrue();
            voice.expire();
            listener.leftRoom.get(10, TimeUnit.SECONDS);
            assertThat(state(second).state()).isEqualTo("IDLE");
        } finally { connection.abort(); }
    }

    @Test
    @Transactional
    void cleanupReachesLaterCallsEvenWhenFiftyOlderGrantsRemainUnknown() {
        UUID room = UUID.randomUUID();
        jdbc.sql("""
                INSERT INTO rtc_voice_session(user_id, room_key, generation, state, changed_at, participant_sid, admissions)
                SELECT lpad(i::text, 32, '0')::uuid, ?, gen_random_uuid(),
                       CASE WHEN i <= 50 THEN 'GRANTING' ELSE 'WAITING' END,
                       now() - interval '1 day' + i * interval '1 second', 'PA_' || i, 2
                FROM generate_series(1, 51) i
                """).param(room).update();
        var last = UUID.fromString("00000000-0000-0000-0000-000000000051");
        voice.expire();
        assertThat(sessions.find(last).state().name()).isEqualTo("WAITING");
        voice.expire();
        assertThat(sessions.find(last).state().name()).isEqualTo("IDLE");
        assertThat(jdbc.sql("SELECT count(*) FROM rtc_voice_session WHERE room_key = ? AND state = 'GRANTING' AND cancelled")
                .param(room).query(Integer.class).single()).isEqualTo(50);
    }

    private UUID createGroup() throws Exception {
        var result = mockMvc.perform(post("/api/groups").header("Authorization", "Bearer " + sessionToken)
                        .contentType("application/json").content("{\"name\":\"同行\"}"))
                .andExpect(status().isCreated()).andReturn().getResponse();
        return UUID.fromString(objectMapper.readTree(result.getContentAsString()).path("id").asText());
    }

    private void summary(UUID group, int count) throws Exception {
        mockMvc.perform(get("/api/rtc/room-summary").queryParam("groupId", group.toString())
                        .header("Authorization", "Bearer " + second))
                .andExpect(status().isOk()).andExpect(jsonPath("$.participantCount").value(count));
        var result = mockMvc.perform(get("/api/rtc/room-occupancies").header("Authorization", "Bearer " + second))
                .andExpect(status().isOk()).andReturn().getResponse();
        assertThat(objectMapper.readValue(result.getContentAsString(), RtcRoomOccupancyResponse[].class))
                .contains(new RtcRoomOccupancyResponse(group, count));
    }

    private VoiceSessionResponse state(String device) throws Exception {
        var result = mockMvc.perform(get("/api/rtc/voice-session").header("Authorization", "Bearer " + device))
                .andExpect(status().isOk()).andReturn().getResponse();
        return objectMapper.readValue(result.getContentAsString(), VoiceSessionResponse.class);
    }

    private ResultActions token(String device, LocalRtcTokenRequest request) throws Exception {
        return mockMvc.perform(post("/api/rtc/token").header("Authorization", "Bearer " + device)
                .contentType("application/json").content(objectMapper.writeValueAsBytes(request)));
    }

    private RtcTokenResponse join(String device, LocalRtcTokenRequest request) throws Exception {
        var result = token(device, request).andExpect(status().isOk()).andReturn().getResponse();
        return objectMapper.readValue(result.getContentAsString(), RtcTokenResponse.class);
    }

    private ResultActions activate(String device, LocalRtcTokenRequest request, String sid) throws Exception {
        return mockMvc.perform(post("/api/rtc/voice-session/activate").header("Authorization", "Bearer " + device)
                .contentType("application/json").content(objectMapper.writeValueAsBytes(new VoiceSessionRequest(request.operationId(), sid))));
    }

    private ResultActions leave(String device, LocalRtcTokenRequest request) throws Exception {
        return mockMvc.perform(post("/api/rtc/voice-session/leave").header("Authorization", "Bearer " + device)
                .contentType("application/json").content(objectMapper.writeValueAsBytes(new VoiceSessionRequest(request.operationId(), null))));
    }
}
