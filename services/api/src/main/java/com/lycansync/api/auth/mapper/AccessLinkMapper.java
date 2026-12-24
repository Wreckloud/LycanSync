package com.lycansync.api.auth.mapper;

import com.lycansync.api.auth.model.AccessLink;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.auth.model.RecoveryMember;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * 激活、邀请和恢复链接的持久化及行锁。
 *
 * @author Wreckloud
 * @since 2026-10-10
 */
@Mapper
public interface AccessLinkMapper {
    Boolean lockInitialization();
    long nextGuestNumber();
    void insert(@Param("link") AccessLink link, @Param("hash") String hash, @Param("token") String token);
    String pendingToken(@Param("id") UUID id);
    AccessLink pendingInvitation(@Param("now") Instant now);
    boolean groupOwnerInvitationsAllowed();
    void setGroupOwnerInvitationsAllowed(@Param("allowed") boolean allowed);
    void revokeDelegatedGroupInvites(@Param("now") Instant now);
    void revokeGroupInvitesByCreator(@Param("creatorId") UUID creatorId, @Param("now") Instant now);
    List<AccessLink> groupInvitations(@Param("groupId") UUID groupId, @Param("creator") UUID creator, @Param("offset") int offset);
    AccessLink currentGroupInvitation(@Param("groupId") UUID groupId, @Param("creator") UUID creator);
    record InvitationUse(UUID linkId, String nickname) { }
    List<InvitationUse> invitationUses(@Param("ids") List<UUID> ids);
    record RegistrationUse(UUID userId, Instant usedAt) { }
    RegistrationUse registrationUse(@Param("id") UUID id, @Param("key") String key);
    int useInvitation(@Param("id") UUID id, @Param("userId") UUID userId, @Param("key") String key, @Param("now") Instant now);
    void recordUse(@Param("id") UUID id, @Param("number") int number, @Param("userId") UUID userId,
                   @Param("key") String key, @Param("now") Instant now);
    int updateNote(@Param("id") UUID id, @Param("note") String note);
    AccessLink lockByHash(@Param("hash") String hash);
    AccessLink lockById(@Param("id") UUID id);
    AccessLink findById(@Param("id") UUID id);
    int consume(@Param("id") UUID id, @Param("userId") UUID userId, @Param("keyHash") String keyHash, @Param("now") Instant now);
    String redemptionKeyHash(@Param("id") UUID id);
    int revoke(@Param("id") UUID id, @Param("now") Instant now, @Param("revokedBy") UUID revokedBy,
               @Param("reason") AccessLink.RevocationReason reason);
    int revokeActivation(@Param("now") Instant now);
    boolean hasOtherRecovery(@Param("userId") UUID userId, @Param("expectedId") UUID expectedId,
                             @Param("now") Instant now);
    int revokeRecovery(@Param("userId") UUID userId, @Param("now") Instant now);
    int recordFailure(@Param("hash") String hash, @Param("failure") String failure, @Param("now") Instant now);
    List<AccessLink> list(@Param("offset") int offset, @Param("status") String status,
                          @Param("kind") String kind, @Param("now") Instant now);
    List<RecoveryMember> recoveryMembers(@Param("search") String search, @Param("offset") int offset,
                                         @Param("limit") int limit, @Param("now") Instant now);
    List<AuthUser> members(@Param("search") String search, @Param("offset") int offset);
}
