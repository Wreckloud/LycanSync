package com.lycansync.api.auth;

import com.lycansync.api.auth.dto.AccessLinkRequest;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AccessLinkService;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.chat.service.ChatService;
import com.lycansync.api.group.dto.CreateGroupRequest;
import com.lycansync.api.group.dto.ServerManagement;
import com.lycansync.api.group.exception.GroupException;
import com.lycansync.api.group.mapper.GroupMapper;
import com.lycansync.api.group.service.GroupService;
import com.lycansync.api.group.service.ServerManagementService;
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
    @Autowired private GroupService groups;
    @Autowired private GroupMapper groupMapper;
    @Autowired private ChatService chat;
    @Autowired private ServerManagementService management;
    @Autowired private JdbcClient jdbc;
    @MockitoBean private GroupRtcAccessService rtc;
    private AuthenticatedUser owner;

    @BeforeEach
    void setup() {
        jdbc.sql("TRUNCATE server_management_event, diagnostic_automatic_upload, diagnostic_report, rtc_voice_time, system_state, auth_qq_identity, auth_access_link, user_presence, chat_attachment, chat_file_delivery, chat_file_attachment, chat_file_upload_reservation, chat_message_reedit, chat_message, group_member, chat_group, auth_session, auth_local_credential, app_user").update();
        jdbc.sql("INSERT INTO system_state(id) VALUES (1)").update();
        var activation = links.redeem(token(links.activation()), AuthSecrets.generate(), null, "owner-recovery-test-password");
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
    void groupOwnerInvitationsAreScopedAndMemberSharingNeverCreatesAccounts() {
        var leader = sessions.authenticate(invite());
        var member = sessions.authenticate(invite());
        var colleague = sessions.authenticate(invite());
        var group = groups.createGroup(owner, new CreateGroupRequest("周末联机", "", ""));
        var otherGroup = groups.createGroup(owner, new CreateGroupRequest("读书会", "", ""));
        groups.addMember(group.id(), owner, leader.id());
        groups.addMember(group.id(), owner, member.id());
        groups.transferOwner(group.id(), owner, leader.id());
        assertThat(management.groupOwnerInvitationsAllowed(owner)).isFalse();
        assertThatThrownBy(() -> links.createGroupInvitation(leader, group.id())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> groups.inviteCode(group.id(), member, false)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> groups.setMemberInvitations(group.id(), member, true)).isInstanceOf(GroupException.class);

        assertThat(groups.setMemberInvitations(group.id(), leader, true).membersCanInvite()).isTrue();
        String code = groups.inviteCode(group.id(), member, false);
        groups.joinByCode(colleague, code);
        assertThat(groups.findGroups(colleague)).extracting(view -> view.id()).containsExactly(group.id());
        assertThat(chat.findMessages(group.id(), leader, null, null).messages()).last()
                .satisfies(message -> assertThat(message.content()).isEqualTo(colleague.nickname() + "加入了群聊"));
        assertThatThrownBy(() -> groups.inviteCode(group.id(), member, true)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> management.setGroupOwnerInvitations(leader, true)).isInstanceOf(GroupException.class);
        management.setGroupOwnerInvitations(owner, true);
        assertThatThrownBy(() -> links.createGroupInvitation(member, group.id())).isInstanceOf(AuthException.class);

        var oneUse = links.createGroupInvitation(leader, group.id());
        assertThat(links.preview(token(oneUse)).groupName()).isEqualTo("周末联机");
        assertThatThrownBy(() -> links.readGroupInvitation(owner, otherGroup.id(), oneUse.record().id())).isInstanceOf(AuthException.class);
        assertThat(links.invitation(owner).record().inviteGroupId()).isNull();
        var newcomer = links.redeem(token(oneUse), AuthSecrets.generate(), null);
        assertThat(groups.findGroups(sessions.authenticate(newcomer.sessionToken()))).extracting(view -> view.id()).containsExactly(group.id());
        assertThatThrownBy(() -> links.redeem(token(oneUse), AuthSecrets.generate(), null)).isInstanceOf(AuthException.class);
        assertThat(links.groupInvitations(leader, group.id(), 0).get(0).usedByNickname()).isEqualTo(newcomer.user().nickname());
        assertThat(jdbc.sql("SELECT type FROM chat_message WHERE group_id = :groupId AND sender_user_id = :userId")
                .param("groupId", group.id()).param("userId", newcomer.user().id()).query(String.class).list())
                .containsExactly("MEMBER_JOINED");

        var revoked = links.createGroupInvitation(leader, group.id());
        management.setGroupOwnerInvitations(owner, false);
        management.setGroupOwnerInvitations(owner, true);
        assertThat(links.preview(token(revoked)).status()).isEqualTo("REVOKED");
        groups.setMemberInvitations(group.id(), leader, false);
        assertThat(groups.inviteCode(group.id(), leader, false)).isNotEqualTo(code);
        assertThatThrownBy(() -> groups.inviteCode(group.id(), member, false)).isInstanceOf(GroupException.class);
        assertThat(groups.findGroups(colleague)).hasSize(1);

        var beforeTransfer = links.createGroupInvitation(leader, group.id());
        groups.transferOwner(group.id(), leader, member.id());
        assertThat(links.preview(token(beforeTransfer)).status()).isEqualTo("REVOKED");
        var beforeBan = links.createGroupInvitation(member, group.id());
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
        var code = groups.inviteCode(group.id(), member, false);
        chat.sendMessage(group.id(), member, "旧消息", null, null, null, null);
        assertThatThrownBy(() -> management.suspend(member, group.id(), ServerManagement.SuspensionReason.MODERATION)).isInstanceOf(GroupException.class);
        management.suspend(owner, group.id(), ServerManagement.SuspensionReason.SERVICE_ENDED);
        verify(rtc).closeRoom(room);
        assertThat(groups.findGroup(group.id(), member).suspensionReason()).isEqualTo("SERVICE_ENDED");
        assertThat(chat.findMessages(group.id(), member, null, null).messages()).hasSize(1);
        assertThatThrownBy(() -> chat.sendMessage(group.id(), member, "新消息", null, null, null, null)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> groups.joinByCode(invitee, code)).isInstanceOf(GroupException.class);
        assertThatThrownBy(() -> groups.lockMemberRoomKey(group.id(), member)).isInstanceOf(GroupException.class);
        assertThat(groupMapper.lockRtcGroup(room)).isNull();
        management.resume(owner, group.id());
        assertThat(groups.findGroup(group.id(), member).suspendedAt()).isNull();
        assertThat(groups.lockMemberRoomKey(group.id(), member)).isEqualTo(room);
        assertThatThrownBy(() -> management.dissolve(owner, group.id(), "错的群名")).isInstanceOf(GroupException.class);
        management.dissolve(owner, group.id(), "付费群");
        assertThat(management.groups(owner, "", 0).items()).isEmpty();
        assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE group_id = :id").param("id", group.id()).query(Long.class).single()).isZero();
        assertThat(management.events(owner, group.id())).extracting(ServerManagement.Event::action)
                .containsExactly("DISSOLVE_GROUP", "RESUME_GROUP", "SUSPEND_GROUP");
    }

    @Test
    void banRevokesSessionsAndRecoveryWithoutRemovingMembership() {
        String originalToken = invite();
        var member = sessions.authenticate(originalToken);
        var group = groups.createGroup(owner, new CreateGroupRequest("同一服务器", "", ""));
        groups.addMember(group.id(), owner, member.id());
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

    private String invite() {
        return links.redeem(token(links.create(owner, new AccessLinkRequest("INVITE", null, ""))), AuthSecrets.generate(), null).sessionToken();
    }

    private String token(AccessLinkService.GeneratedLink generated) {
        return generated.url().substring(generated.url().indexOf("#token=") + 7);
    }
}
