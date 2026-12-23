package com.lycansync.api.rtc.service;

import com.auth0.jwt.JWT;
import com.auth0.jwt.algorithms.Algorithm;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.group.service.GroupService;
import com.lycansync.api.rtc.config.LiveKitProperties;
import com.lycansync.api.rtc.controller.GroupRtcAdmissionController;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Clock;
import java.time.Instant;
import java.util.Base64;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * 信令凭证校验与数据库当前成员资格边界。
 *
 * @author Wreckloud
 * @since 2026-10-13
 */
class GroupRtcAdmissionServiceTests {
    private static final String SECRET = "test-secret-at-least-32-characters";
    private final UUID groupId = UUID.randomUUID();
    private final UUID roomKey = UUID.randomUUID();
    private final UUID userId = UUID.randomUUID();
    private final GroupMapper groups = mock(GroupMapper.class);
    private final GroupRtcAccessService rtc = mock(GroupRtcAccessService.class);
    private final SharedVoiceTimeService sharedTime = mock(SharedVoiceTimeService.class);
    private final VoiceSessionService sessions = mock(VoiceSessionService.class);
    private final LiveKitProperties properties = new LiveKitProperties(
            "wss://localhost:8443", "http://localhost:7990", "test-key", SECRET);
    private final GroupRtcAdmissionService admission = new GroupRtcAdmissionService(groups, properties, rtc, sharedTime,
            sessions, new LocalRtcTokenService(properties, mock(GroupService.class), Clock.systemUTC()), mock(VoiceGroupService.class));

    @Test
    void acceptsCurrentMemberUsingQueryOrBearerCredential() {
        when(groups.lockRtcGroup(roomKey)).thenReturn(groupId.toString());
        when(groups.memberExists(groupId, userId)).thenReturn(true);
        String token = token(SECRET, "test-key", Instant.now().plusSeconds(600), roomKey, userId);
        admission.requireMember(null, token, null);
        admission.requireMember("Bearer " + token, "irrelevant-query-value", null);
        verify(groups, org.mockito.Mockito.times(2)).memberExists(groupId, userId);
    }

    @Test
    void upgradedGatewayPreservesSingleDeviceTokenUntilCutover() {
        when(groups.lockRtcGroup(roomKey)).thenReturn(groupId.toString());
        when(groups.memberExists(groupId, userId)).thenReturn(true);
        String token = token(SECRET, "test-key", Instant.now().plusSeconds(600), roomKey, userId);
        var response = new GroupRtcAdmissionController(admission).checkAccess(null, token, "2");
        assertThat(response.getHeaders().getFirst("Authorization")).isEqualTo("Bearer " + token);
    }

    @Test
    void multiDeviceRequiresNewGatewayAndReplacesMediaGrantsBeforeActivation() {
        String identity = "user-" + userId + ":" + UUID.randomUUID();
        String room = GroupRtcRooms.roomName(roomKey);
        String token = JWT.create().withIssuer("test-key").withSubject(identity).withClaim("name", "小狼")
                .withExpiresAt(Instant.now().plusSeconds(600))
                .withClaim("video", Map.of("roomJoin", true, "room", room, "canPublish", true, "canSubscribe", true))
                .sign(Algorithm.HMAC256(SECRET));
        when(groups.lockRtcGroup(roomKey)).thenReturn(groupId.toString());
        when(groups.memberExists(groupId, userId)).thenReturn(true);
        when(sessions.enabled()).thenReturn(true);
        when(sessions.admit(userId, roomKey, identity)).thenReturn(true);
        var controller = new GroupRtcAdmissionController(admission);
        assertThatThrownBy(() -> controller.checkAccess(null, token, null)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> controller.checkAccess(null, token, "1")).isInstanceOf(AuthException.class);

        var response = controller.checkAccess("Bearer " + token, null, "2");
        verify(sessions).admit(userId, roomKey, identity);
        String authorization = response.getHeaders().getFirst("Authorization");
        assertThat(authorization).startsWith("Bearer ");
        var handshake = JWT.require(Algorithm.HMAC256(SECRET)).withIssuer("test-key").build()
                .verify(authorization.substring(7));
        assertThat(handshake.getSubject()).isEqualTo(identity);
        assertThat(handshake.getClaim("video").asMap()).containsAllEntriesOf(Map.of(
                "room", room, "roomJoin", true, "hidden", true, "canPublish", false,
                "canSubscribe", false, "canPublishData", false, "canUpdateOwnMetadata", false));
    }

    @Test
    void rejectsRemovedMemberEvenWhenSignedTokenHasNotExpired() {
        when(groups.lockRtcGroup(roomKey)).thenReturn(groupId.toString());
        String token = token(SECRET, "test-key", Instant.now().plusSeconds(600), roomKey, userId);
        assertThatThrownBy(() -> admission.requireMember(null, token, null)).isInstanceOf(AuthException.class)
                .hasMessage("你已不在此群，无法连接语音");
    }

    @Test
    void rejectsMissingDissolvedOrLegacyRoom() {
        String token = token(SECRET, "test-key", Instant.now().plusSeconds(600), roomKey, userId);
        assertThatThrownBy(() -> admission.requireMember(null, token, null)).isInstanceOf(AuthException.class)
                .hasMessage("你已不在此群，无法连接语音");
    }

    @Test
    void rejectsInvalidIssuerSignatureAndExpiredTokensBeforeReadingMembership() {
        for (String token : new String[] {
                token("forged-key", "test-key", Instant.now().plusSeconds(60), roomKey, userId),
                token(SECRET, "other-key", Instant.now().plusSeconds(60), roomKey, userId),
                token(SECRET, "test-key", Instant.now().minusSeconds(1), roomKey, userId),
                "not-a-jwt"}) {
            assertThatThrownBy(() -> admission.requireMember(null, token, null)).isInstanceOf(AuthException.class);
        }
        verifyNoInteractions(groups);
    }

    @Test
    void requiresExpirationAndRoomJoinGrantWithCanonicalIdentity() {
        for (String token : new String[] {
                JWT.create().withIssuer("test-key").withSubject("user-" + userId)
                        .withClaim("video", Map.of("roomJoin", true, "room", "lycan-sync-group-" + roomKey))
                        .sign(Algorithm.HMAC256(SECRET)),
                JWT.create().withIssuer("test-key").withSubject("user-1-1-1-1-1")
                        .withExpiresAt(Instant.now().plusSeconds(60))
                        .withClaim("video", Map.of("roomJoin", true, "room", "lycan-sync-group-" + roomKey))
                        .sign(Algorithm.HMAC256(SECRET)),
                JWT.create().withIssuer("test-key").withSubject("user-" + userId)
                        .withExpiresAt(Instant.now().plusSeconds(60))
                        .withClaim("video", Map.of("roomJoin", false, "room", "lycan-sync-group-" + roomKey))
                        .sign(Algorithm.HMAC256(SECRET))}) {
            assertThatThrownBy(() -> admission.requireMember(null, token, null)).isInstanceOf(AuthException.class);
        }
        verifyNoInteractions(groups);
    }

    @Test
    void doesNotFallBackToQueryWhenAuthorizationHeaderIsInvalid() {
        assertThatThrownBy(() -> admission.requireMember("Basic invalid",
                token(SECRET, "test-key", Instant.now().plusSeconds(60), roomKey, userId), null))
                .isInstanceOf(AuthException.class);
        verifyNoInteractions(groups);
    }

    private String token(String secret, String issuer, Instant expiry, UUID key, UUID member) {
        return JWT.create().withIssuer(issuer).withSubject("user-" + member).withExpiresAt(expiry)
                .withClaim("video", Map.of("roomJoin", true, "room", "lycan-sync-group-" + key))
                .sign(Algorithm.HMAC256(secret));
    }

    @Test
    void signedLateJoinEventDisconnectsOnlyRemovedParticipant() throws Exception {
        when(groups.lockRtcGroup(roomKey)).thenReturn(groupId.toString());
        String body = joinedEvent();
        admission.acceptEvent(body, eventToken(body));
        verify(rtc).removeIdentity(roomKey, "user-" + userId);
    }

    @Test
    void signedJoinEventKeepsCurrentMemberConnected() throws Exception {
        when(groups.lockRtcGroup(roomKey)).thenReturn(groupId.toString());
        when(groups.memberExists(groupId, userId)).thenReturn(true);
        String body = joinedEvent();
        admission.acceptEvent(body, eventToken(body));
        verifyNoInteractions(rtc);
    }

    @Test
    void forgedOrAlteredWebhookCannotTriggerParticipantRemoval() throws Exception {
        String body = joinedEvent();
        assertThatThrownBy(() -> admission.acceptEvent(body, "forged"))
                .isInstanceOf(AuthException.class);
        String signature = eventToken(body);
        assertThatThrownBy(() -> admission.acceptEvent(body + " ", signature))
                .isInstanceOf(AuthException.class);
        verifyNoInteractions(groups, rtc);
    }

    private String joinedEvent() {
        return "{\"event\":\"participant_joined\",\"room\":{\"name\":\"lycan-sync-group-" + roomKey
                + "\"},\"participant\":{\"identity\":\"user-" + userId + "\"}}";
    }

    @Test
    void signedEventsRecordOnlyAuthorizedJoinAndMatchingLeave() throws Exception {
        when(groups.lockRtcGroup(roomKey)).thenReturn(groupId.toString());
        when(groups.memberExists(groupId, userId)).thenReturn(true);
        String body = "{\"event\":\"participant_joined\",\"createdAt\":1793577600,\"room\":{\"sid\":\"RM_test\",\"name\":\"lycan-sync-group-"
                + roomKey + "\"},\"participant\":{\"sid\":\"PA_test\",\"identity\":\"user-" + userId + "\"}}";
        admission.acceptEvent(body, eventToken(body));
        verify(sharedTime).joined("RM_test", "PA_test", userId, Instant.ofEpochSecond(1793577600));
        String leave = body.replace("participant_joined", "participant_left");
        admission.acceptEvent(leave, eventToken(leave));
        verify(sharedTime).left("RM_test", "PA_test", null, Instant.ofEpochSecond(1793577600));
    }

    @Test
    void onlyVisibleGrantedMediaStartsTimeWhenConnectionFollowsAuthorization() throws Exception {
        String identity = "user-" + userId + ":" + UUID.randomUUID();
        when(groups.lockRtcGroup(roomKey)).thenReturn(groupId.toString());
        when(groups.memberExists(groupId, userId)).thenReturn(true);
        when(sessions.enabled()).thenReturn(true);
        when(sessions.authorized(userId, roomKey, identity)).thenReturn(true);
        String joined = """
                {"event":"participant_joined","createdAt":1793577600,"room":{"sid":"RM_test","name":"%s"},
                 "participant":{"sid":"PA_test","identity":"%s","permission":{"canSubscribe":true,"hidden":false}}}
                """.formatted(GroupRtcRooms.roomName(roomKey), identity);
        String hidden = joined.replace("false", "true");
        String pending = joined.replace("true", "false");
        admission.acceptEvent(hidden, eventToken(hidden));
        admission.acceptEvent(pending, eventToken(pending));
        verifyNoInteractions(sharedTime);
        String earlyLeave = hidden.replace("participant_joined", "participant_left");
        admission.acceptEvent(earlyLeave, eventToken(earlyLeave));
        verify(sharedTime).left("RM_test", "PA_test", null, Instant.ofEpochSecond(1793577600));
        admission.acceptEvent(joined, eventToken(joined));
        verify(sharedTime).joined("RM_test", "PA_test", userId, Instant.ofEpochSecond(1793577600));
        String leave = joined.replace("participant_joined", "participant_left");
        admission.acceptEvent(leave, eventToken(leave));
        verify(sharedTime).left("RM_test", "PA_test", userId, Instant.ofEpochSecond(1793577600));
    }

    private String eventToken(String body) throws Exception {
        String digest = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-256")
                .digest(body.getBytes(StandardCharsets.UTF_8)));
        return JWT.create().withIssuer("test-key").withExpiresAt(Instant.now().plusSeconds(60))
                .withClaim("sha256", digest).sign(Algorithm.HMAC256(SECRET));
    }
}
