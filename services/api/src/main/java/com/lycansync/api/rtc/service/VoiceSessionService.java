package com.lycansync.api.rtc.service;

import com.lycansync.api.auth.event.SessionsRevokedEvent;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.service.GroupService;
import com.lycansync.api.rtc.dto.LocalRtcTokenRequest;
import com.lycansync.api.rtc.dto.RtcTokenResponse;
import com.lycansync.api.rtc.dto.VoiceSessionRequest;
import com.lycansync.api.rtc.dto.VoiceSessionResponse;
import com.lycansync.api.rtc.exception.RtcServiceUnavailableException;
import com.lycansync.api.rtc.mapper.VoiceSessionMapper;
import com.lycansync.api.rtc.model.VoiceSession;
import io.livekit.server.RoomServiceClient;
import livekit.LivekitModels.ParticipantInfo;
import livekit.LivekitModels.ParticipantPermission;
import livekit.LivekitModels.TrackSource;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Profile;
import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpStatus;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.transaction.support.TransactionTemplate;

import java.io.IOException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;

import static com.lycansync.api.rtc.model.VoiceSession.State.ACTIVE;
import static com.lycansync.api.rtc.model.VoiceSession.State.GRANTING;
import static com.lycansync.api.rtc.model.VoiceSession.State.IDLE;
import static com.lycansync.api.rtc.model.VoiceSession.State.STOPPING;
import static com.lycansync.api.rtc.model.VoiceSession.State.WAITING;

/**
 * 每个账号只允许一个入房代次获得媒体权限。登录与聊天不依赖语音状态。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Service
@Profile({"rtc-local", "rtc-server"})
@RequiredArgsConstructor
@Slf4j
public class VoiceSessionService {
    private static final int CLEANUP_BATCH = 50;
    private static final Duration CLEANUP_SLICE = Duration.ofSeconds(5);
    private static final Duration WARNING_INTERVAL = Duration.ofMinutes(5);
    private static final Duration JOIN_TIMEOUT = Duration.ofSeconds(45);
    private static final ParticipantPermission MEDIA = ParticipantPermission.newBuilder()
            .setCanPublish(true).setCanSubscribe(true).setCanPublishData(true).setCanUpdateMetadata(true)
            .addAllCanPublishSources(List.of(TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO))
            .build();

    private final VoiceSessionMapper sessions;
    private final GroupService groups;
    private final GroupRtcAccessService access;
    private final LocalRtcTokenService tokens;
    private final RoomServiceClient rooms;
    private final SharedVoiceTimeService sharedTime;
    private final TransactionTemplate transactions;
    private final Clock clock;
    @Value("${lycansync.multi-device.enabled:false}")
    private boolean enabled;
    private UUID cleanupCursor;
    private Instant nextCleanupWarning = Instant.MIN;

    public boolean enabled() {
        return enabled;
    }

    @Transactional
    public VoiceSessionResponse current(AuthenticatedUser user) {
        UUID sessionId = sessionId(user);
        var call = sessions.find(user.id());
        if (call == null || call.state() == IDLE) {
            return new VoiceSessionResponse(call == null ? 0 : call.version(), "IDLE", null, false, null);
        }
        return new VoiceSessionResponse(call.version(), call.state().name(), call.groupId(),
                sessionId.equals(call.sessionId()), sessions.deviceName(call.sessionId()));
    }

    public RtcTokenResponse join(AuthenticatedUser user, LocalRtcTokenRequest request) {
        if (request.operationId() == null || request.version() == null || request.version() < 0) {
            throw new AuthException(HttpStatus.BAD_REQUEST, ApiErrorCode.INVALID_REQUEST, "请更新客户端后再加入语音。");
        }
        var pending = transactions.execute(status -> {
            UUID roomKey = groups.lockMemberRoomKey(request.groupId(), user);
            UUID sessionId = sessionId(user);
            sessions.initialize(user.id());
            var call = sessions.lock(user.id());
            if (request.operationId().equals(call.operationId())) {
                if (!sessionId.equals(call.sessionId()) || !roomKey.equals(call.roomKey()) || !admissible(call)) {
                    throw changed();
                }
                return call;
            }
            if (request.version() != call.version() || call.state() == GRANTING) throw changed();
            if (call.state() == IDLE) return reserve(user, sessionId, request, roomKey);
            // 先提交禁止重连的状态。即使随后 API 重启，旧授权也不能重新入房。
            if (sessions.stop(call, now()) != 1) throw changed();
            return sessions.lock(user.id());
        });
        if (pending.state() == STOPPING) {
            access.disconnect(pending);
            pending = transactions.execute(status -> {
                UUID roomKey = groups.lockMemberRoomKey(request.groupId(), user);
                UUID sessionId = sessionId(user);
                var previous = sessions.lock(user.id());
                if (previous.state() != STOPPING || previous.version() != request.version() + 1) throw changed();
                return reserve(user, sessionId, request, roomKey);
            });
        }
        return tokens.handshake(pending.roomKey(), pending.identity(), user.nickname(), pending.issuedAt());
    }

    private VoiceSession reserve(AuthenticatedUser user, UUID sessionId, LocalRtcTokenRequest request, UUID roomKey) {
        sessions.reserve(user.id(), sessionId, request.groupId(), roomKey, request.operationId(), now());
        return sessions.lock(user.id());
    }

    boolean admit(UUID userId, UUID roomKey, String identity) {
        // 网关每次转发只用一次。与开始授权争用同一行，不能在 GRANTING 后再放行旧身份。
        var call = sessions.find(userId);
        return authorized(call, roomKey, identity) && admissible(call) && sessions.admit(call) == 1;
    }

    boolean authorized(UUID userId, UUID roomKey, String identity) {
        // 已放行的连接可能在授权期间才收到入房事件，不能按新预检拒绝。
        return authorized(sessions.find(userId), roomKey, identity);
    }

    private boolean authorized(VoiceSession call, UUID roomKey, String identity) {
        return call != null && !call.cancelled() && roomKey.equals(call.roomKey()) && identity.equals(call.identity())
                && (admissible(call) || call.state() == GRANTING) && sessions.valid(call, now());
    }

    private boolean admissible(VoiceSession call) {
        return call.state() == ACTIVE || (call.state() == WAITING && now().isBefore(call.changedAt().plus(JOIN_TIMEOUT)));
    }

    public void activate(AuthenticatedUser user, VoiceSessionRequest request) {
        if (!enabled || request.participantSid() == null || request.participantSid().isBlank()) throw changed();
        var call = sessions.find(user.id());
        if (call == null || !request.operationId().equals(call.operationId()) || !admissible(call)) throw changed();
        ParticipantInfo participant = participant(call);
        if (participant == null || !participant.getSid().equals(request.participantSid())) throw changed();
        // 先查齐所需信息，避免授权生效后还因查房失败留下无法判断的结果。
        String roomSid = roomSid(call);
        var granting = transactions.execute(status -> {
            groups.lockMemberRoomKey(call.groupId(), user);
            UUID sessionId = sessionId(user);
            var current = sessions.lock(user.id());
            if (!sessionId.equals(current.sessionId()) || call.version() != current.version()
                    || !admissible(current)) throw changed();
            if (current.state() == ACTIVE && participant.getSid().equals(current.participantSid())) return current;
            // 外部授权完成前不能开始接管。超时或重启后也不能猜测这次写入没有生效。
            if (sessions.grant(current, participant.getSid(), now()) != 1) throw changed();
            return sessions.lock(user.id());
        });
        if (granting.state() == ACTIVE) return;
        String room = GroupRtcRooms.roomName(granting.roomKey());
        try {
            var updated = rooms.updateParticipant(room, granting.identity(), null, null, MEDIA).execute();
            if (updated.code() == 404) {
                stop(granting);
                throw changed();
            }
            if (updated.code() == 400 || updated.code() == 401 || updated.code() == 403) {
                stop(granting);
                throw unavailable();
            }
            if (!updated.isSuccessful() || updated.body() == null) {
                throw unavailable();
            }
            var permission = updated.body().getPermission();
            if (!permission.getCanSubscribe() || !permission.getCanPublish() || !permission.getCanPublishData()
                    || permission.getHidden()) {
                stop(granting);
                throw unavailable();
            }
            finishGrant(granting, updated.body(), roomSid);
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("无法确认语音权限，请稍后重试", exception);
        }
    }

    private String roomSid(VoiceSession call) {
        String name = GroupRtcRooms.roomName(call.roomKey());
        try {
            var result = rooms.listRooms(List.of(name)).execute();
            if (!result.isSuccessful() || result.body() == null) throw unavailable();
            return result.body().stream().filter(room -> room.getName().equals(name))
                    .map(room -> room.getSid()).filter(sid -> !sid.isBlank()).findFirst().orElseThrow(VoiceSessionService::unavailable);
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("无法确认当前语音房间", exception);
        }
    }

    private void finishGrant(VoiceSession granting, ParticipantInfo granted, String roomSid) {
        // 与撤销登录互斥提交，避免撤销回调只看到 GRANTING，随后又被写回 ACTIVE。
        boolean activated = granted.getSid().equals(granting.participantSid()) && Boolean.TRUE.equals(
                transactions.execute(status -> sessions.valid(granting, now())
                        && sessions.activate(granting, roomSid, now()) == 1));
        if (!activated) {
            stop(granting);
            throw changed();
        }
        sharedTime.activated(roomSid, granted, granting.userId(), now());
    }

    public void leave(AuthenticatedUser user, UUID operationId) {
        var call = transactions.execute(status -> {
            UUID sessionId = sessionId(user);
            var current = sessions.lock(user.id());
            if (current == null || current.state() == IDLE || current.state() == STOPPING || !sessionId.equals(current.sessionId())
                    || !operationId.equals(current.operationId())) return null;
            if (current.state() == GRANTING) {
                sessions.cancelGrant(current);
                return null;
            }
            if (sessions.stop(current, now()) != 1) throw changed();
            return current;
        });
        if (call != null) finishStop(call);
    }

    private void stop(VoiceSession call) {
        if (sessions.stop(call, now()) != 1) return;
        finishStop(call);
    }

    private void finishStop(VoiceSession call) {
        access.disconnect(call);
        var stopped = sessions.find(call.userId());
        if (stopped.version() == call.version() + 1) sessions.close(stopped, now());
    }

    private ParticipantInfo participant(VoiceSession call) {
        try {
            var result = rooms.getParticipant(GroupRtcRooms.roomName(call.roomKey()), call.identity()).execute();
            if (result.code() == 404) return null;
            if (!result.isSuccessful() || result.body() == null) throw unavailable();
            return result.body();
        } catch (IOException exception) {
            throw new RtcServiceUnavailableException("无法确认当前语音连接", exception);
        }
    }

    @TransactionalEventListener
    public void revoked(SessionsRevokedEvent event) {
        if (!enabled) return;
        var call = sessions.find(event.userId());
        if (call != null && call.state() != IDLE && !sessions.valid(call, now())) {
            // 提交回调只结束外部连接，持久化收尾由定时核对负责。
            try {
                access.disconnect(call);
            } catch (RtcServiceUnavailableException exception) {
                log.warn("撤销登录时语音未能断开，将重新核对：generation={}", call.generation());
            }
        }
    }

    void left(String roomSid, String participantSid, Instant at) {
        if (enabled) sessions.left(roomSid, participantSid, at);
    }

    void observedRooms(List<String> rooms, Instant at) {
        if (enabled) sessions.missingRooms(rooms, at);
    }

    void observedMembers(String roomSid, List<ParticipantInfo> participants, Instant at) {
        if (enabled) sessions.missingMembers(roomSid, participants.stream().map(ParticipantInfo::getSid).toList(), at);
    }

    @Scheduled(fixedDelay = 15000, initialDelay = 15000, scheduler = "sharedVoiceScheduler")
    public synchronized void expire() {
        if (!enabled) return;
        Instant at = now();
        long start = System.nanoTime();
        // 只用游标分摊扫描工作。进程重启从头复查，授权和撤权仍以数据库为准。
        var page = sessions.expired(at, at.minus(JOIN_TIMEOUT), cleanupCursor, CLEANUP_BATCH);
        int checked = 0;
        int unknown = 0;
        int failed = 0;
        String failureType = "无";
        for (var call : page) {
            try {
                if (call.state() == GRANTING) {
                    if (!cleanupGrant(call)) unknown++;
                } else {
                    stop(call);
                }
            } catch (DataAccessException | RtcServiceUnavailableException exception) {
                failed++;
                failureType = exception.getClass().getSimpleName();
            }
            cleanupCursor = call.userId();
            checked++;
            // 与计时共用调度器。单次外部请求有独立超时，超出本轮预算不再开始下一条。
            if (System.nanoTime() - start >= CLEANUP_SLICE.toNanos()) break;
        }
        if (checked == page.size() && checked < CLEANUP_BATCH) cleanupCursor = null;
        if (unknown + failed > 0 && !at.isBefore(nextCleanupWarning)) {
            log.warn("本轮语音清理仍有待核对记录，保留互斥并重试：授权未知={}，清理失败={}，最后异常={}",
                    unknown, failed, failureType);
            nextCleanupWarning = at.plus(WARNING_INTERVAL);
        }
    }

    private boolean cleanupGrant(VoiceSession call) {
        if (!call.cancelled() && sessions.cancelGrant(call) != 1) return true;
        // 唯一准入已经由授权前实查的 SID 消耗。先封住再断开并核对离房，
        // 即使授权请求迟到，也没有第二个同身份的在途连接可获得权限。
        if (call.admissions() == 1 && call.participantSid() != null) {
            stop(call);
            return true;
        }
        var granted = participant(call);
        if (granted != null && granted.getSid().equals(call.participantSid())
                && granted.getPermission().getCanSubscribe()) {
            stop(call);
            return true;
        }
        // 迟到的另一条连接可能已拿到媒体权限，撤销它但不能当作原请求的回执。
        if (granted != null && !granted.getPermission().getHidden()) access.disconnect(call);
        return false;
    }

    private UUID sessionId(AuthenticatedUser user) {
        if (!enabled) throw changed();
        String id = sessions.sessionId(user.id(), user.sessionHash(), now());
        if (id == null) throw new AuthException(HttpStatus.UNAUTHORIZED, ApiErrorCode.INVALID_SESSION, "登录已失效，请重新登录。");
        return UUID.fromString(id);
    }

    private Instant now() {
        return Instant.now(clock);
    }

    private static AuthException changed() {
        return new AuthException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST, "语音状态已变化，请重新确认后再加入。");
    }

    private static RtcServiceUnavailableException unavailable() {
        return new RtcServiceUnavailableException("语音连接尚未确认，请稍后重试");
    }
}
