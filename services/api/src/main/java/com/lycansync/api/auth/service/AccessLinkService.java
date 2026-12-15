package com.lycansync.api.auth.service;

import com.lycansync.api.auth.config.AccountAccessProperties;
import com.lycansync.api.auth.dto.AccessLinkRequest;
import com.lycansync.api.auth.dto.LoginResponse;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.mapper.AccessLinkMapper;
import com.lycansync.api.auth.mapper.AuthMapper;
import com.lycansync.api.auth.model.AccessLink;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.auth.model.RecoveryMember;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.service.ChatSystemNoticeService;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.event.GroupChangedEvent;
import com.lycansync.api.group.mapper.GroupMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.dao.DataAccessException;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Objects;
import java.util.UUID;

/**
 * 邀请准入、管理员激活与原账号恢复；链接使用和会话替换一起提交。
 *
 * @author Wreckloud
 * @since 2026-10-10
 */
@Service
@Slf4j
@RequiredArgsConstructor
public class AccessLinkService {
    private final AccessLinkMapper links;
    private final AuthMapper users;
    private final AuthService sessions;
    private final AccountAccessProperties settings;
    private final TransactionTemplate transactions;
    private final Clock systemClock;
    private final AccountLifecycleService lifecycle;
    private final GroupMapper groups;
    private final ChatSystemNoticeService chatNotices;
    private final ApplicationEventPublisher events;

    public record GeneratedLink(AccessLink record, String url) { }
    public record LinkPreview(String kind, String status, String serverName, String groupName) { }
    public record GroupInvitationPolicy(boolean canInviteNewAccounts) { }
    public record GroupInvitation(AccessLink record, String usedByNickname) { }

    /**
     * 服主展开单条链接时所需的成员资料。
     * @author Wreckloud
     * @since 2026-12-06
     */
    public record LinkDetails(String creatorNickname, String creatorAvatar, LinkAccount usedBy,
                              AccessLink.RevocationReason revocationReason, LinkAccount revokedBy) { }

    /**
     * 链接详情中的账号展示信息。
     * @author Wreckloud
     * @since 2026-12-06
     */
    public record LinkAccount(String nickname, String avatar) { }

    public GeneratedLink create(AuthenticatedUser administrator, AccessLinkRequest request) {
        requireAdministrator(administrator);
        if (!"INVITE".equals(request.kind()) && !"RECOVERY".equals(request.kind())) throw invalid("请选择邀请或恢复登录");
        if (("RECOVERY".equals(request.kind())) != (request.targetId() != null)) throw invalid("邀请不能指定旧账号，恢复必须指定成员");
        return transactions.execute(status -> {
            requireInitialized();
            requireAdministrator(administrator);
            if (request.targetId() != null) {
                AuthUser target = users.findUserProfile(request.targetId());
                if (target == null || target.deletedAt() != null) throw notFound();
                if (target.administrator()) throw invalid("此入口只恢复普通成员登录");
                if (users.banned(target.id())) throw invalid("请先解除本服封禁，再为该成员恢复登录");
                replaceRecovery(request.targetId(), request.replacesRecoveryId());
            }
            return generate(request.kind(), administrator.id(), request.targetId(), request.note());
        });
    }

    private void replaceRecovery(UUID targetId, UUID expectedId) {
        // 生成与兑换已持有同一把初始化行锁，确认期间别处新建的链接不能被覆盖。
        Instant now = now();
        if (links.hasOtherRecovery(targetId, expectedId, now)) {
            throw new AuthException(HttpStatus.CONFLICT, ApiErrorCode.RECOVERY_LINK_CHANGED,
                    "该成员已有新的恢复链接，请返回列表核对后再生成。");
        }
        links.revokeRecovery(targetId, now);
    }

    public GeneratedLink renew(AuthenticatedUser administrator, UUID id) {
        requireAdministrator(administrator);
        return transactions.execute(status -> {
            requireInitialized();
            requireAdministrator(administrator);
            AccessLink previous = links.lockById(id);
            if (previous == null || previous.creatorId() == null) throw notFound();
            if (previous.consumedAt() != null) throw invalid("已使用邀请不能重新生成；请为该成员创建恢复链接");
            if (previous.inviteGroupId() != null) {
                requireGroupInvitationScope(previous);
                links.revoke(previous.id(), now(), null, AccessLink.RevocationReason.REPLACED);
                return generate("INVITE", previous.creatorId(), null, previous.note(), previous.inviteGroupId());
            }
            if (previous.targetId() != null) replaceRecovery(previous.targetId(), previous.id());
            else links.revoke(previous.id(), now(), null, AccessLink.RevocationReason.REPLACED);
            return generate(previous.kind(), administrator.id(), previous.targetId(), previous.note());
        });
    }

    public GroupInvitationPolicy groupInvitationPolicy(AuthenticatedUser user, UUID groupId) {
        if (!groups.memberExists(groupId, user.id())) throw notFound();
        var group = groups.invitationGroup(groupId);
        return new GroupInvitationPolicy(group != null && !group.suspended() && user.id().equals(group.ownerId()) && canInviteForGroup(user.id()));
    }

    public GeneratedLink createGroupInvitation(AuthenticatedUser user, UUID groupId) {
        return transactions.execute(status -> {
            requireInitialized();
            var group = requireGroupOwner(user, groupId, true);
            if (group.suspended() || !canInviteForGroup(user.id())) throw invalid("本群目前不能邀请新账号，请联系服主");
            return generate("INVITE", user.id(), null, "邀请加入「" + group.name() + "」", groupId);
        });
    }

    public List<GroupInvitation> groupInvitations(AuthenticatedUser user, UUID groupId, int offset) {
        requireGroupOwner(user, groupId, false);
        if (offset < 0) throw invalid("分页位置无效");
        var page = links.groupInvitations(groupId, offset);
        var usedByIds = page.stream().map(AccessLink::resultUserId).filter(Objects::nonNull).distinct().toList();
        var nicknames = new HashMap<UUID, String>();
        if (!usedByIds.isEmpty()) {
            users.findUserNicknames(usedByIds).forEach(userNickname ->
                    nicknames.put(userNickname.id(), userNickname.nickname()));
        }
        return page.stream().map(link -> new GroupInvitation(link, nicknames.get(link.resultUserId()))).toList();
    }

    public GeneratedLink readGroupInvitation(AuthenticatedUser user, UUID groupId, UUID id) {
        return transactions.execute(status -> {
            requireInitialized();
            requireGroupOwner(user, groupId, true);
            AccessLink link = requirePending(id);
            if (!groupId.equals(link.inviteGroupId())) throw notFound();
            return pendingUrl(link);
        });
    }

    public void revokeGroupInvitation(AuthenticatedUser user, UUID groupId, UUID id) {
        transactions.executeWithoutResult(status -> {
            requireInitialized();
            requireGroupOwner(user, groupId, true);
            AccessLink link = links.lockById(id);
            if (link == null || !groupId.equals(link.inviteGroupId())) throw notFound();
            if (link.consumedAt() != null) throw invalid("链接已使用，可在群成员管理中移出该成员");
            links.revoke(id, now(), user.id(), AccessLink.RevocationReason.MANUAL);
        });
    }

    public void revoke(AuthenticatedUser administrator, UUID id) {
        requireAdministrator(administrator);
        transactions.executeWithoutResult(status -> {
            requireInitialized();
            requireAdministrator(administrator);
            AccessLink link = links.lockById(id);
            if (link == null || link.creatorId() == null) throw notFound();
            if (link.consumedAt() != null) throw invalid("已使用链接不能撤销成员账号");
            links.revoke(id, now(), administrator.id(), AccessLink.RevocationReason.MANUAL);
        });
    }

    public List<AccessLink> list(AuthenticatedUser administrator, int offset, String status, String kind) {
        requireAdministrator(administrator);
        if (offset < 0 || !List.of("ALL", "PENDING", "USED", "REVOKED").contains(status)
                || !List.of("", "INVITE", "RECOVERY").contains(kind)) throw invalid("链接筛选条件无效");
        return links.list(offset, status, kind, now());
    }

    public LinkDetails details(AuthenticatedUser administrator, UUID id) {
        requireAdministrator(administrator);
        AccessLink link = links.findById(id);
        if (link == null) throw notFound();
        AuthUser creator = link.creatorId() == null ? null : users.findUserProfile(link.creatorId());
        AuthUser usedBy = link.resultUserId() == null ? null : users.findUserProfile(link.resultUserId());
        AuthUser revokedBy = link.revokedById() == null ? null : users.findUserProfile(link.revokedById());
        return new LinkDetails(creator == null ? null : creator.nickname(), creator == null ? null : creator.avatar(),
                usedBy == null ? null : new LinkAccount(usedBy.nickname(), usedBy.avatar()), link.revocationReason(),
                revokedBy == null ? null : new LinkAccount(revokedBy.nickname(), revokedBy.avatar()));
    }

    public GeneratedLink invitation(AuthenticatedUser administrator) {
        requireAdministrator(administrator);
        return transactions.execute(status -> {
            // 与生成、兑换共用初始化行锁，重复打开邀请窗口不能产生多条新链接。
            requireInitialized();
            requireAdministrator(administrator);
            AccessLink existing = links.pendingInvitation(now());
            if (existing == null) return generate("INVITE", administrator.id(), null, "");
            String token = links.pendingToken(existing.id());
            return new GeneratedLink(existing, token == null ? null : linkUrl(token));
        });
    }

    /**
     * 邀请窗口只需核对当前链接，不返回邀请地址。
     *
     * @author Wreckloud
     * @since 2026-12-12
     */
    public record InvitationStatus(String status) { }

    public InvitationStatus invitationStatus(AuthenticatedUser administrator, UUID id) {
        requireAdministrator(administrator);
        AccessLink link = links.findById(id);
        if (link == null || !"INVITE".equals(link.kind()) || link.inviteGroupId() != null) throw notFound();
        return new InvitationStatus(linkStatus(link, now()));
    }

    public GeneratedLink read(AuthenticatedUser administrator, UUID id) {
        requireAdministrator(administrator);
        return transactions.execute(status -> {
            requireInitialized();
            requireAdministrator(administrator);
            AccessLink link = requirePending(id);
            return pendingUrl(link);
        });
    }

    private GeneratedLink pendingUrl(AccessLink link) {
        requireGroupInvitationScope(link);
        String token = links.pendingToken(link.id());
        if (token == null) throw invalid("这个旧链接无法再次复制，请在链接管理中重新生成。");
        return new GeneratedLink(link, linkUrl(token));
    }

    public void updateNote(AuthenticatedUser administrator, UUID id, String note) {
        requireAdministrator(administrator);
        if (note == null) throw invalid("邀请备注无效");
        validateNote(note);
        transactions.executeWithoutResult(status -> {
            requireInitialized();
            requireAdministrator(administrator);
            requirePending(id);
            if (links.updateNote(id, note.strip()) != 1) throw notFound();
        });
    }

    private AccessLink requirePending(UUID id) {
        AccessLink link = links.lockById(id);
        if (link == null || link.creatorId() == null) throw notFound();
        if (!"PENDING".equals(linkStatus(link, now()))) throw invalid("链接已使用、过期或撤销，请重新查看记录。");
        return link;
    }

    public List<RecoveryMember> recoveryMembers(AuthenticatedUser administrator, String search, int offset, int limit) {
        requireAdministrator(administrator);
        if (offset < 0 || limit < 1 || limit > 100 || search.length() > 100) throw invalid("搜索条件或分页位置无效");
        return links.recoveryMembers(search.strip(), offset, limit, now());
    }

    public List<AuthUser> members(AuthenticatedUser administrator, String search, int offset) {
        requireAdministrator(administrator);
        if (offset < 0 || search.length() > 100) throw invalid("搜索条件或分页位置无效");
        return links.members(search.strip(), offset);
    }

    public LinkPreview preview(String token) {
        String hash = tokenHash(token);
        return transactions.execute(status -> {
            AccessLink link = links.lockByHash(hash);
            if (link == null) throw notFound();
            var group = link.inviteGroupId() == null ? null : groups.invitationGroup(link.inviteGroupId());
            String state = linkStatus(link, now());
            if ("PENDING".equals(state) && link.inviteGroupId() != null && !validGroupInvitation(link, group)) state = "REVOKED";
            return new LinkPreview(link.ownerLogin() ? "OWNER_LOGIN" : link.kind(), state, settings.getServerName(), group == null ? null : group.name());
        });
    }

    public LoginResponse redeem(String token, String redemptionKey, AuthenticatedUser current) {
        return redeem(token, redemptionKey, current, null);
    }

    public LoginResponse redeem(String token, String redemptionKey, AuthenticatedUser current, String recoveryPassword) {
        String hash = tokenHash(token);
        String keyHash = tokenHash(redemptionKey);
        try {
            String sessionToken = Base64.getUrlEncoder().withoutPadding().encodeToString(
                    HexFormat.of().parseHex(AuthSecrets.hash(token + ":" + redemptionKey)));
            return transactions.execute(status -> redeemInTransaction(hash, keyHash, sessionToken, current, recoveryPassword));
        } catch (AuthException | DataAccessException exception) {
            // 业务失败在回滚后记录，不把部分账号或会话提交为成功。
            try {
                links.recordFailure(hash, exception instanceof AuthException ? exception.getMessage() : "账号服务暂时不可用，请重试", now());
            } catch (DataAccessException recordingFailure) {
                exception.addSuppressed(recordingFailure);
                log.error("账号链接失败状态未能保存，异常类型：{}", recordingFailure.getClass().getSimpleName());
            }
            throw exception;
        }
    }

    private LoginResponse redeemInTransaction(String hash, String keyHash, String sessionToken, AuthenticatedUser current, String recoveryPassword) {
        // 所有链接变更先锁同一初始化行，固定顺序避免激活、恢复与撤销交错死锁。
        boolean initialized = initializedForUpdate();
        AccessLink link = links.lockByHash(hash);
        if (link == null) throw notFound();
        Instant now = now();
        if (current != null) throw invalid("已经登录，请先退出当前账号；对应原账号可以直接进入应用");
        if (link.ownerLogin() && (!initialized || !link.targetId().equals(lifecycle.state().ownerId()))) {
            throw invalid("服主已变更，请在服务器终端重新生成登录链接。");
        }
        if (link.consumedAt() != null && link.expiresAt().isAfter(now)
                && link.consumedAt().plus(Duration.ofMinutes(2)).isAfter(now)
                && keyHash.equals(links.redemptionKeyHash(link.id()))) {
            // 原响应丢失时，只有原客户端的独立重试凭据能取回同一账号。
            AuthUser previous = users.findUserProfile(link.resultUserId());
            if (previous == null) throw notFound();
            var session = users.findSessionUser(AuthSecrets.hash(sessionToken), now);
            if (session == null || !session.id().equals(previous.id())) {
                if (link.ownerLogin()) throw invalid("原会话已结束，请在服务器终端重新生成登录链接。");
                throw invalid("原会话已结束，请联系服主恢复登录");
            }
            return new LoginResponse(sessionToken, previous);
        }
        if (!"PENDING".equals(linkStatus(link, now))) {
            if (link.ownerLogin()) throw invalid("登录链接已失效，请在服务器终端重新生成。");
            throw invalid("链接已使用、过期或撤销，请联系服主");
        }
        requireGroupInvitationScope(link);
        AuthUser user;
        if ("RECOVERY".equals(link.kind())) {
            user = users.findUserProfile(link.targetId());
            if (user == null || user.deletedAt() != null || user.administrator() != link.ownerLogin()) throw notFound();
        } else {
            boolean administrator = "ACTIVATE".equals(link.kind());
            if (administrator ? initialized : !initialized) throw invalid("服务器初始化状态不允许此次操作");
            if (administrator && users.markInitialized(now) != 1) throw invalid("服务器已经激活");
            user = new AuthUser(UUID.randomUUID(), "行者" + links.nextGuestNumber(), DefaultAvatar.value(), administrator, "", now);
            users.insertUser(user, now);
            if (administrator && recoveryPassword != null) lifecycle.initializeRecovery(user.id(), recoveryPassword);
        }
        completeInvitation(link, user, keyHash, now);
        if (link.ownerLogin()) return lifecycle.finishOwnerRecovery(user, sessionToken);
        return new LoginResponse(sessions.issueSession(user, sessionToken), user);
    }

    public GeneratedLink activation() {
        return transactions.execute(status -> {
            if (initializedForUpdate()) return null;
            links.revokeActivation(now());
            return generate("ACTIVATE", null, null, "首次管理员激活");
        });
    }

    private GeneratedLink generate(String kind, UUID creator, UUID target, String note) {
        return generate(kind, creator, target, note, null);
    }

    private GeneratedLink generate(String kind, UUID creator, UUID target, String note, UUID groupId) {
        if (settings.getPublicUrl().isBlank()) throw invalid("服务器尚未配置公开入口地址");
        validateNote(note);
        Instant now = now();
        Duration lifetime = "INVITE".equals(kind) ? Duration.ofDays(3) : Duration.ofHours(12);
        AccessLink link = new AccessLink(UUID.randomUUID(), kind, creator, target, note == null ? "" : note.strip(), now,
                now.plus(lifetime), null, null, null, null, null, null, null, groupId);
        String token = AuthSecrets.generate();
        links.insert(link, AuthSecrets.hash(token), "ACTIVATE".equals(kind) ? null : token);
        return new GeneratedLink(link, linkUrl(token));
    }

    String registrationInviteHash(String token) { return token == null ? null : tokenHash(token); }

    AccessLink requireRegistrationInvite(String hash) {
        if (hash == null) throw invalid("首次使用 QQ 登录需要邀请，请先打开收到的邀请链接");
        AccessLink link = links.lockByHash(hash);
        if (link == null || !"INVITE".equals(link.kind()) || !"PENDING".equals(linkStatus(link, now()))) {
            throw invalid("邀请链接已使用、过期或撤销，请获取新邀请");
        }
        requireGroupInvitationScope(link);
        return link;
    }

    void completeInvitation(AccessLink link, AuthUser user, String keyHash, Instant now) {
        UUID groupId = link.inviteGroupId();
        if (groupId != null) {
            if (groups.addMember(groupId, user.id(), now) != 1) throw invalid("无法加入邀请指定的群组，请重新检查链接");
            groups.touchGroup(groupId, now);
            chatNotices.memberJoined(groupId, user.id(), now);
            events.publishEvent(new GroupChangedEvent(groupId, false));
        }
        if (links.consume(link.id(), user.id(), keyHash, now) != 1) throw invalid("链接已被使用或已过期，请重新检查");
    }

    private GroupMapper.InvitationGroup requireGroupOwner(AuthenticatedUser user, UUID groupId, boolean lock) {
        if (lock && groups.lockOwner(groupId) == null) throw notFound();
        var group = groups.invitationGroup(groupId);
        if (group == null || !groups.memberExists(groupId, user.id())) throw notFound();
        if (!user.id().equals(group.ownerId())) throw new AuthException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "只有群主可以管理本群新人邀请");
        return group;
    }

    private void requireGroupInvitationScope(AccessLink link) {
        UUID groupId = link.inviteGroupId();
        if (groupId == null) return;
        if (groups.lockOwner(groupId) == null || !validGroupInvitation(link, groups.invitationGroup(groupId))) {
            throw invalid("群组或邀请权限已变化，请联系群主获取新邀请");
        }
    }

    private boolean validGroupInvitation(AccessLink link, GroupMapper.InvitationGroup group) {
        return group != null && !group.suspended() && group.ownerId().equals(link.creatorId())
                && groups.memberExists(link.inviteGroupId(), link.creatorId()) && canInviteForGroup(link.creatorId());
    }

    private boolean canInviteForGroup(UUID userId) {
        return links.groupOwnerInvitationsAllowed() || groups.serverOwner(userId);
    }

    private void validateNote(String note) {
        if (note != null && (note.length() > 100 || note.codePoints().anyMatch(Character::isISOControl))) throw invalid("邀请备注无效");
    }
    private String linkUrl(String token) {
        if (settings.getPublicUrl().isBlank()) throw invalid("服务器尚未配置公开入口地址");
        return settings.getPublicUrl() + "/join#token=" + token;
    }

    public static String linkStatus(AccessLink link, Instant now) {
        if (link.consumedAt() != null) return "COMPLETED";
        if (link.revokedAt() != null) return "REVOKED";
        if (!link.expiresAt().isAfter(now)) return "EXPIRED";
        return "PENDING";
    }

    private boolean initializedForUpdate() {
        Boolean initialized = links.lockInitialization();
        if (initialized == null) throw new IllegalStateException("系统初始化记录缺失");
        return initialized;
    }
    private void requireInitialized() { if (!initializedForUpdate()) throw invalid("请先完成管理员激活"); }
    private void requireAdministrator(AuthenticatedUser user) {
        if (user == null || !user.administrator()) throw new AuthException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "只有服主可以管理邀请和成员");
        AuthUser current = users.findUserProfile(user.id());
        if (current == null || current.deletedAt() != null || !current.administrator()) {
            throw new AuthException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "服主身份已变化，请重新进入账号设置");
        }
    }
    private String tokenHash(String token) {
        if (token == null || !token.matches("[A-Za-z0-9_-]{43}")) throw invalid("链接凭据无效");
        return AuthSecrets.hash(token);
    }
    private Instant now() { return Instant.now(systemClock); }
    private AuthException invalid(String message) { return new AuthException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST, message); }
    private AuthException notFound() { return new AuthException(HttpStatus.NOT_FOUND, ApiErrorCode.ACCOUNT_NOT_FOUND, "链接或成员不存在"); }
}
