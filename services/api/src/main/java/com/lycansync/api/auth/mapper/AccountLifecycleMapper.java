package com.lycansync.api.auth.mapper;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.Instant;
import java.util.UUID;

/**
 * 服主权限交接和账号停用的数据访问。
 *
 * @author Wreckloud
 * @since 2026-11-03
 */
@Mapper
public interface AccountLifecycleMapper {
    record State(boolean initialized, UUID ownerId, UUID transferTargetId, Instant transferExpiresAt) { }
    State state();
    void clearTransfer();
    int demoteOwner(@Param("userId") UUID userId);
    int promoteOwner(@Param("userId") UUID userId);
    int closeAccount(@Param("userId") UUID userId, @Param("now") Instant now);
    void revokeSessions(@Param("userId") UUID userId);
    void revokeLinks(@Param("userId") UUID userId, @Param("now") Instant now);
    void revokePendingLinks(@Param("now") Instant now);
}
