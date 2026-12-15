package com.lycansync.api.rtc.service;

import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.group.service.GroupService;
import com.lycansync.api.rtc.config.LiveKitProperties;
import com.lycansync.api.rtc.dto.RtcTokenResponse;
import io.livekit.server.AccessToken;
import io.livekit.server.CanPublish;
import io.livekit.server.CanPublishData;
import io.livekit.server.CanPublishSources;
import io.livekit.server.CanSubscribe;
import io.livekit.server.CanUpdateOwnMetadata;
import io.livekit.server.Hidden;
import io.livekit.server.RoomJoin;
import io.livekit.server.RoomName;
import lombok.RequiredArgsConstructor;
import org.springframework.context.annotation.Profile;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Date;
import java.util.List;
import java.util.UUID;

/**
 * 本机调试与独立服务器共用的 RTC 入房凭证签发服务。
 *
 * @author Wreckloud
 * @since 2026-09-03
 */
@Service
@Profile({"rtc-local", "rtc-server"})
@RequiredArgsConstructor
public class LocalRtcTokenService {

    private static final Duration TOKEN_TTL = Duration.ofMinutes(10);

    private final LiveKitProperties liveKitProperties;
    private final GroupService groupService;
    private final Clock systemClock;

    @Transactional
    public RtcTokenResponse issueToken(UUID groupId, AuthenticatedUser user) {
        UUID roomKey = groupService.lockMemberRoomKey(groupId, user);
        return sign(roomKey, "user-" + user.id(), user.nickname(), Instant.now(systemClock), false);
    }

    RtcTokenResponse handshake(UUID roomKey, String identity, String name, Instant issuedAt) {
        return sign(roomKey, identity, name, issuedAt, true);
    }

    private RtcTokenResponse sign(UUID roomKey, String participantIdentity, String name, Instant at, boolean pending) {
        Instant issuedAt = at.truncatedTo(ChronoUnit.SECONDS);
        Instant expiresAt = issuedAt.plus(TOKEN_TTL);

        // 独立房间键隔离迁移前的公开测试房间；成员变更不再重建正在通话的房间。
        String roomName = GroupRtcRooms.roomName(roomKey);
        AccessToken accessToken = new AccessToken(
                liveKitProperties.getApiKey(), liveKitProperties.getApiSecret());
        accessToken.setIdentity(participantIdentity);
        accessToken.setName(name);
        accessToken.setNotBefore(Date.from(issuedAt));
        accessToken.setExpiration(Date.from(expiresAt));
        accessToken.addGrants(new RoomJoin(true), new RoomName(roomName),
                new CanPublish(!pending), new CanSubscribe(!pending),
                new CanPublishData(!pending), new CanUpdateOwnMetadata(!pending));
        // 信令预检和实际连接之间可以发生接管。多端必须等服务端确认 SID 后再开放媒体。
        if (pending) accessToken.addGrants(new Hidden(true));
        else accessToken.addGrants(new CanPublishSources(List.of("microphone", "screen_share", "screen_share_audio")));

        return new RtcTokenResponse(
                liveKitProperties.getServerUrl(), roomName, participantIdentity,
                accessToken.toJwt(), expiresAt);
    }
}
