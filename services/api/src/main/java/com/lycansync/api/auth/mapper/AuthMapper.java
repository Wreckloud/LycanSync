package com.lycansync.api.auth.mapper;

import com.lycansync.api.auth.model.AuthUser;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * 用户、初始化状态和认证会话数据访问。
 *
 * @author Wreckloud
 * @since 2026-09-06
 */
@Mapper
public interface AuthMapper {

    /**
     * 邀请记录展示所需的用户昵称。
     * @author Wreckloud
     * @since 2026-12-11
     */
    record UserNickname(UUID id, String nickname) { }

    /**
     * 有效会话的身份和续期判断所需的到期时间。
     * @author Wreckloud
     * @since 2026-12-15
     */
    record SessionUser(UUID id, String nickname, boolean administrator, Instant expiresAt,
                       String restrictionReason, boolean downloadsBlocked) { }

    int appeal(@Param("id") UUID id, @Param("message") String message);

    long countLocalCredentials();

    int markInitialized(@Param("now") Instant now);

    void insertUser(@Param("user") AuthUser user, @Param("now") Instant now);

    int updateProfile(@Param("id") UUID id, @Param("nickname") String nickname, @Param("avatar") String avatar,
                      @Param("signature") String signature);

    String lockAccount(@Param("userId") UUID userId);

    int deleteUserSessions(@Param("userId") UUID userId);

    void insertSession(@Param("hash") String hash, @Param("userId") UUID userId, @Param("expires") Instant expires);

    SessionUser findSessionUser(@Param("hash") String hash, @Param("now") Instant now);

    AuthUser findUserProfile(@Param("id") UUID id);
    List<UserNickname> findUserNicknames(@Param("ids") List<UUID> ids);
    boolean banned(@Param("id") UUID id);

    int extendSession(@Param("hash") String hash, @Param("now") Instant now,
                      @Param("renewBefore") Instant renewBefore, @Param("expires") Instant expires);

    int deleteSession(@Param("hash") String hash);

    int deleteExpiredSessions(@Param("now") Instant now);

}
