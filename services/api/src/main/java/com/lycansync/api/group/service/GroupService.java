package com.lycansync.api.group.service;

import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.chat.service.ChatSystemNoticeService;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.common.image.AvatarImageProcessor;
import com.lycansync.api.group.dto.CreateGroupRequest;
import com.lycansync.api.group.dto.GroupMemberProfileResponse;
import com.lycansync.api.group.dto.GroupCandidateResponse;
import com.lycansync.api.group.dto.GroupDetailResponse;
import com.lycansync.api.group.dto.GroupMemberResponse;
import com.lycansync.api.group.dto.GroupSummaryResponse;
import com.lycansync.api.group.dto.UpdateGroupRequest;
import com.lycansync.api.group.event.GroupChangedEvent;
import com.lycansync.api.group.event.GroupDetailsChangedEvent;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.group.model.ChatGroup;
import com.lycansync.api.group.model.GroupMember;
import com.lycansync.api.group.model.GroupRole;
import com.lycansync.api.group.model.GroupRtcRoom;
import com.lycansync.api.group.model.GroupView;
import com.lycansync.api.rtc.service.GroupRtcAccessService;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.StringJoiner;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

/**
 * 私密群组、成员资格及群主管理业务。
 *
 * @author Wreckloud
 * @since 2026-09-10
 */
@Service
public class GroupService {

    private final GroupMapper mapper;
    private final Clock systemClock;
    private final ApplicationEventPublisher events;
    private final GroupRtcAccessService rtcAccess;
    private final ChatSystemNoticeService chatNotices;
    private final ConcurrentMap<UUID, Instant> joinAttempts = new ConcurrentHashMap<>();
    @Value("${lycansync.groups.hosted:false}")
    private boolean hosted;

    public GroupService(GroupMapper mapper, Clock systemClock, ApplicationEventPublisher events,
                        GroupRtcAccessService rtcAccess, ChatSystemNoticeService chatNotices) {
        this.mapper = mapper;
        this.systemClock = systemClock;
        this.events = events;
        this.rtcAccess = rtcAccess;
        this.chatNotices = chatNotices;
    }

    public List<GroupSummaryResponse> findGroups(AuthenticatedUser user) {
        return mapper.findGroups(user.id()).stream()
                .map(this::toSummary)
                .toList();
    }

    public List<GroupRtcRoom> findMemberRtcRooms(AuthenticatedUser user) {
        return mapper.findMemberRtcRooms(user.id());
    }

    @Transactional
    public GroupDetailResponse createGroup(AuthenticatedUser user, CreateGroupRequest request) {
        lockAccountState(user);
        if (!membersCanCreateGroups() && !mapper.serverOwner(user.id())) {
            throw new GroupException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "本服仅由服主开通群组");
        }
        // 避免保存只有空白或包含控制字符的名称与描述。
        String name = normalizeName(request.name());
        String description = normalizeDescription(request.description());
        String avatar = request.avatar() == null ? "" : normalizeAvatar(request.avatar());
        Instant now = Instant.now(systemClock);
        // 群主角色只有群组上的 owner_user_id 一个来源，成员表只记录入群资格。
        ChatGroup group = new ChatGroup(UUID.randomUUID(), name, description, avatar, user.id(), now, now);
        mapper.insertGroup(group);
        mapper.addMember(group.id(), user.id(), now);
        changed(group.id(), false);

        return findGroup(group.id(), user);
    }

    public GroupDetailResponse findGroup(UUID groupId, AuthenticatedUser user) {
        GroupView group = mapper.findGroup(groupId, user.id());
        if (group == null) {
            throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在");
        }
        List<GroupMemberResponse> members = mapper.findMembers(groupId).stream()
                .map(this::toMember)
                .toList();
        return new GroupDetailResponse(
                group.id(), group.name(), group.description(), group.avatar(), group.role(),
                group.memberCount(), group.createdAt(), group.updatedAt(), group.suspendedAt(), group.suspensionReason(), group.membersCanInvite(), group.membersCanEditProfile(), members);
    }

    public void requireMember(UUID groupId, AuthenticatedUser user) {
        if (!mapper.memberExists(groupId, user.id())) {
            throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在或你已不在此群");
        }
    }

    public GroupMemberProfileResponse findMemberProfile(UUID groupId, UUID memberUserId, AuthenticatedUser user) {
        requireMember(groupId, user);
        GroupMemberProfileResponse profile = mapper.findMemberProfile(groupId, memberUserId, user.id());
        if (profile == null) {
            throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.ACCOUNT_NOT_FOUND, "成员资料不存在或已无法访问");
        }
        return profile;
    }

    public List<UUID> findMemberIds(UUID groupId) {
        return mapper.findMemberIds(groupId).stream().map(UUID::fromString).toList();
    }

    public UUID lockMemberRoomKey(UUID groupId, AuthenticatedUser user) {
        GroupMapper.LockedRtcGroup group = mapper.lockRtcGroupForIssuance(groupId);
        if (group == null) throw missing();
        // 签发可并行；获取共享锁后再读资格，让已开始的撤权先完成。
        requireMember(groupId, user);
        requireOpen(group.suspended());
        return UUID.fromString(group.roomKey());
    }

    public UUID memberRoomKey(UUID groupId, AuthenticatedUser user) {
        requireMember(groupId, user);
        return roomKey(groupId);
    }

    public List<GroupCandidateResponse> findCandidates(UUID groupId, AuthenticatedUser user, String search, int offset) {
        if (offset < 0 || search.length() > 32) throw invalid("搜索条件或分页位置无效");
        GroupView group = mapper.findGroup(groupId, user.id());
        if (group == null) throw missing();
        if (group.role() != GroupRole.OWNER) throw denied();
        return mapper.findCandidates(groupId, search.strip(), offset);
    }

    public void requireWritable(UUID groupId, AuthenticatedUser user) {
        requireMember(groupId, user);
        requireOpen(groupId);
    }

    public void lockChatWriteAccess(UUID groupId, AuthenticatedUser user) {
        requireOpen(lockChatSessionAndCheckSuspension(groupId, user));
    }

    public boolean lockChatSessionAndCheckSuspension(UUID groupId, AuthenticatedUser user) {
        requireMember(groupId, user);
        // 文件传输和图片解码期间允许撤销设备。仅在最终写入事务内锁住本次会话，防止检查后被删除。
        Boolean suspended = mapper.lockChatSession(groupId, user.id(), user.sessionHash());
        if (suspended == null) {
            throw new AuthException(HttpStatus.UNAUTHORIZED, ApiErrorCode.INVALID_SESSION, "登录已过期，请重新登录");
        }
        return suspended;
    }

    public boolean membersCanCreateGroups() {
        Boolean configured = mapper.membersCanCreateGroups();
        return configured == null ? !hosted : configured;
    }

    private void requireOpen(UUID groupId) {
        requireOpen(mapper.suspended(groupId));
    }

    private void requireOpen(boolean suspended) {
        if (suspended) {
            throw new GroupException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "群组已停用，暂时只能查看历史消息");
        }
    }

    @Transactional
    public GroupDetailResponse setMemberProfileEditing(UUID groupId, AuthenticatedUser user, boolean allowed) {
        lockAccountState(user);
        requireOwner(groupId, user);
        if (mapper.findGroup(groupId, user.id()).membersCanEditProfile() != allowed) {
            mapper.setMembersCanEditProfile(groupId, allowed, Instant.now(systemClock));
            events.publishEvent(new GroupDetailsChangedEvent(groupId));
        }
        return findGroup(groupId, user);
    }

    @Transactional
    public GroupDetailResponse updateGroup(UUID groupId, AuthenticatedUser user, UpdateGroupRequest request) {
        lockAccountState(user);
        // 与收权、移出和转让共用群行锁，等待结束后再读当前成员资格和最新资料。
        if (mapper.lockOwner(groupId) == null) throw missing();
        var current = mapper.findGroup(groupId, user.id());
        if (current == null) throw missing();
        if (current.role() != GroupRole.OWNER) {
            requireOpen(current.suspendedAt() != null);
            if (!current.membersCanEditProfile()) {
                throw new GroupException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "群主已关闭成员编辑权限，无法保存群组资料。");
            }
        }

        String name = request.name() == null ? null : normalizeName(request.name());
        String description = request.description() == null ? null : normalizeDescription(request.description());
        String avatar = request.avatar();
        if (avatar != null && !avatar.equals(current.avatar())) avatar = normalizeAvatar(avatar);
        if (current.name().equals(name)) name = null;
        if (current.description().equals(description)) description = null;
        if (current.avatar().equals(avatar)) avatar = null;

        var changes = new StringJoiner("，");
        if (name != null) changes.add("将群名改为“" + name + "”");
        if (avatar != null) changes.add(avatar.isEmpty() ? "移除了群头像" : "更换了群头像");
        if (description != null) changes.add(description.isEmpty() ? "清空了群描述" : "修改了群描述");
        if (changes.length() > 0) {
            Instant now = Instant.now(systemClock);
            mapper.updateGroup(groupId, name, description, avatar, now);
            chatNotices.groupProfileChanged(groupId, user.id(), changes.toString(), now);
            changed(groupId, false);
        }
        return findGroup(groupId, user);
    }

    @Transactional
    public GroupDetailResponse addMember(UUID groupId, AuthenticatedUser user, UUID memberId) {
        lockAccountState(user);
        requireOwner(groupId, user);
        addMember(groupId, memberId);
        return findGroup(groupId, user);
    }

    private void addMember(UUID groupId, UUID memberId) {
        requireOpen(groupId);
        if (mapper.memberExists(groupId, memberId)) return;
        Instant now = Instant.now(systemClock);
        if (mapper.addMember(groupId, memberId, now) != 1) {
            throw invalid("只能添加当前服务器已有的成员");
        }
        mapper.touchGroup(groupId, now);
        chatNotices.memberJoined(groupId, memberId, now);
        changed(groupId, false);
    }

    @Transactional
    public void removeMember(UUID groupId, AuthenticatedUser user, UUID memberId) {
        lockAccountState(user);
        String owner = mapper.lockOwner(groupId);
        if (owner == null) throw missing();
        requireMember(groupId, user);
        if (!user.id().equals(memberId) && !owner.equals(user.id().toString())) throw denied();
        if (owner.equals(memberId.toString())) throw invalid("群主需要先转让群主，或解散群聊");
        if (!mapper.membershipExists(groupId, memberId)) throw invalid("此成员已不在群聊中");
        // 持有群行锁时只断开目标成员；连接入口也取这把锁，撤权进行中不能放行重连。
        rtcAccess.removeParticipant(roomKey(groupId), memberId);
        mapper.removeMember(groupId, memberId);
        if (!user.id().equals(memberId) || mapper.membersCanInvite(groupId)) rotateInviteCode(groupId);
        mapper.touchGroup(groupId, Instant.now(systemClock));
        changed(groupId, false);
    }

    @Transactional
    public GroupDetailResponse transferOwner(UUID groupId, AuthenticatedUser user, UUID memberId) {
        lockAccountState(user);
        requireOwner(groupId, user);
        if (user.id().equals(memberId) || !mapper.memberExists(groupId, memberId)) {
            throw invalid("请选择群内的其他成员");
        }
        Instant now = Instant.now(systemClock);
        mapper.transferOwner(groupId, memberId, now);
        mapper.revokeGroupAccountInvitations(groupId, now);
        rotateInviteCode(groupId);
        chatNotices.ownerChanged(groupId, memberId, now);
        changed(groupId, false);
        return findGroup(groupId, user);
    }

    @Transactional
    public String inviteCode(UUID groupId, AuthenticatedUser user, boolean refresh) {
        lockAccountState(user);
        String owner = mapper.lockOwner(groupId);
        if (owner == null) throw missing();
        requireMember(groupId, user);
        if (!owner.equals(user.id().toString()) && (refresh || !mapper.membersCanInvite(groupId))) throw denied();
        requireOpen(groupId);
        String code = mapper.findInviteCode(groupId);
        if (refresh || code == null) {
            code = newCode();
            mapper.updateInviteCode(groupId, code);
        }
        return code;
    }

    @Transactional
    public GroupDetailResponse setMemberInvitations(UUID groupId, AuthenticatedUser user, boolean allowed) {
        lockAccountState(user);
        requireOwner(groupId, user);
        if (mapper.membersCanInvite(groupId) != allowed) {
            mapper.setMembersCanInvite(groupId, allowed, Instant.now(systemClock));
            if (!allowed) rotateInviteCode(groupId);
            events.publishEvent(new GroupDetailsChangedEvent(groupId));
        }
        return findGroup(groupId, user);
    }

    @Transactional
    public GroupDetailResponse joinByCode(AuthenticatedUser user, String code) {
        lockAccountState(user);
        Instant now = Instant.now(systemClock);
        joinAttempts.entrySet().removeIf(entry -> entry.getValue().isBefore(now.minusSeconds(60)));
        joinAttempts.compute(user.id(), (id, previous) -> {
            if (previous != null && previous.isAfter(now.minusSeconds(1))) {
                throw new GroupException(HttpStatus.TOO_MANY_REQUESTS, ApiErrorCode.AUTH_RATE_LIMITED, "操作太快，请稍后再试");
            }
            return now;
        });
        String foundGroupId = mapper.findGroupByCode(code.strip());
        if (foundGroupId == null) throw invalid("邀请码无效或已更换，请向群主索取最新邀请码");
        UUID groupId = UUID.fromString(foundGroupId);
        if (mapper.lockOwner(groupId) == null
                || !code.strip().equals(mapper.findInviteCode(groupId))) {
            throw invalid("邀请码无效或已更换，请向群主索取最新邀请码");
        }
        addMember(groupId, user.id());
        return findGroup(groupId, user);
    }

    @Transactional
    public void dissolve(UUID groupId, AuthenticatedUser user) {
        lockAccountState(user);
        requireOwner(groupId, user);
        deleteGroup(groupId);
    }

    void deleteGroup(UUID groupId) {
        rtcAccess.closeRoom(roomKey(groupId));
        mapper.revokeGroupAccountInvitations(groupId, Instant.now(systemClock));
        mapper.deleteGroup(groupId);
        changed(groupId, true);
    }

    private void requireOwner(UUID groupId, AuthenticatedUser user) {
        String owner = mapper.lockOwner(groupId);
        if (owner == null) throw missing();
        requireMember(groupId, user);
        if (!owner.equals(user.id().toString())) throw denied();
    }

    private UUID roomKey(UUID groupId) {
        String key = mapper.findRtcRoomKey(groupId);
        if (key == null) throw missing();
        return UUID.fromString(key);
    }

    private String newCode() {
        return AuthSecrets.generate().substring(0, 16);
    }

    void rotateInviteCode(UUID groupId) {
        mapper.updateInviteCode(groupId, newCode());
    }

    private void lockAccountState(AuthenticatedUser user) {
        // 共享账号屏障阻止并发注销；群内变更再取群行锁，不串行其他群的操作。
        if (mapper.lockAccountState() == null) throw new IllegalStateException("服务器状态记录缺失");
        if (!mapper.activeUser(user.id())) throw denied();
    }

    private void changed(UUID groupId, boolean deleted) {
        events.publishEvent(new GroupChangedEvent(groupId, deleted));
    }

    private GroupException missing() {
        return new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在或你已不在此群");
    }

    private GroupException denied() {
        return new GroupException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "只有群主可以执行此操作");
    }

    private String normalizeAvatar(String avatar) {
        try {
            return avatar.isEmpty() ? "" : AvatarImageProcessor.normalize(avatar);
        } catch (AvatarImageProcessor.InvalidAvatarException exception) {
            throw invalid(exception.getMessage());
        }
    }

    private String normalizeName(String value) {
        String name = value.strip();
        if (name.isBlank() || name.codePoints().anyMatch(Character::isISOControl)) {
            throw invalid("请填写有效的群组名称，不要使用控制字符。");
        }
        return name;
    }

    private String normalizeDescription(String value) {
        if (value == null) {
            return "";
        }
        String description = value.strip();
        if (description.codePoints().anyMatch(Character::isISOControl)) {
            throw invalid("群组描述不能包含控制字符");
        }
        return description;
    }

    private GroupSummaryResponse toSummary(GroupView group) {
        return new GroupSummaryResponse(
                group.id(), group.name(), group.description(), group.avatar(), group.role(),
                group.memberCount(), group.createdAt(), group.updatedAt(), group.suspendedAt(), group.suspensionReason(), group.membersCanInvite(), group.membersCanEditProfile());
    }

    private GroupMemberResponse toMember(GroupMember member) {
        return new GroupMemberResponse(
                member.userId(), member.nickname(), member.avatar(), member.signature(), member.role(),
                member.joinedAt());
    }

    private GroupException invalid(String message) {
        return new GroupException(HttpStatus.BAD_REQUEST, ApiErrorCode.INVALID_REQUEST, message);
    }
}
