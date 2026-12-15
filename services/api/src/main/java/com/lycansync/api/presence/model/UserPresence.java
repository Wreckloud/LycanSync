package com.lycansync.api.presence.model;

import org.apache.ibatis.annotations.AutomapConstructor;

import java.time.Instant;
import java.util.UUID;

/**
 * 用户在线状态持久化记录。
 *
 * @author Wreckloud
 * @since 2026-09-20
 */
public record UserPresence(
        UUID userId,
        UserPresenceStatus status,
        Instant lastSeenAt,
        UserActivityType activityType,
        String activityName,
        Instant activityStartedAt,
        Instant updatedAt,
        boolean showActivity,
        boolean showLastOnline,
        Instant lastOnlineAt,
        String recentGameName,
        Instant recentGameEndedAt,
        Long recentGamePlayedSeconds,
        long privacyVersion,
        boolean invisible,
        UUID activitySessionId,
        Instant activitySeenAt
) {
    @AutomapConstructor
    public UserPresence { }

    public UserPresence(UUID userId, UserPresenceStatus status, Instant lastSeenAt, UserActivityType activityType,
                        String activityName, Instant activityStartedAt, Instant updatedAt, boolean showActivity,
                        boolean showLastOnline, Instant lastOnlineAt, String recentGameName, Instant recentGameEndedAt,
                        Long recentGamePlayedSeconds) {
        this(userId, status, lastSeenAt, activityType, activityName, activityStartedAt, updatedAt, showActivity,
                showLastOnline, lastOnlineAt, recentGameName, recentGameEndedAt, recentGamePlayedSeconds,
                0, true, null, null);
    }
}
