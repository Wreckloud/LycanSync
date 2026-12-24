package com.lycansync.api.auth;

import com.lycansync.api.auth.dto.AccessLinkRequest;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AccessLinkService;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.auth.service.ProfileService;
import com.lycansync.api.group.dto.UpdateGroupRequest;
import com.lycansync.api.chat.service.ChatService;
import com.lycansync.api.group.dto.CreateGroupRequest;
import com.lycansync.api.group.dto.ServerManagement;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.group.service.GroupService;
import com.lycansync.api.group.service.ServerManagementService;
import com.lycansync.api.group.service.ServerUsageService;
import com.lycansync.api.rtc.service.GroupRtcAccessService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.verify;

/**
 * 在 PostgreSQL 验证托管服开通、停用、解散与账号封禁。
 * @author Wreckloud
 * @since 2026-12-06
 */
@Testcontainers
@SpringBootTest(properties = {"lycansync.account.public-url=https://example.com", "lycansync.groups.hosted=true"})
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class ServerManagementApplicationIT {
    @Container
    static final PostgreSQLContainer<?> POSTGRES = new PostgreSQLContainer<>("postgres:18.6-bookworm");

    @DynamicPropertySource
    static void database(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
        registry.add("spring.flyway.url", POSTGRES::getJdbcUrl);
        registry.add("spring.flyway.user", POSTGRES::getUsername);
        registry.add("spring.flyway.password", POSTGRES::getPassword);
    }

    @Autowired private AccessLinkService links;
    @Autowired private AuthService sessions;
    @Autowired private ProfileService profiles;
    @Autowired private GroupService groups;
    @Autowired private GroupMapper groupMapper;
    @Autowired private ChatService chat;
    @Autowired private ServerManagementService management;
    @Autowired private JdbcClient jdbc;
    @Autowired private ServerUsageService usage;
    @MockitoBean private GroupRtcAccessService rtc;
    private AuthenticatedUser owner;

    @BeforeEach
    void setup() {
        usage.flush();
        jdbc.sql("TRUNCATE server_active_account, server_usage_daily, server_management_event, diagnostic_automatic_upload, diagnostic_report, rtc_voice_time, system_state, auth_qq_identity, group_invitation_use, auth_access_link, user_presence, chat_attachment, chat_file_delivery, chat_file_attachment, chat_file_upload_reservation, chat_message_reedit, chat_priority_seen, chat_message, group_member, chat_group, auth_session, auth_local_credential, app_user").update();
        jdbc.sql("INSERT INTO system_state(id) VALUES (1)").update();
        var activation = links.redeem(token(links.activation()), AuthSecrets.generate(), null);
        owner = sessions.authenticate(activation.sessionToken());
    }

    @Test
    void onlyOwnerCanManageGroupsAndOpenCreation() {
        var member = sessions.authenticate(invite());
        assertThat(management.creationPolicy(owner).membersCanCreateGroups()).isFalse();
        assertThatThrownBy(() -> groups.createGroup(member, new CreateGroupRequest("自行建群", "", ""))).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> management.groups(member, "", 0)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> management.members(member, "", 0)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> management.setCreationPolicy(member, new ServerManagement.GroupCreation(true))).isInstanceOf(GroupException.class);
        var group = groups.createGroup(owner, new CreateGroupRequest("服主开通", "", ""));
        management.setCreationPolicy(owner, new ServerManagement.GroupCreation(true));
        var other = groups.createGroup(member, new CreateGroupRequest("成员创建", "", ""));
        assertThat(groups.findGroups(owner)).hasSize(1);
        assertThat(management.groups(owner, "", 0).items()).extracting(ServerManagement.Group::id).containsExactlyInAnyOrder(group.id(), other.id());
        assertThat(management.groups(owner, "成员创", 0).items()).extracting(ServerManagement.Group::id).containsExactly(other.id());
    }

    @Test
    void groupInvitationsRespectBothPermissionsAndRecordSuccessfulUses() {
        var leader = sessions.authenticate(invite());
        var member = sessions.authenticate(invite());
        var colleague = sessions.authenticate(invite());
        var group = groups.createGroup(owner, new CreateGroupRequest("周末联机", "", ""));
        var otherGroup = groups.createGroup(owner, new CreateGroupRequest("读书会", "", ""));
        links.joinGroup(leader, token(links.createGroupInvitation(owner, group.id(), null)));
        links.joinGroup(member, token(links.createGroupInvitation(owner, group.id(), null)));
        groups.transferOwner(group.id(), owner, leader.id());
        assertThat(management.groupOwnerInvitationsAllowed(owner)).isTrue();
        management.setGroupOwnerInvitations(owner, false);
        assertThat(links.createGroupInvitation(leader, group.id(), null).record().registrationAllowed()).isFalse();
        assertThatThrownBy(() -> links.createGroupInvitation(member, group.id(), null)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> groups.setMemberInvitations(group.id(), member, true)).isInstanceOf(GroupException.class);

        assertThat(groups.setMemberInvitations(group.id(), leader, true).membersCanInvite()).isTrue();
        String code = token(links.createGroupInvitation(member, group.id(), null));
        links.joinGroup(colleague, code);
        assertThat(groups.findGroups(colleague)).extracting(view -> view.id()).containsExactly(group.id());
        assertThat(chat.findMessages(group.id(), leader, null, null).messages()).last()
                .satisfies(message -> assertThat(message.content()).isEqualTo(colleague.nickname() + "加入了群聊"));
        assertThatThrownBy(() -> links.redeem(code, AuthSecrets.generate(), null)).isInstanceOf(AuthException.class);
        links.joinGroup(colleague, code);
        assertThat(links.createGroupInvitation(member, group.id(), null).record().useCount()).isEqualTo(1);
        assertThatThrownBy(() -> management.setGroupOwnerInvitations(leader, true)).isInstanceOf(GroupException.class);
        management.setGroupOwnerInvitations(owner, true);
        var authorized = links.createGroupInvitation(member, group.id(), null);
        assertThat(authorized.record().registrationAllowed()).isTrue();
        assertThat(token(authorized)).isNotEqualTo(code);
        assertThat(links.createGroupInvitation(member, group.id(), null).url()).isEqualTo(authorized.url());
        assertThat(links.groupInvitations(member, group.id(), 0)).allMatch(item -> item.record().creatorId().equals(member.id()));

        var shared = links.createGroupInvitation(leader, group.id(), null);
        assertThat(links.preview(token(shared)).groupName()).isEqualTo("周末联机");
        assertThatThrownBy(() -> links.readGroupInvitation(owner, otherGroup.id(), shared.record().id())).isInstanceOf(AuthException.class);
        assertThat(links.invitation(owner).record().inviteGroupId()).isNull();
        String retryKey = AuthSecrets.generate();
        var newcomer = links.redeem(token(shared), retryKey, null);
        assertThat(groups.findGroups(sessions.authenticate(newcomer.sessionToken()))).extracting(view -> view.id()).containsExactly(group.id());
        assertThat(links.redeem(token(shared), retryKey, null).sessionToken()).isEqualTo(newcomer.sessionToken());
        assertThat(links.groupInvitations(leader, group.id(), 0)).anyMatch(row -> row.usedByNicknames().contains(newcomer.user().nickname()));
        assertThat(jdbc.sql("SELECT type FROM chat_message WHERE group_id = :groupId AND sender_user_id = :userId")
                .param("groupId", group.id()).param("userId", newcomer.user().id()).query(String.class).list())
                .containsExactly("MEMBER_JOINED");

        var delegated = links.createGroupInvitation(owner, group.id(), null);
        var revoked = links.createGroupInvitation(leader, group.id(), null);
        management.setGroupOwnerInvitations(owner, false);
        management.setGroupOwnerInvitations(owner, true);
        assertThat(links.preview(token(revoked)).status()).isEqualTo("REVOKED");
        assertThat(links.preview(token(delegated)).status()).isEqualTo("REVOKED");
        groups.setMemberInvitations(group.id(), leader, false);
        assertThat(token(links.createGroupInvitation(leader, group.id(), null))).isNotEqualTo(code);
        assertThatThrownBy(() -> links.createGroupInvitation(member, group.id(), null)).isInstanceOf(AuthException.class);
        assertThat(groups.findGroups(colleague)).hasSize(1);

        var beforeTransfer = links.createGroupInvitation(leader, group.id(), null);
        groups.transferOwner(group.id(), leader, member.id());
        assertThat(links.preview(token(beforeTransfer)).status()).isEqualTo("REVOKED");
        var beforeBan = links.createGroupInvitation(member, group.id(), null);
        management.setBan(owner, member.id(), true);
        assertThat(links.preview(token(beforeBan)).status()).isEqualTo("REVOKED");
    }

    @Test
    void suspendedGroupKeepsHistoryAndBlocksWritesAdmissionAndJoin() {
        var member = sessions.authenticate(invite());
        var invitee = sessions.authenticate(invite());
        management.setCreationPolicy(owner, new ServerManagement.GroupCreation(true));
        var group = groups.createGroup(member, new CreateGroupRequest("付费群", "", ""));
        var room = UUID.fromString(groupMapper.findRtcRoomKey(group.id()));
        var code = token(links.createGroupInvitation(member, group.id(), null));
        chat.sendMessage(group.id(), member, "旧消息", null, null, null, null, null);
        assertThatThrownBy(() -> management.suspend(member, group.id(), ServerManagement.SuspensionReason.MODERATION)).isInstanceOf(GroupException.class);
        management.suspend(owner, group.id(), ServerManagement.SuspensionReason.SERVICE_ENDED);
        verify(rtc).closeRoom(room);
        assertThat(groups.findGroup(group.id(), member).suspensionReason()).isEqualTo("SERVICE_ENDED");
        assertThat(chat.findMessages(group.id(), member, null, null).messages()).hasSize(1);
        assertThatThrownBy(() -> chat.sendMessage(group.id(), member, "新消息", null, null, null, null, null)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> links.joinGroup(invitee, code)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> groups.lockMemberRoomKey(group.id(), member)).isInstanceOf(GroupException.class);
        assertThat(groupMapper.lockRtcGroup(room)).isNull();
        groups.requireDownload(group.id(), member);
        assertThat(groups.updateGroup(group.id(), member, new UpdateGroupRequest(null, "到期后说明", null)).description())
                .isEqualTo("到期后说明");
        management.resume(owner, group.id());
        assertThat(groups.findGroup(group.id(), member).suspendedAt()).isNull();
        assertThat(groups.lockMemberRoomKey(group.id(), member)).isEqualTo(room);
        assertThatThrownBy(() -> management.dissolve(owner, group.id(), "错的群名")).isInstanceOf(GroupException.class);
        management.dissolve(owner, group.id(), "付费群");
        assertThat(management.groups(owner, "", 0).items()).isEmpty();
        assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE group_id = :id").param("id", group.id()).query(Long.class).single()).isZero();
        assertThat(management.events(owner, group.id())).extracting(ServerManagement.Event::action)
                .containsExactly("DISSOLVE_GROUP", "RESUME_GROUP", "SUSPEND_GROUP", "CREATE_GROUP");
    }

    @Test
    void restrictionPreservesReadingAndOtherMembersAndRequiresConfirmedHandover() {
        String token = invite();
        var leader = sessions.authenticate(token);
        var peer = sessions.authenticate(invite());
        var group = groups.createGroup(owner, new CreateGroupRequest("联机", "", ""));
        var other = groups.createGroup(owner, new CreateGroupRequest("另一群", "", ""));
        var id = group.id();
        links.joinGroup(leader, token(links.createGroupInvitation(owner, id, null)));
        links.joinGroup(peer, token(links.createGroupInvitation(owner, id, null)));
        groups.transferOwner(id, owner, leader.id());
        String revoked = token(links.createGroupInvitation(leader, id, null));
        var handover = new ServerManagement.Handover(leader.id(), peer.id(), "联机");
        var restriction = new ServerManagement.Restriction("暂时限制发言", true);
        assertThatThrownBy(() -> management.handover(owner, id, handover)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> management.setRestriction(peer, leader.id(), restriction)).isInstanceOf(GroupException.class);
        management.setRestriction(owner, leader.id(), restriction);
        var current = sessions.authenticate(token);
        assertThat(current.restrictionReason()).isEqualTo(restriction.reason());
        assertThat(current.downloadsBlocked()).isTrue();
        assertThatThrownBy(() -> groups.requireDownload(id, leader)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> chat.sendMessage(id, leader, "在途", null, null, null, null, null)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> groups.createGroup(leader, new CreateGroupRequest("新群", "", ""))).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> groups.updateGroup(id, leader, new UpdateGroupRequest("覆盖", null, null))).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> groups.lockMemberRoomKey(id, leader)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> groups.transferOwner(id, leader, peer.id())).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> links.createGroupInvitation(leader, id, null)).isInstanceOf(AuthException.class);
        String otherCode = token(links.createGroupInvitation(owner, other.id(), null));
        assertThatThrownBy(() -> links.joinGroup(leader, otherCode)).isInstanceOf(AuthException.class);
        chat.sendMessage(id, peer, "照常聊天", null, null, null, null, null);
        assertThat(chat.findMessages(id, current, null, null).messages()).isNotEmpty();
        profiles.appeal(current, "请复核");
        profiles.appeal(current, "补充说明");
        assertThat(management.members(owner, leader.id().toString(), 0).items().get(0).appeal()).isEqualTo("补充说明");
        management.handover(owner, id, handover);
        assertThatThrownBy(() -> management.handover(owner, id, handover)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> groups.transferOwner(id, peer, leader.id())).isInstanceOf(GroupException.class);
        groups.removeMember(id, current, current.id());
        management.setRestriction(owner, leader.id(), null);
        assertThat(sessions.authenticate(token).restrictionReason()).isNull();
        assertThatThrownBy(() -> profiles.appeal(current, "过期")).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> links.joinGroup(leader, revoked)).isInstanceOf(AuthException.class);
        links.joinGroup(leader, otherCode);
        management.setRestriction(owner, leader.id(), new ServerManagement.Restriction("只读", false));
        groups.requireDownload(other.id(), current);
        management.setBan(owner, leader.id(), true);
        assertThatThrownBy(() -> sessions.authenticate(token)).isInstanceOf(AuthException.class);
    }

    @Test
    void usageFailureDoesNotBlockChatAndRetriedBatchIsCountedOnce() {
        var id = groups.createGroup(owner, new CreateGroupRequest("晚间联机", "", "")).id();
        jdbc.sql("ALTER TABLE server_usage_daily ADD CONSTRAINT test_stats_failure CHECK (downloaded_bytes = 0)").update();
        try {
            usage.downloaded(22);
            usage.flush();
            assertThat(usage.pendingRetry()).isTrue();
            chat.sendMessage(id, owner, "统计失败时照常发言", null, null, null, null, null);
            usage.downloaded(20);
        } finally {
            jdbc.sql("ALTER TABLE server_usage_daily DROP CONSTRAINT test_stats_failure").update();
        }
        usage.flush();
        assertThat(usage.pendingRetry()).isFalse();
        assertThat(management.overview(owner).days().get(0).downloadedBytes()).isEqualTo(42);
        assertThat(chat.findMessages(id, owner, null, null).messages()).hasSize(1);
    }

    @Test
    void historyAndUsageArePrivateAndCountCommittedChanges() {
        var peer = sessions.authenticate(invite());
        var group = groups.createGroup(owner, new CreateGroupRequest("私人群组", "", ""));
        String invitation = token(links.createGroupInvitation(owner, group.id(), null));
        links.joinGroup(peer, invitation);
        groups.setMemberInvitations(group.id(), owner, true);
        var other = links.createGroupInvitation(peer, group.id(), null);
        groups.setMemberInvitations(group.id(), owner, false);
        groups.removeMember(group.id(), owner, peer.id());
        usage.active(owner.id());
        usage.active(owner.id());
        usage.active(peer.id());
        usage.sample(5, 2);
        usage.sample(3, 1);
        usage.downloaded(20);
        assertThatThrownBy(() -> management.history(peer, 0)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> management.overview(peer)).isInstanceOf(GroupException.class);
        var result = management.overview(owner);
        assertThat(result.totals().accounts()).isEqualTo(2);
        assertThat(result.totals().groups()).isEqualTo(1);
        assertThat(result.media().voice()).isEqualTo(3);
        assertThat(result.media().shares()).isEqualTo(1);
        var day = result.days().get(0);
        assertThat(day.activeAccounts()).isEqualTo(2);
        assertThat(day.peakVoice()).isEqualTo(5);
        assertThat(day.peakShares()).isEqualTo(2);
        usage.downloaded(4);
        assertThat(management.overview(owner).days().get(0).downloadedBytes()).isEqualTo(24);
        var history = management.history(owner, 0).items();
        assertThat(history).extracting(ServerManagement.Activity::action)
                .contains("CREATE_GROUP", "CREATE_INVITE", "JOIN_GROUP", "ALLOW_GROUP_INVITE", "DENY_GROUP_INVITE", "REMOVE_MEMBER", "REVOKE_INVITE");
        assertThat(history.toString()).doesNotContain(invitation, token(other));
        assertThat(management.history(owner, history.size()).items()).isEmpty();
    }

    @Test
    void banRevokesSessionsAndRecoveryWithoutRemovingMembership() {
        String originalToken = invite();
        var member = sessions.authenticate(originalToken);
        var group = groups.createGroup(owner, new CreateGroupRequest("同一服务器", "", ""));
        links.joinGroup(member, token(links.createGroupInvitation(owner, group.id(), null)));
        var recovery = links.create(owner, new AccessLinkRequest("RECOVERY", member.id(), ""));
        assertThatThrownBy(() -> management.setBan(owner, owner.id(), true)).isInstanceOf(GroupException.class);
        management.setBan(owner, member.id(), true);
        assertThatThrownBy(() -> sessions.authenticate(originalToken)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> links.redeem(token(recovery), AuthSecrets.generate(), null)).isInstanceOf(AuthException.class);
        assertThat(groupMapper.memberExists(group.id(), member.id())).isFalse();
        assertThat(groupMapper.membershipExists(group.id(), member.id())).isTrue();
        assertThat(management.members(owner, member.id().toString(), 0).items().get(0).bannedAt()).isNotNull();
        management.setBan(owner, member.id(), false);
        assertThatThrownBy(() -> sessions.authenticate(originalToken)).isInstanceOf(AuthException.class);
        var restored = links.redeem(token(recovery), AuthSecrets.generate(), null);
        assertThat(sessions.authenticate(restored.sessionToken()).id()).isEqualTo(member.id());
        assertThat(groupMapper.memberExists(group.id(), member.id())).isTrue();
    }

    @Test
    void onlyOneRegistrationCanUseTheLastPlaceAndFailedAttemptsLeaveNoAccount() throws Exception {
        var group = groups.createGroup(owner, new CreateGroupRequest("联机", "", ""));
        var link = links.createGroupInvitation(owner, group.id(), null);
        assertThat(link.record().expiresAt()).isEqualTo(link.record().createdAt().plusSeconds(7 * 86400));
        for (int i = 0; i < 9; i++) links.redeem(token(link), AuthSecrets.generate(), null);
        int accounts = jdbc.sql("SELECT count(*) FROM app_user").query(Integer.class).single();
        var start = new CountDownLatch(1);
        var workers = Executors.newFixedThreadPool(2);
        try {
            java.util.concurrent.Callable<Boolean> useLast = () -> {
                start.await();
                try {
                    links.redeem(token(link), AuthSecrets.generate(), null);
                    return true;
                } catch (AuthException denied) {
                    assertThat(denied.getMessage()).contains("链接已使用");
                    return false;
                }
            };
            var first = workers.submit(useLast);
            var second = workers.submit(useLast);
            start.countDown();
            assertThat(first.get(10, TimeUnit.SECONDS)).isNotEqualTo(second.get(10, TimeUnit.SECONDS));
        } finally {
            workers.shutdownNow();
        }
        assertThat(jdbc.sql("SELECT count(*) FROM app_user").query(Integer.class).single()).isEqualTo(accounts + 1);
        assertThat(groups.findGroup(group.id(), owner).memberCount()).isEqualTo(11);
        assertThat(jdbc.sql("SELECT count(*) FROM group_invitation_use WHERE link_id = ?")
                .param(link.record().id()).query(Integer.class).single()).isEqualTo(10);
        assertThat(links.preview(token(link)).status()).isEqualTo("COMPLETED");
        var next = links.createGroupInvitation(owner, group.id(), null);
        assertThat(next.record().id()).isNotEqualTo(link.record().id());
        jdbc.sql("UPDATE auth_access_link SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = ?")
                .param(next.record().id()).update();
        assertThat(links.preview(token(next)).status()).isEqualTo("EXPIRED");
        var refreshed = links.createGroupInvitation(owner, group.id(), null);
        links.revokeGroupInvitation(owner, group.id(), refreshed.record().id());
        assertThatThrownBy(() -> links.redeem(token(refreshed), AuthSecrets.generate(), null)).isInstanceOf(AuthException.class);
        assertThat(jdbc.sql("SELECT count(*) FROM app_user").query(Integer.class).single()).isEqualTo(accounts + 1);
    }

    @Test
    void concurrentCreationAndTransferKeepOneSlotWithItsGroup() throws Exception {
        var leader = sessions.authenticate(invite());
        var recipient = sessions.authenticate(invite());
        var free = new ServerManagement.SlotChange(0, 1);
        assertThatThrownBy(() -> management.changeSlots(recipient, leader.id(), free)).isInstanceOf(GroupException.class);
        management.changeSlots(owner, leader.id(), free);
        assertThat(groups.creationAccess(leader).freeGroupSlots()).isOne();
        var pool = Executors.newFixedThreadPool(2);
        var start = new CountDownLatch(1);
        try {
            java.util.concurrent.Callable<Boolean> create = () -> {
                start.await();
                try {
                    groups.createGroup(leader, new CreateGroupRequest("好友群", "", ""));
                    return true;
                } catch (GroupException denied) {
                    assertThat(denied.getMessage()).contains("建群额度");
                    return false;
                }
            };
            var first = pool.submit(create);
            var second = pool.submit(create);
            start.countDown();
            assertThat(first.get(10, TimeUnit.SECONDS)).isNotEqualTo(second.get(10, TimeUnit.SECONDS));
        } finally {
            pool.shutdownNow();
        }
        var id = groups.findGroups(leader).get(0).id();
        assertThat(groups.creationAccess(leader)).isEqualTo(new ServerManagement.CreationAccess(false, 0, 1));
        links.joinGroup(recipient, token(links.createGroupInvitation(leader, id, null)));
        management.suspend(owner, id, ServerManagement.SuspensionReason.SERVICE_ENDED);
        assertThat(groups.creationAccess(leader).usedGroupSlots()).isOne();
        groups.transferOwner(id, leader, recipient.id());
        assertThat(groups.creationAccess(leader)).isEqualTo(new ServerManagement.CreationAccess(false, 0, 0));
        assertThat(groups.creationAccess(recipient).usedGroupSlots()).isOne();
        groups.dissolve(id, recipient);
        assertThat(groups.creationAccess(recipient).freeGroupSlots()).isOne();
        management.changeSlots(owner, recipient.id(), new ServerManagement.SlotChange(1, 3));
        assertThatThrownBy(() -> management.changeSlots(owner, recipient.id(), free)).isInstanceOf(GroupException.class);
        management.changeSlots(owner, recipient.id(), new ServerManagement.SlotChange(3, 1));
        var fresh = groups.createGroup(recipient, new CreateGroupRequest("新群", "", ""));
        assertThat(fresh.id()).isNotEqualTo(id);
        assertThat(fresh.memberCount()).isOne();
        assertThat(management.events(owner, recipient.id())).anyMatch(event -> "SET_GROUP_SLOTS".equals(event.action()));
        management.setCreationPolicy(owner, new ServerManagement.GroupCreation(true));
        var personal = groups.createGroup(recipient, new CreateGroupRequest("自行建群", "", ""));
        groups.dissolve(personal.id(), recipient);
        assertThat(groups.creationAccess(recipient).freeGroupSlots()).isZero();
    }

    private String invite() {
        return links.redeem(token(links.create(owner, new AccessLinkRequest("INVITE", null, ""))), AuthSecrets.generate(), null).sessionToken();
    }

    private String token(AccessLinkService.GeneratedLink generated) {
        return generated.url().substring(generated.url().indexOf("#") + 7);
    }
}
