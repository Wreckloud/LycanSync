package com.lycansync.api.rtc.service;

import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.rtc.exception.RtcServiceUnavailableException;
import com.lycansync.api.rtc.mapper.VoiceSessionMapper;
import com.lycansync.api.rtc.model.VoiceSession;
import io.livekit.server.RoomServiceClient;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.time.Duration;
import java.time.Instant;
import java.util.HashSet;
import java.util.List;
import java.util.UUID;

/**
 * 只断开被撤权成员；解散或清理迁移前的公开房间时才结束整个房间。
 *
 * @author Wreckloud
 * @since 2026-10-12
 */
@Service
public class GroupRtcAccessService {
    private static final Duration REVOCATION_TIMEOUT = Duration.ofSeconds(10);
    private final ObjectProvider<RoomServiceClient> clients;
    private final GroupMapper groups;
    private final VoiceSessionMapper voiceSessions;
    private final boolean multiDevice;

    public GroupRtcAccessService(ObjectProvider<RoomServiceClient> clients, GroupMapper groups,
                                 VoiceSessionMapper voiceSessions,
                                 @Value("${lycansync.multi-device.enabled:false}") boolean multiDevice) {
        this.clients = clients;
        this.groups = groups;
        this.voiceSessions = voiceSessions;
        this.multiDevice = multiDevice;
    }

    @EventListener(ApplicationReadyEvent.class)
    public void closeObsoleteRooms() {
        RoomServiceClient client = clients.getIfAvailable();
        if (client == null) return;
        try {
            var response = client.listRooms().execute();
            if (!response.isSuccessful() || response.body() == null) {
                throw new RtcServiceUnavailableException("无法核对旧语音房间");
            }
            // 先枚举，再读当前键，不能用迁移前的公开房间继续传送媒体。
            var validNames = new HashSet<String>();
            groups.findRtcRoomKeys().forEach(key -> validNames.add(GroupRtcRooms.roomName(UUID.fromString(key))));
            for (var room : response.body()) {
                if (room.getName().startsWith(GroupRtcRooms.ROOM_PREFIX) && !validNames.contains(room.getName())) {
                    String key = room.getName().substring(GroupRtcRooms.ROOM_PREFIX.length());
                    closeRoom(UUID.fromString(key));
                }
            }
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("无法核对旧语音房间", exception);
        }
    }

    public void removeParticipant(UUID roomKey, UUID userId) {
        removeParticipantFromRooms(List.of(roomKey), userId, REVOCATION_TIMEOUT);
    }

    public void removeParticipantFromRooms(List<UUID> roomKeys, UUID userId, Duration timeout) {
        RoomServiceClient client = clients.getIfAvailable();
        if (client == null) return;
        // 调用方传入剩余预算，数据库等待不能使多群撤权重新获得完整十秒。
        long deadline = System.nanoTime() + timeout.toNanos();
        if (multiDevice) {
            VoiceSession call = voiceSessions.lock(userId);
            if (call != null && call.state() != VoiceSession.State.IDLE && roomKeys.contains(call.roomKey())) {
                revoke(call);
                removeIdentity(call.roomKey(), call.identity(), deadline);
            }
            return;
        }
        for (UUID roomKey : roomKeys) removeIdentity(roomKey, "user-" + userId, deadline);
    }

    private void revoke(VoiceSession call) {
        if (call.state() == VoiceSession.State.GRANTING) {
            throw new RtcServiceUnavailableException("语音正在确认连接，请稍后重试");
        }
        voiceSessions.stop(call, Instant.now());
    }

    void removeIdentity(UUID roomKey, String identity) {
        removeIdentity(roomKey, identity, System.nanoTime() + REVOCATION_TIMEOUT.toNanos());
    }

    private void removeIdentity(UUID roomKey, String identity, long deadline) {
        RoomServiceClient client = clients.getObject();
        try {
            var request = client.removeParticipant(GroupRtcRooms.roomName(roomKey), identity);
            request.timeout().deadlineNanoTime(deadline);
            var response = request.execute();
            if (!response.isSuccessful() && response.code() != 404) {
                throw new RtcServiceUnavailableException("未能断开该成员的语音，请稍后重试");
            }
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("无法断开该成员的语音，请稍后重试", exception);
        }
    }

    public void closeRoom(UUID roomKey) {
        RoomServiceClient client = clients.getIfAvailable();
        // 未启用 RTC 的后端没有外部房间资源。
        if (client == null) return;
        if (multiDevice) voiceSessions.lockRoom(roomKey).forEach(this::revoke);
        try {
            var response = client.deleteRoom(GroupRtcRooms.roomName(roomKey)).execute();
            if (!response.isSuccessful() && response.code() != 404) {
                throw new RtcServiceUnavailableException("语音房间未能结束，请稍后重试");
            }
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("无法结束语音房间，请稍后重试", exception);
        }
    }
}
