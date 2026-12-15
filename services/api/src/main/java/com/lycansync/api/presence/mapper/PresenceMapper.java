package com.lycansync.api.presence.mapper;

import com.lycansync.api.presence.model.PresenceExpiryCandidate;
import com.lycansync.api.presence.model.UserActivityType;
import com.lycansync.api.presence.model.UserPresence;
import com.lycansync.api.presence.model.UserPresenceStatus;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * 用户在线状态数据访问。
 *
 * @author Wreckloud
 * @since 2026-09-20
 */
@Mapper
public interface PresenceMapper {

    /**
     * 本次写入所属会话与最后接受的请求。
     * @author Wreckloud
     * @since 2026-12-15
     */
    record SessionRun(UUID id, UUID runId, long sequence, boolean migrated) { }

    /**
     * 按会话保存的设备状态。
     * @author Wreckloud
     * @since 2026-12-15
     */
    record ActiveDevice(UUID id, UserPresenceStatus status, Instant seenAt, UserActivityType activityType,
                        String activityName) { }

    String lockAccount(@Param("userId") UUID userId);

    SessionRun findSession(@Param("userId") UUID userId, @Param("hash") String hash, @Param("now") Instant now);

    void recordHeartbeat(@Param("device") ActiveDevice device, @Param("runId") UUID runId, @Param("sequence") long sequence);

    void clearActivities(@Param("userId") UUID userId);

    List<ActiveDevice> activeDevices(@Param("userId") UUID userId, @Param("cutoff") Instant cutoff, @Param("now") Instant now);

    List<String> findExpiredUsers(@Param("cutoff") Instant cutoff, @Param("now") Instant now);

    int expireDevices(@Param("userId") UUID userId, @Param("cutoff") Instant cutoff, @Param("now") Instant now);

    UserPresence findByUserForUpdate(@Param("userId") UUID userId);

    int upsert(@Param("presence") UserPresence presence, @Param("sessionHash") String sessionHash);

    void saveAggregate(@Param("presence") UserPresence presence);

    List<UserPresence> findByUsers(@Param("userIds") List<String> userIds);

    List<PresenceExpiryCandidate> findExpired(@Param("cutoff") Instant cutoff);

    int markOfflineIfUnchanged(@Param("presence") UserPresence presence,
                               @Param("cutoff") Instant cutoff, @Param("now") Instant now);
}
