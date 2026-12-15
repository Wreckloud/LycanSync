package com.lycansync.api.rtc.service;

import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.rtc.exception.RtcRevocationPendingException;
import com.lycansync.api.rtc.exception.RtcServiceUnavailableException;
import com.lycansync.api.rtc.mapper.VoiceSessionMapper;
import com.lycansync.api.rtc.model.VoiceSession;
import io.livekit.server.RoomServiceClient;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;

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
                // 提交后按代次断开，媒体故障不能回滚封禁、退群或注销。
                TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                    @Override
                    public void afterCommit() {
                        try {
                            disconnect(call, deadline);
                            checkPendingGrant(call);
                        } catch (RtcServiceUnavailableException exception) {
                            throw new RtcRevocationPendingException(exception);
                        }
                    }
                });
            }
            return;
        }
        for (UUID roomKey : roomKeys) removeIdentity(roomKey, "user-" + userId, deadline);
    }

    private void revoke(VoiceSession call) {
        if (call.state() == VoiceSession.State.GRANTING) {
            // 在途写入仍可能生效。禁止回写 ACTIVE，保留代次供回执或后台核对。
            voiceSessions.cancelGrant(call);
        } else {
            voiceSessions.stop(call, Instant.now());
        }
    }

    private void checkPendingGrant(VoiceSession call) {
        // 当前已离房也不能证明第二条在途连接不会收到迟到的授权。
        if (call.state() == VoiceSession.State.GRANTING && call.admissions() > 1) {
            throw new RtcServiceUnavailableException("旧语音授权结果仍待核实");
        }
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

    void disconnect(VoiceSession call) {
        disconnect(call, System.nanoTime() + REVOCATION_TIMEOUT.toNanos());
    }

    private void disconnect(VoiceSession call, long deadline) {
        removeIdentity(call.roomKey(), call.identity(), deadline);
        var rooms = clients.getObject();
        String room = GroupRtcRooms.roomName(call.roomKey());
        try {
            var participants = rooms.listParticipants(room);
            participants.timeout().deadlineNanoTime(deadline);
            var members = participants.execute();
            if (members.code() == 404) {
                // 同时核对房间不存在，不能把管理路由失效返回的 404 当成已离房。
                verifyRoomClosed(rooms, room, deadline);
                return;
            }
            if (!members.isSuccessful() || members.body() == null
                    || members.body().stream().anyMatch(member -> member.getIdentity().equals(call.identity()))) {
                throw new RtcServiceUnavailableException("暂时无法确认原通话已断开");
            }
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("暂时无法确认原通话已断开", exception);
        }
    }

    public void closeRoom(UUID roomKey) {
        RoomServiceClient client = clients.getIfAvailable();
        // 未启用 RTC 的后端没有外部房间资源。
        if (client == null) return;
        var calls = multiDevice ? voiceSessions.lockRoom(roomKey) : List.<VoiceSession>of();
        calls.forEach(this::revoke);
        try {
            deleteRoom(client, roomKey, !calls.isEmpty());
            calls.forEach(this::checkPendingGrant);
        } catch (RtcServiceUnavailableException exception) {
            if (calls.isEmpty() || !TransactionSynchronizationManager.isSynchronizationActive()) throw exception;
            // 整房删除须在群锁内执行，以免误删解封后新建的房间。失败后只重试旧代次。
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override
                public void afterCommit() {
                    throw new RtcRevocationPendingException(exception);
                }
            });
        }
    }

    private void verifyRoomClosed(RoomServiceClient client, String room, long deadline) throws IOException {
        var lookup = client.listRooms(List.of(room));
        lookup.timeout().deadlineNanoTime(deadline);
        var existing = lookup.execute();
        if (!existing.isSuccessful() || existing.body() == null || !existing.body().isEmpty()) {
            throw new RtcServiceUnavailableException("暂时无法确认原通话已断开");
        }
    }

    private void deleteRoom(RoomServiceClient client, UUID roomKey, boolean verify) {
        try {
            String room = GroupRtcRooms.roomName(roomKey);
            long deadline = System.nanoTime() + REVOCATION_TIMEOUT.toNanos();
            var response = client.deleteRoom(room).execute();
            if (!response.isSuccessful() && response.code() != 404) {
                throw new RtcServiceUnavailableException("语音房间未能结束，请稍后重试");
            }
            if (verify) verifyRoomClosed(client, room, deadline);
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("无法结束语音房间，请稍后重试", exception);
        }
    }
}
