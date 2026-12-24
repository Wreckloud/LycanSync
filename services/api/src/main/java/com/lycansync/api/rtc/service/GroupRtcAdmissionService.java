package com.lycansync.api.rtc.service;

import com.auth0.jwt.JWT;
import com.auth0.jwt.JWTVerifier;
import com.auth0.jwt.algorithms.Algorithm;
import com.auth0.jwt.exceptions.JWTVerificationException;
import com.auth0.jwt.interfaces.DecodedJWT;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.rtc.config.LiveKitProperties;
import io.livekit.server.WebhookReceiver;
import livekit.LivekitWebhook;
import org.springframework.context.annotation.Profile;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Pattern;

/**
 * 信令连接入口重新核验签名与当前成员资格，不信任仍有效的旧入房凭证。
 *
 * @author Wreckloud
 * @since 2026-10-13
 */
@Service
@Profile({"rtc-local", "rtc-server"})
public class GroupRtcAdmissionService {

    private static final Pattern UUID_TEXT = Pattern.compile(
            "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}");

    private final GroupMapper groups;
    private final JWTVerifier verifier;
    private final WebhookReceiver webhooks;
    private final GroupRtcAccessService rtcAccess;
    private final SharedVoiceTimeService sharedTime;
    private final VoiceSessionService sessions;
    private final LocalRtcTokenService tokens;
    private final VoiceGroupService voiceGroups;

    public GroupRtcAdmissionService(GroupMapper groups, LiveKitProperties properties, GroupRtcAccessService rtcAccess,
                                    SharedVoiceTimeService sharedTime, VoiceSessionService sessions,
                                    LocalRtcTokenService tokens, VoiceGroupService voiceGroups) {
        this.groups = groups;
        this.rtcAccess = rtcAccess;
        this.sharedTime = sharedTime;
        this.sessions = sessions;
        this.tokens = tokens;
        this.voiceGroups = voiceGroups;
        this.verifier = JWT.require(Algorithm.HMAC256(properties.getApiSecret()))
                .withIssuer(properties.getApiKey()).withClaimPresence("exp").build();
        this.webhooks = new WebhookReceiver(properties.getApiKey(), properties.getApiSecret());
    }

    @Transactional
    public void acceptEvent(String body, String authorization) {
        LivekitWebhook.WebhookEvent event;
        try {
            event = webhooks.receive(body, authorization);
        } catch (JWTVerificationException | IllegalArgumentException exception) {
            throw invalidToken();
        }
        if (!event.getRoom().getName().startsWith(GroupRtcRooms.ROOM_PREFIX)) return;
        String roomSid = event.getRoom().getSid();
        var participant = event.getParticipant();
        String participantSid = participant.getSid();
        String identity = participant.getIdentity();
        if (event.getCreatedAt() > 0 && !roomSid.isBlank()) {
            Instant at = Instant.ofEpochSecond(event.getCreatedAt());
            if ("room_finished".equals(event.getEvent())) { sharedTime.roomFinished(roomSid, at); return; }
            if ("participant_left".equals(event.getEvent()) && !participantSid.isBlank()) {
                UUID authorizedUser = identity.contains(":") && SharedVoiceTimeService.mediaAllowed(participant)
                        ? GroupRtcRooms.userId(identity) : null;
                if (!event.getRoom().getMetadata().isBlank()) {
                    String room = event.getRoom().getName();
                    voiceGroups.left(identifier(room, GroupRtcRooms.ROOM_PREFIX), room, roomSid, identity);
                }
                sharedTime.left(roomSid, participantSid, authorizedUser, at);
                sessions.left(roomSid, participantSid, at);
                return;
            }
        }
        if (!"participant_joined".equals(event.getEvent())) return;
        UUID roomKey = identifier(event.getRoom().getName(), GroupRtcRooms.ROOM_PREFIX);
        UUID userId = userId(identity);
        String groupId = groups.lockRtcGroup(roomKey);
        // 入房是外部异步操作：复核网关放行后、真正入房前发生的撤权，不轮询或重建房间。
        if (groupId == null || !groups.memberExists(UUID.fromString(groupId), userId) || groups.restricted(userId)
                || (sessions.enabled() && !sessions.authorized(userId, roomKey, identity))) {
            // 迟到事件只移除当时那次加入，不能按账号移除新的连接。
            rtcAccess.removeIdentity(roomKey, identity);
        } else if (SharedVoiceTimeService.mediaAllowed(participant)
                && !roomSid.isBlank() && !participantSid.isBlank() && event.getCreatedAt() > 0) {
            sharedTime.joined(roomSid, participantSid, userId, Instant.ofEpochSecond(event.getCreatedAt()));
        }
    }

    @Transactional
    public String requireMember(String authorization, String queryToken, String gateway) {
        String token = queryToken;
        // 与 LiveKit 一致：Authorization 优先，不能通过第二份查询凭据绕过无效的认证头。
        if (authorization != null && !authorization.isBlank()) {
            if (!authorization.startsWith("Bearer ")) throw invalidToken();
            token = authorization.substring(7);
        }
        if (token == null || token.isBlank() || token.length() > 8192) throw invalidToken();
        UUID roomKey;
        UUID userId;
        DecodedJWT claims;
        try {
            claims = verifier.verify(token);
            Map<String, Object> video = claims.getClaim("video").asMap();
            if (video == null || !Boolean.TRUE.equals(video.get("roomJoin"))) throw invalidToken();
            roomKey = identifier((String) video.get("room"), GroupRtcRooms.ROOM_PREFIX);
            userId = userId(claims.getSubject());
        } catch (JWTVerificationException | IllegalArgumentException | ClassCastException exception) {
            // 不向客户端或日志回显凭据、签名及解析异常。
            throw invalidToken();
        }
        String groupId = groups.lockRtcGroup(roomKey);
        if (groupId == null || !groups.memberExists(UUID.fromString(groupId), userId) || groups.restricted(userId)) {
            throw new AuthException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED,
                    "你已不在此群，无法连接语音");
        }
        if (!sessions.enabled()) return token;
        if (!"2".equals(gateway) || !sessions.admit(userId, roomKey, claims.getSubject())) throw invalidToken();
        // 刷新凭证可能已包含媒体权限，代理只转发重新签发的无媒体权限凭证。
        return tokens.handshake(roomKey, claims.getSubject(), claims.getClaim("name").asString(), Instant.now()).token();
    }

    private UUID userId(String identity) {
        UUID id = GroupRtcRooms.userId(identity);
        if (id == null || !sessions.enabled() && identity.contains(":")) throw invalidToken();
        return id;
    }

    private UUID identifier(String value, String prefix) {
        if (value == null || !value.startsWith(prefix)) throw invalidToken();
        String id = value.substring(prefix.length());
        if (!UUID_TEXT.matcher(id).matches()) throw invalidToken();
        return UUID.fromString(id);
    }

    private AuthException invalidToken() {
        return new AuthException(HttpStatus.UNAUTHORIZED, ApiErrorCode.INVALID_AUTHORIZATION,
                "加入语音的授权已失效，请重新加入。");
    }
}
