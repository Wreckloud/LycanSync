package com.lycansync.api.auth.mapper;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.Instant;
import java.util.UUID;

/**
 * QQ 应用身份与本地账号的一对一关联。
 *
 * @author Wreckloud
 * @since 2026-11-03
 */
@Mapper
public interface QqIdentityMapper {
    record Binding(String id, String nickname) { }
    record WebsiteIdentity(UUID userId, String unionId) { }

    boolean hasOtherApplication(@Param("appId") String appId);
    WebsiteIdentity findWebsiteIdentity(@Param("appId") String appId, @Param("openId") String openId);
    String findUserIdByUnionId(@Param("unionId") String unionId);
    String findLinkedUserId(@Param("appId") String appId, @Param("unionId") String unionId);
    int fillUnionId(@Param("appId") String appId, @Param("openId") String openId,
                    @Param("userId") UUID userId, @Param("unionId") String unionId);
    Binding findBinding(@Param("userId") UUID userId);
    int deleteByUserId(@Param("userId") UUID userId);
    int insert(@Param("appId") String appId, @Param("openId") String openId, @Param("unionId") String unionId,
               @Param("userId") UUID userId, @Param("nickname") String nickname, @Param("at") Instant at);
}
