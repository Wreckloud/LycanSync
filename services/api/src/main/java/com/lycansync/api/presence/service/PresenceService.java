package com.lycansync.api.presence.service;

import com.lycansync.api.auth.event.SessionsRevokedEvent;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.presence.dto.DeviceHeartbeatRequest;
import com.lycansync.api.presence.dto.OwnPresenceResponse;
import com.lycansync.api.presence.dto.PresenceHeartbeatRequest;
import com.lycansync.api.presence.dto.PresencePrivacyRequest;
import com.lycansync.api.presence.event.PresenceChangedEvent;
import com.lycansync.api.presence.mapper.PresenceMapper;
import com.lycansync.api.presence.mapper.PresenceMapper.ActiveDevice;
import com.lycansync.api.presence.mapper.PresenceMapper.SessionRun;
import com.lycansync.api.presence.model.PresenceExpiryCandidate;
import com.lycansync.api.presence.model.UserPresence;
import com.lycansync.api.presence.model.UserActivityType;
import com.lycansync.api.presence.model.UserPresenceStatus;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.event.EventListener;
import org.springframework.http.HttpStatus;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.HashSet;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.stream.Collectors;

/**
 * 用户在线状态心跳与查询。
 *
 * @author Wreckloud
 * @since 2026-09-20
 */
@Service
public class PresenceService {

    private static final Duration OFFLINE_THRESHOLD = Duration.ofSeconds(65);

    private final PresenceMapper mapper;
    private final Clock systemClock;
    private final ApplicationEventPublisher events;

    @Value("${lycansync.multi-device.enabled:false}")
    private boolean multiDevice;

    public PresenceService(PresenceMapper mapper, Clock systemClock, ApplicationEventPublisher events) {
        this.mapper = mapper;
        this.systemClock = systemClock;
        this.events = events;
    }

    @Transactional
    public void heartbeat(AuthenticatedUser user, PresenceHeartbeatRequest request) {
        Instant now = Instant.now(systemClock);
        UserPresence previous = mapper.findByUserForUpdate(user.id());
        if (multiDevice || previous != null && previous.privacyVersion() > 0) {
            throw new AuthException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST,
                    "当前客户端无法同步账号展示设置，请更新客户端。");
        }
        UserPresence observed = previous;
        if (previous != null && previous.status() != UserPresenceStatus.OFFLINE
                && !previous.lastSeenAt().isAfter(now.minus(OFFLINE_THRESHOLD))) {
            // 服务重启或过期任务迟到时，也不能把断线间隔延续到新的一段游戏。
            observed = nextPresence(user.id(), previous,
                    new PresenceHeartbeatRequest(UserPresenceStatus.OFFLINE, null, null, null), previous.lastSeenAt());
        }
        UserPresence next = nextPresence(user.id(), observed, request, now);
        int updated = mapper.upsert(next, user.sessionHash());
        if (updated > 0 && hasMeaningfulChange(previous, next)) {
            events.publishEvent(new PresenceChangedEvent(Set.of(user.id())));
        }
    }

    @Transactional
    public OwnPresenceResponse state(AuthenticatedUser user) {
        SessionRun session = lockSession(user);
        return response(session.runId(), session.migrated(), mapper.findByUserForUpdate(user.id()));
    }

    @Transactional
    public OwnPresenceResponse deviceHeartbeat(AuthenticatedUser user, DeviceHeartbeatRequest request) {
        SessionRun session = lockSession(user);
        // 重启只能替换启动时读到的那一次运行，旧窗口关闭或旧网络恢复不能再接管。
        boolean sameRun = request.runId().equals(session.runId());
        if (sameRun ? request.sequence() <= session.sequence() : !Objects.equals(session.runId(), request.previousRunId())) {
            throw new AuthException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST,
                    "此设备的在线状态已更新，请重新打开应用。");
        }
        Instant now = Instant.now(systemClock);
        UserPresence previous = mapper.findByUserForUpdate(user.id());
        var privacy = response(session.runId(), session.migrated(), previous);
        // 其他设备单独切换上次在线时间时，版本变化不应切断正在展示的同一段动态。
        boolean ongoing = previous != null && session.id().equals(previous.activitySessionId()) && request.activity() != null
                && previous.activityType() == request.activity().type()
                && Objects.equals(previous.activityName(), request.activity().name().strip());
        var activity = !privacy.invisible() && privacy.showActivity() && request.status() != UserPresenceStatus.OFFLINE
                && (ongoing || request.privacyVersion() == privacy.privacyVersion()) ? request.activity() : null;
        mapper.recordHeartbeat(new ActiveDevice(session.id(), request.status(), now,
                activity == null ? null : activity.type(), activity == null ? null : activity.name().strip()),
                request.runId(), request.sequence());
        UserPresence next = aggregate(user.id(), previous, null, now);
        return response(request.runId(), session.migrated(), next);
    }

    @Transactional
    public OwnPresenceResponse updatePrivacy(AuthenticatedUser user, PresencePrivacyRequest request) {
        SessionRun session = lockSession(user);
        UserPresence previous = mapper.findByUserForUpdate(user.id());
        var current = response(session.runId(), session.migrated(), previous);
        if (current.privacyVersion() != request.privacyVersion() || request.migrate() && (!current.canMigrate()
                || request.showActivity() && !current.showActivity() || request.showLastOnline() && !current.showLastOnline())) {
            throw new AuthException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST,
                    "展示设置已在其他设备修改，请核对后再试。");
        }
        if (request.invisible() || !request.showActivity()) mapper.clearActivities(user.id());
        UserPresence next = aggregate(user.id(), previous, request, Instant.now(systemClock));
        return response(session.runId(), session.migrated(), next);
    }

    private SessionRun lockSession(AuthenticatedUser user) {
        if (!multiDevice) {
            throw new AuthException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "本服尚未开启多设备登录。");
        }
        // 账号锁也覆盖首次心跳，此时还没有可锁的汇总行。
        mapper.lockAccount(user.id());
        SessionRun session = mapper.findSession(user.id(), user.sessionHash(), Instant.now(systemClock));
        if (session == null) {
            throw new AuthException(HttpStatus.UNAUTHORIZED, ApiErrorCode.INVALID_SESSION, "登录已过期，请重新登录。");
        }
        return session;
    }

    private OwnPresenceResponse response(UUID runId, boolean migrated, UserPresence presence) {
        if (presence == null) {
            // 迁移时已为所有旧账号保留隐身起点，只有新账号沿用首次登录的默认展示。
            return new OwnPresenceResponse(runId, false, 1, false, true, true, UserPresenceStatus.OFFLINE,
                    null, null, null);
        }
        return new OwnPresenceResponse(runId, migrated && presence.privacyVersion() == 0,
                presence.privacyVersion(), presence.invisible(), presence.showActivity(), presence.showLastOnline(),
                presence.status(), presence.activityType(), presence.activityName(), presence.activityStartedAt());
    }

    @EventListener
    @Transactional
    public void sessionsRevoked(SessionsRevokedEvent event) {
        if (!multiDevice) return;
        UserPresence previous = mapper.findByUserForUpdate(event.userId());
        if (previous != null) aggregate(event.userId(), previous, null, Instant.now(systemClock));
    }

    private UserPresence aggregate(UUID userId, UserPresence previous, PresencePrivacyRequest change, Instant now) {
        var privacy = response(null, false, previous);
        boolean invisible = change == null ? privacy.invisible() : change.invisible();
        boolean showActivity = change == null ? privacy.showActivity() : change.showActivity();
        boolean showLastOnline = change == null ? privacy.showLastOnline() : change.showLastOnline();
        long version = change == null ? privacy.privacyVersion() : privacy.privacyVersion() + 1;
        var devices = mapper.activeDevices(userId, now.minus(OFFLINE_THRESHOLD), now);
        UserPresenceStatus status = UserPresenceStatus.OFFLINE;
        ActiveDevice source = null;
        if (!invisible && !devices.isEmpty()) {
            status = devices.stream().anyMatch(device -> device.status() == UserPresenceStatus.ONLINE)
                    ? UserPresenceStatus.ONLINE : UserPresenceStatus.AWAY;
            // 活动不跟随最近一次账号心跳漂移。原设备停止后才选其他仍在报告活动的设备。
            if (showActivity) {
                for (ActiveDevice device : devices) {
                    if (device.activityType() == null) continue;
                    if (source == null) source = device;
                    if (previous != null && device.id().equals(previous.activitySessionId())) {
                        source = device;
                        break;
                    }
                }
            }
        }
        var activity = source == null ? null : new PresenceHeartbeatRequest.Activity(source.activityType(), source.activityName());
        var summary = new PresenceHeartbeatRequest(status, activity, showActivity, showLastOnline);
        Instant observedAt = status == UserPresenceStatus.OFFLINE || change != null ? now : devices.get(0).seenAt();
        UserPresence next = nextPresence(userId, previous, summary, now, observedAt, version, invisible, source);
        mapper.saveAggregate(next);
        if (hasMeaningfulChange(previous, next)) events.publishEvent(new PresenceChangedEvent(Set.of(userId)));
        return next;
    }

    @Transactional
    @Scheduled(fixedDelay = 3000)
    public void markExpiredOffline() {
        Instant now = Instant.now(systemClock);
        Instant cutoff = now.minus(OFFLINE_THRESHOLD);
        if (multiDevice) {
            for (String id : mapper.findExpiredUsers(cutoff, now)) {
                UUID userId = UUID.fromString(id);
                mapper.lockAccount(userId);
                UserPresence previous = mapper.findByUserForUpdate(userId);
                if (mapper.expireDevices(userId, cutoff, now) > 0
                        || previous != null && !previous.lastSeenAt().isAfter(cutoff)) {
                    aggregate(userId, previous, null, now);
                }
            }
            return;
        }
        Set<UUID> changed = new HashSet<>();
        for (PresenceExpiryCandidate candidate : mapper.findExpired(cutoff)) {
            UserPresence previous = mapper.findByUserForUpdate(candidate.userId());
            if (previous == null || previous.status() == UserPresenceStatus.OFFLINE
                    || !previous.lastSeenAt().equals(candidate.lastSeenAt()) || previous.lastSeenAt().isAfter(cutoff)) {
                continue;
            }
            // 断线时只累计到最后有效心跳，不能将离线判定的等待时间计入游戏。
            UserPresence next = nextPresence(candidate.userId(), previous,
                    new PresenceHeartbeatRequest(UserPresenceStatus.OFFLINE, null, null, null), previous.lastSeenAt());
            if (mapper.markOfflineIfUnchanged(next, cutoff, now) > 0) changed.add(candidate.userId());
        }
        if (!changed.isEmpty()) {
            events.publishEvent(new PresenceChangedEvent(Set.copyOf(changed)));
        }
    }

    public Map<UUID, UserPresence> findPresenceByUsers(Set<UUID> userIds) {
        if (userIds.isEmpty()) {
            return Map.of();
        }
        return mapper.findByUsers(userIds.stream().map(UUID::toString).toList()).stream().collect(Collectors.toMap(
                UserPresence::userId, presence -> presence, (first, second) -> first));
    }

    private UserPresence nextPresence(UUID userId, UserPresence previous, PresenceHeartbeatRequest request, Instant now) {
        return nextPresence(userId, previous, request, now, now, 0, true, null);
    }

    private UserPresence nextPresence(UUID userId, UserPresence previous, PresenceHeartbeatRequest request,
                                      Instant now, Instant observedAt, long version, boolean invisible, ActiveDevice source) {
        boolean showActivity = request.showActivity() != null ? request.showActivity()
                : previous == null || previous.showActivity();
        boolean showLastOnline = request.showLastOnline() != null ? request.showLastOnline()
                : previous == null || previous.showLastOnline();
        PresenceHeartbeatRequest.Activity activity = showActivity && request.status() != UserPresenceStatus.OFFLINE
                ? request.activity() : null;
        UserActivityType activityType = activity == null ? null : activity.type();
        String activityName = activity == null ? null : activity.name().strip();
        boolean sourceExpired = previous != null && previous.activitySeenAt() != null
                && !previous.activitySeenAt().isAfter(now.minus(OFFLINE_THRESHOLD));
        boolean sameActivity = previous != null && previous.status() != UserPresenceStatus.OFFLINE && !sourceExpired
                && Objects.equals(previous.activitySessionId(), source == null ? null : source.id())
                && previous.activityType() == activityType && Objects.equals(previous.activityName(), activityName);
        // 首次心跳的返回值和 PostgreSQL 后续读取的时间精度保持一致。
        Instant startedAt = activity == null ? null
                : sameActivity && previous.activityStartedAt() != null ? previous.activityStartedAt() : now.truncatedTo(ChronoUnit.MICROS);
        Instant lastOnline = previous == null ? null : previous.lastOnlineAt();
        if (!showLastOnline) lastOnline = null;
        else if (request.status() != UserPresenceStatus.OFFLINE && (lastOnline == null || observedAt.isAfter(lastOnline))) {
            lastOnline = observedAt;
        }
        String recentGame = previous != null ? previous.recentGameName() : null;
        Instant recentEnd = previous != null ? previous.recentGameEndedAt() : null;
        Long recentSeconds = previous != null ? previous.recentGamePlayedSeconds() : null;
        // 关闭展示或隐身只结束上一段公开游戏并保留历史，隐藏期间不累计；重新公开时另起一段。
        if (previous != null && previous.showActivity() && !sameActivity
                && previous.status() != UserPresenceStatus.OFFLINE && previous.activityType() == UserActivityType.GAME
                && previous.activityName() != null && previous.activityStartedAt() != null) {
            Instant end = sourceExpired ? previous.activitySeenAt() : now;
            long seconds = Duration.between(previous.activityStartedAt(), end).getSeconds();
            if (seconds > 0) {
                recentGame = previous.activityName();
                recentEnd = end;
                recentSeconds = seconds;
            }
        }
        return new UserPresence(userId, request.status(), observedAt, activityType, activityName, startedAt, now,
                showActivity, showLastOnline, lastOnline, recentGame, recentEnd, recentSeconds,
                version, invisible, source == null ? null : source.id(), source == null ? null : source.seenAt());
    }

    private boolean hasMeaningfulChange(UserPresence previous, UserPresence next) {
        if (previous == null) {
            return next.status() != UserPresenceStatus.OFFLINE;
        }
        if (previous.status() != next.status() || previous.activityType() != next.activityType()
                || !Objects.equals(previous.activityStartedAt(), next.activityStartedAt())
                || !Objects.equals(previous.activityName(), next.activityName())) return true;
        if (!multiDevice && (previous.showActivity() != next.showActivity() || previous.showLastOnline() != next.showLastOnline())) {
            return true;
        }
        // 离线快照只公开获准展示的历史，不用隐藏的设置变化唤醒群成员。
        return next.status() == UserPresenceStatus.OFFLINE && !Objects.equals(previous.lastOnlineAt(), next.lastOnlineAt())
                || !Objects.equals(previous.showActivity() ? previous.recentGameEndedAt() : null,
                        next.showActivity() ? next.recentGameEndedAt() : null);
    }
}
