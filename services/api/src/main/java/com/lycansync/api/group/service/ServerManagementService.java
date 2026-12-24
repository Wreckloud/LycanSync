package com.lycansync.api.group.service;

import com.lycansync.api.auth.event.SessionsRevokedEvent;
import com.lycansync.api.auth.mapper.AccessLinkMapper;
import com.lycansync.api.auth.mapper.AccountLifecycleMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.dto.ServerManagement;
import com.lycansync.api.group.event.GroupChangedEvent;
import com.lycansync.api.group.event.ManagementAction;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.group.mapper.ServerManagementMapper;
import com.lycansync.api.rtc.service.GroupRtcAccessService;
import lombok.RequiredArgsConstructor;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.context.event.EventListener;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

/**
 * 仅服主可用的全服群组、账号和建群权限管理。
 * @author Wreckloud
 * @since 2026-12-06
 */
@Service
@RequiredArgsConstructor
public class ServerManagementService {
    private static final int PAGE_SIZE = 30;
    private final ServerManagementMapper management;
    private final GroupMapper groups;
    private final GroupService groupService;
    private final AccessLinkMapper accessLinks;
    private final AccountLifecycleMapper accounts;
    private final GroupRtcAccessService rtc;
    private final ApplicationEventPublisher events;
    private final Clock clock;
    private final ServerUsageService usage;

    public ServerManagement.Overview overview(AuthenticatedUser actor) {
        requireOwner(actor);
        usage.flush();
        return new ServerManagement.Overview(management.totals(), usage.latest(), management.daily(), usage.pendingRetry());
    }

    public ServerManagement.Page<ServerManagement.Activity> history(AuthenticatedUser actor, int offset) {
        requireOwner(actor);
        if (offset < 0) throw invalid("分页位置无效");
        return page(management.history(offset, PAGE_SIZE + 1));
    }

    @EventListener
    public void record(ManagementAction action) {
        management.appendEvent(action.actor(), action.target(), action.action(), null, action.related(), Instant.now(clock));
    }

    public ServerManagement.GroupCreation creationPolicy(AuthenticatedUser actor) {
        requireOwner(actor);
        return new ServerManagement.GroupCreation(groupService.membersCanCreateGroups());
    }

    @Transactional
    public ServerManagement.GroupCreation setCreationPolicy(AuthenticatedUser actor, ServerManagement.GroupCreation policy) {
        lockServer(actor);
        if (groupService.membersCanCreateGroups() != policy.membersCanCreateGroups()) {
            management.setGroupCreation(policy.membersCanCreateGroups());
            append(actor, null, policy.membersCanCreateGroups() ? "ALLOW_GROUP_CREATION" : "RESTRICT_GROUP_CREATION", null);
        }
        return policy;
    }

    public ServerManagement.Page<ServerManagement.Group> groups(AuthenticatedUser actor, String search, int offset) {
        requireOwner(actor);
        return page(management.groups(search(search, offset), offset, PAGE_SIZE + 1));
    }

    public ServerManagement.Page<ServerManagement.Member> members(AuthenticatedUser actor, String search, int offset) {
        requireOwner(actor);
        return page(management.members(search(search, offset), offset, PAGE_SIZE + 1));
    }

    @Transactional
    public void changeSlots(AuthenticatedUser actor, UUID id, ServerManagement.SlotChange change) {
        lockServer(actor);
        var member = management.member(id);
        if (member == null || member.deletedAt() != null || member.administrator()) throw invalid("无法调整该账号的建群额度");
        if (member.freeGroupSlots() != change.expected()) throw invalid("额度已变化，请重新打开成员管理后再试。");
        if (member.freeGroupSlots() == change.available()) return;
        management.setFreeSlots(id, change.available());
        append(actor, id, "SET_GROUP_SLOTS", member.freeGroupSlots() + " → " + change.available());
    }

    public List<ServerManagement.Event> events(AuthenticatedUser actor, UUID id) {
        requireOwner(actor);
        return management.events(id);
    }

    @Transactional
    public void suspend(AuthenticatedUser actor, UUID id, ServerManagement.SuspensionReason reason) {
        var group = lockGroup(actor, id);
        if (group.suspendedAt() != null) return;
        rtc.closeRoom(UUID.fromString(groups.findRtcRoomKey(id)));
        management.suspend(id, Instant.now(clock), reason);
        groups.revokeGroupAccountInvitations(id, Instant.now(clock));
        append(actor, id, "SUSPEND_GROUP", reason.name());
        events.publishEvent(new GroupChangedEvent(id, false));
    }

    @Transactional
    public void resume(AuthenticatedUser actor, UUID id) {
        var group = lockGroup(actor, id);
        if (group.suspendedAt() == null) return;
        management.resume(id, Instant.now(clock));
        append(actor, id, "RESUME_GROUP", null);
        events.publishEvent(new GroupChangedEvent(id, false));
    }

    @Transactional
    public void dissolve(AuthenticatedUser actor, UUID id, String confirmation) {
        if (!lockGroup(actor, id).name().equals(confirmation)) throw invalid("请输入完整的群名确认解散");
        groupService.deleteGroup(id);
        append(actor, id, "DISSOLVE_GROUP", null);
    }

    @Transactional
    public void handover(AuthenticatedUser actor, UUID id, ServerManagement.Handover request) {
        var group = lockGroup(actor, id);
        if (!request.ownerId().equals(group.restrictedOwnerId()) || !group.name().equals(request.confirmation())) {
            throw invalid("请核对群名和当前群主的限制状态。");
        }
        groupService.transferToMember(id, request.ownerId(), request.memberId());
        record(new ManagementAction(actor.id(), id, "HANDOVER_GROUP", request.memberId()));
    }

    @Transactional
    public void setRestriction(AuthenticatedUser actor, UUID id, ServerManagement.Restriction request) {
        lockServer(actor);
        var member = management.member(id);
        if (member == null || member.administrator() || member.deletedAt() != null || member.bannedAt() != null) {
            throw invalid("仅可限制未封禁的普通账号。");
        }
        if (request == null) {
            if (member.restrictionReason() == null) return;
            management.restrict(id, null, false);
            append(actor, id, "RESTORE_MEMBER", null);
        } else {
            String reason = request.reason().strip();
            if (member.restrictionReason() != null) {
                if (reason.equals(member.restrictionReason()) && member.downloadsBlocked() == request.downloadsBlocked()) return;
                throw invalid("账号已被限制，请核对当前状态。");
            }
            stopParticipation(id);
            management.restrict(id, reason, request.downloadsBlocked());
            append(actor, id, request.downloadsBlocked() ? "RESTRICT_DOWNLOADS" : "RESTRICT_MEMBER", reason);
        }
    }

    private void stopParticipation(UUID id) {
        var roomKeys = new ArrayList<UUID>();
        // 顺序锁定相关群，等已进入写入阶段的消息和入房请求结束，再撤销账号资格。
        for (UUID groupId : groups.findGroupIdsByMember(id).stream().map(UUID::fromString).sorted().toList()) {
            if (groups.lockOwner(groupId) != null) {
                roomKeys.add(UUID.fromString(groups.findRtcRoomKey(groupId)));
            }
        }
        rtc.removeParticipantFromRooms(roomKeys, id, Duration.ofSeconds(10));
        accessLinks.revokeGroupInvitesByCreator(id, Instant.now(clock));
        var state = accounts.state();
        if (state != null && id.equals(state.transferTargetId())) accounts.clearTransfer();
    }

    @Transactional
    public void setBan(AuthenticatedUser actor, UUID id, boolean banned) {
        lockServer(actor);
        var member = management.member(id);
        if (member == null || member.deletedAt() != null) throw invalid("该账号不存在或已注销");
        if (member.administrator()) throw invalid("不能封禁服主账号");
        if ((member.bannedAt() != null) == banned) return;

        if (banned) {
            stopParticipation(id);
            management.ban(id, Instant.now(clock));
            accounts.revokeSessions(id);
            events.publishEvent(new SessionsRevokedEvent(id));
        } else {
            management.unban(id);
        }
        append(actor, id, banned ? "BAN_MEMBER" : "UNBAN_MEMBER", null);
    }

    public boolean groupOwnerInvitationsAllowed(AuthenticatedUser actor) {
        requireOwner(actor);
        return accessLinks.groupOwnerInvitationsAllowed();
    }

    @Transactional
    public boolean setGroupOwnerInvitations(AuthenticatedUser actor, boolean allowed) {
        lockServer(actor);
        if (accessLinks.groupOwnerInvitationsAllowed() != allowed) {
            accessLinks.setGroupOwnerInvitationsAllowed(allowed);
            if (!allowed) accessLinks.revokeDelegatedGroupInvites(Instant.now(clock));
            append(actor, null, allowed ? "ALLOW_OWNER_INVITES" : "RESTRICT_OWNER_INVITES", null);
        }
        return allowed;
    }

    private ServerManagement.Group lockGroup(AuthenticatedUser actor, UUID id) {
        if (groups.lockAccountState() == null) throw new IllegalStateException("服务器状态记录缺失");
        requireOwner(actor);
        if (groups.lockOwner(id) == null) throw new GroupException(HttpStatus.NOT_FOUND, ApiErrorCode.GROUP_NOT_FOUND, "群组不存在");
        return management.group(id);
    }

    private void lockServer(AuthenticatedUser actor) {
        if (!Boolean.TRUE.equals(accessLinks.lockInitialization())) throw invalid("服务器尚未完成首次激活");
        requireOwner(actor);
    }

    private void requireOwner(AuthenticatedUser actor) {
        if (actor == null || !actor.administrator() || !groups.serverOwner(actor.id())) {
            throw new GroupException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "只有服主可以执行此操作");
        }
    }

    private void append(AuthenticatedUser actor, UUID target, String action, String reason) {
        management.appendEvent(actor.id(), target, action, reason, null, Instant.now(clock));
    }

    private String search(String search, int offset) {
        if (offset < 0 || search.length() > 100) throw invalid("搜索条件或分页位置无效");
        return search.strip();
    }

    private <T> ServerManagement.Page<T> page(List<T> results) {
        boolean hasMore = results.size() > PAGE_SIZE;
        return new ServerManagement.Page<>(hasMore ? List.copyOf(results.subList(0, PAGE_SIZE)) : results, hasMore);
    }

    private GroupException invalid(String message) {
        return new GroupException(HttpStatus.BAD_REQUEST, ApiErrorCode.INVALID_REQUEST, message);
    }
}
