package com.lycansync.api.group.mapper;

import com.lycansync.api.group.dto.GroupMemberProfileResponse;
import com.lycansync.api.group.model.ChatGroup;
import com.lycansync.api.group.model.GroupMember;
import com.lycansync.api.group.model.GroupRtcRoom;
import com.lycansync.api.group.model.GroupView;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import java.time.Instant;
import java.util.List;
import java.util.UUID;

/**
 * 群组资料、成员资格及群主操作的数据访问。
 *
 * @author Wreckloud
 * @since 2026-09-10
 */
@Mapper
public interface GroupMapper {
    Long lockAccountState();
    boolean restricted(@Param("userId") UUID userId);
    boolean downloadBlocked(@Param("userId") UUID userId);
    boolean activeUser(@Param("userId") UUID userId);
    boolean serverOwner(@Param("userId") UUID userId);
    Boolean membersCanCreateGroups();
    boolean suspended(@Param("groupId") UUID groupId);
    record ChatAccess(boolean suspended, boolean restricted) { }
    ChatAccess lockChatSession(@Param("groupId") UUID groupId, @Param("userId") UUID userId,
                            @Param("sessionHash") String sessionHash);
    record InvitationGroup(String name, UUID ownerId, boolean suspended) { }
    InvitationGroup invitationGroup(@Param("groupId") UUID groupId);
    boolean membersCanInvite(@Param("groupId") UUID groupId);
    void setMembersCanInvite(@Param("groupId") UUID groupId, @Param("allowed") boolean allowed, @Param("now") Instant now);
    void setMembersCanEditProfile(@Param("groupId") UUID groupId, @Param("allowed") boolean allowed, @Param("now") Instant now);
    void revokeGroupAccountInvitations(@Param("groupId") UUID groupId, @Param("now") Instant now);

    void revokeMemberInvitations(@Param("groupId") UUID groupId, @Param("creator") UUID creator, @Param("now") Instant now);

    int freeGroupSlots(@Param("id") UUID id);
    long usedGroupSlots(@Param("id") UUID id);
    int takeGroupSlot(@Param("id") UUID id);
    int releaseGroupSlot(@Param("groupId") UUID groupId);
    int insertGroup(@Param("group") ChatGroup group, @Param("usesSlot") boolean usesSlot);

    List<GroupView> findGroups(@Param("userId") UUID userId);

    List<GroupRtcRoom> findMemberRtcRooms(@Param("userId") UUID userId);

    List<String> findGroupIdsByMember(@Param("userId") UUID userId);

    List<String> findDistinctGroupIdsByMembers(@Param("userIds") List<UUID> userIds);

    GroupView findGroup(@Param("groupId") UUID groupId, @Param("userId") UUID userId);

    List<GroupMember> findMembers(@Param("groupId") UUID groupId);

    GroupMemberProfileResponse findMemberProfile(@Param("groupId") UUID groupId,
            @Param("memberUserId") UUID memberUserId, @Param("requesterUserId") UUID requesterUserId);

    List<String> findMemberIds(@Param("groupId") UUID groupId);

    String lockOwner(@Param("groupId") UUID groupId);
    boolean memberExists(@Param("groupId") UUID groupId, @Param("userId") UUID userId);
    boolean membershipExists(@Param("groupId") UUID groupId, @Param("userId") UUID userId);
    int addMember(@Param("groupId") UUID groupId, @Param("userId") UUID userId, @Param("now") Instant now);
    int removeMember(@Param("groupId") UUID groupId, @Param("userId") UUID userId);
    int updateGroup(@Param("groupId") UUID groupId, @Param("name") String name,
            @Param("description") String description, @Param("avatar") String avatar, @Param("now") Instant now);
    int transferOwner(@Param("groupId") UUID groupId, @Param("userId") UUID userId, @Param("now") Instant now);
    int touchGroup(@Param("groupId") UUID groupId, @Param("now") Instant now);
    String findRtcRoomKey(@Param("groupId") UUID groupId);
    record LockedRtcGroup(String roomKey, boolean suspended) { }
    LockedRtcGroup lockRtcGroupForIssuance(@Param("groupId") UUID groupId);
    List<String> findRtcRoomKeys();
    String lockRtcGroup(@Param("roomKey") UUID roomKey);
    String lockVoiceGroups(@Param("roomKey") UUID roomKey);
    int deleteGroup(@Param("groupId") UUID groupId);
}
