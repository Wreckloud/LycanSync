package com.lycansync.api.auth.mapper;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * 个人登录设备与短期配对记录。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Mapper
public interface DeviceMapper {

    record Device(UUID id, String deviceName, Instant createdAt, Instant lastUsedAt, boolean current) { }
    record Pairing(UUID id, String deviceName, String checkCode, Instant expiresAt) { }
    record Approval(UUID userId, boolean owner, String deviceName, boolean consumed) { }

    List<Device> devices(@Param("userId") UUID userId, @Param("hash") String hash, @Param("now") Instant now);

    int revoke(@Param("userId") UUID userId, @Param("hash") String hash, @Param("id") UUID id);

    int insert(@Param("pair") Pairing pair, @Param("code") String code, @Param("proof") String proof);

    Pairing preview(@Param("code") String code, @Param("hash") String hash, @Param("now") Instant now);

    int approve(@Param("id") UUID id, @Param("hash") String hash, @Param("owner") boolean owner,
                @Param("now") Instant now);

    String approvalAccount(@Param("proof") String proof);

    Approval lockApproval(@Param("proof") String proof, @Param("now") Instant now);

    void consume(@Param("proof") String proof);

    void nameDevice(@Param("hash") String hash, @Param("deviceName") String deviceName);

    void cancelApprovals(@Param("userId") UUID userId);

    int cancel(@Param("proof") String proof);

    void deleteExpired(@Param("now") Instant now);
}
