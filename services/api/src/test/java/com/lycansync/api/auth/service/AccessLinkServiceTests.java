package com.lycansync.api.auth.service;

import com.lycansync.api.auth.config.AccountAccessProperties;
import com.lycansync.api.auth.dto.AccessLinkRequest;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.mapper.AccessLinkMapper;
import com.lycansync.api.auth.mapper.AuthMapper;
import com.lycansync.api.auth.model.AccessLink;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.service.ChatSystemNoticeService;
import com.lycansync.api.group.mapper.GroupMapper;
import org.springframework.context.ApplicationEventPublisher;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.support.SimpleTransactionStatus;
import org.springframework.transaction.support.TransactionCallback;
import org.springframework.transaction.support.TransactionTemplate;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.UUID;
import java.util.stream.IntStream;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.doCallRealMethod;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * 邀请时效、身份归属与响应丢失重试边界。
 * @author Wreckloud
 * @since 2026-10-10
 */
class AccessLinkServiceTests {
    private static final Instant NOW = Instant.parse("2026-10-10T00:00:00Z");
    private static final String TOKEN = "a".repeat(43);
    private static final String KEY = "b".repeat(43);
    private final AccessLinkMapper links = mock(AccessLinkMapper.class);
    private final AuthMapper users = mock(AuthMapper.class);
    private final AuthService sessions = mock(AuthService.class);
    private final TransactionTemplate transactions = mock(TransactionTemplate.class);
    private final AccountAccessProperties settings = new AccountAccessProperties();
    private final AccountLifecycleService lifecycle = mock(AccountLifecycleService.class);
    private final GroupMapper groups = mock(GroupMapper.class);
    private final AuthUser member = new AuthUser(UUID.randomUUID(), "朋友", "", false, "签名", NOW);
    private final AuthenticatedUser owner = new AuthenticatedUser(UUID.randomUUID(), "服主", true);
    private AccessLinkService service;

    @BeforeEach
    void setup() {
        when(users.findUserProfile(owner.id())).thenReturn(new AuthUser(owner.id(), "服主", "", true, "", NOW));
        settings.setPublicUrl("https://example.com");
        when(transactions.execute(any())).thenAnswer(invocation ->
                ((TransactionCallback<?>) invocation.getArgument(0)).doInTransaction(new SimpleTransactionStatus()));
        doCallRealMethod().when(transactions).executeWithoutResult(any());
        when(links.lockInitialization()).thenReturn(true);
        when(links.consume(any(), any(), anyString(), any())).thenReturn(1);
        when(sessions.recoverSession(any(), anyString())).thenAnswer(invocation -> invocation.getArgument(1));
        when(sessions.issueSession(any(), anyString())).thenAnswer(invocation -> invocation.getArgument(1));
        when(groups.lockAccountState()).thenReturn(1L);
        when(groups.lockOwner(any())).thenReturn(owner.id().toString());
        service = new AccessLinkService(links, users, sessions, settings, transactions, Clock.fixed(NOW, ZoneOffset.UTC),
                lifecycle, groups, mock(ChatSystemNoticeService.class),
                mock(ApplicationEventPublisher.class));
    }

    @Test
    void shouldListGroupInvitationsWithCreatorAndUsedByNicknamesInBatches() {
        UUID groupId = UUID.randomUUID();
        UUID missingCreatorId = UUID.randomUUID();
        when(groups.memberExists(groupId, owner.id())).thenReturn(true);
        when(groups.invitationGroup(groupId)).thenReturn(new GroupMapper.InvitationGroup("联机群", owner.id(), false));
        var page = IntStream.range(0, 20).mapToObj(index ->
                new AccessLink(UUID.randomUUID(), "INVITE", index == 19 ? missingCreatorId : owner.id(), null, "",
                        NOW.minusSeconds(index), NOW.plusSeconds(60), index < 19 ? NOW : null, null,
                        index < 19 ? member.id() : null, null, null, null, null, groupId,
                        10, index < 19 ? 1 : 0, true)).toList();
        when(links.groupInvitations(groupId, null, 20)).thenReturn(page);
        var creatorIds = List.of(owner.id(), missingCreatorId);
        when(users.findUserNicknames(creatorIds))
                .thenReturn(List.of(new AuthMapper.UserNickname(owner.id(), owner.nickname())));
        var linkIds = page.stream().map(AccessLink::id).toList();
        when(links.invitationUses(linkIds)).thenReturn(page.stream().limit(19)
                .map(link -> new AccessLinkMapper.InvitationUse(link.id(), member.nickname())).toList());

        var invitations = service.groupInvitations(owner, groupId, 20);

        assertThat(invitations).extracting(AccessLinkService.GroupInvitation::record).containsExactlyElementsOf(page);
        assertThat(invitations.subList(0, 19)).allMatch(invitation ->
                owner.nickname().equals(invitation.creatorNickname())
                        && List.of(member.nickname()).equals(invitation.usedByNicknames()));
        assertThat(invitations.get(19).creatorNickname()).isNull();
        assertThat(invitations.get(19).usedByNicknames()).isEmpty();
        verify(groups).lockAccountState();
        verify(groups).lockOwner(groupId);
        verify(links).groupInvitations(groupId, null, 20);
        verify(users).findUserNicknames(creatorIds);
        verify(links).invitationUses(linkIds);
        verify(users, never()).findUserProfile(any());
    }

    @Test
    void shouldBatchCreatorAndUseQueriesEvenWhenInvitationsAreUnused() {
        UUID groupId = UUID.randomUUID();
        when(groups.memberExists(groupId, owner.id())).thenReturn(true);
        when(groups.invitationGroup(groupId)).thenReturn(new GroupMapper.InvitationGroup("联机群", owner.id(), false));
        var pending = groupLink(groupId, NOW);
        when(links.groupInvitations(groupId, null, 0)).thenReturn(List.of(pending));
        when(users.findUserNicknames(List.of(owner.id())))
                .thenReturn(List.of(new AuthMapper.UserNickname(owner.id(), owner.nickname())));
        when(links.invitationUses(List.of(pending.id()))).thenReturn(List.of());

        assertThat(service.groupInvitations(owner, groupId, 0))
                .containsExactly(new AccessLinkService.GroupInvitation(pending, owner.nickname(), List.of()));
        verify(users).findUserNicknames(List.of(owner.id()));
        verify(links).invitationUses(List.of(pending.id()));
        verify(users, never()).findUserProfile(any());
    }

    @Test
    void shouldOnlyListOwnGroupInvitationsForOrdinaryMembers() {
        UUID groupId = UUID.randomUUID();
        var ordinary = new AuthenticatedUser(member.id(), "朋友", false);
        when(groups.memberExists(groupId, member.id())).thenReturn(true);
        when(groups.invitationGroup(groupId)).thenReturn(new GroupMapper.InvitationGroup("联机群", owner.id(), false));
        when(groups.membersCanInvite(groupId)).thenReturn(true);
        when(links.groupInvitations(groupId, member.id(), 0)).thenReturn(List.of());

        assertThat(service.groupInvitations(ordinary, groupId, 0)).isEmpty();
        verify(links).groupInvitations(groupId, member.id(), 0);
        assertThatThrownBy(() -> service.groupInvitations(ordinary, groupId, -1)).isInstanceOf(AuthException.class);
    }

    @Test
    void shouldCreateSevenDayTenUseGroupInvitationWithGroupFragment() {
        UUID groupId = UUID.randomUUID();
        when(groups.memberExists(groupId, owner.id())).thenReturn(true);
        when(groups.invitationGroup(groupId)).thenReturn(new GroupMapper.InvitationGroup("联机群", owner.id(), false));
        when(links.groupOwnerInvitationsAllowed()).thenReturn(true);

        var generated = service.createGroupInvitation(owner, groupId, null);

        assertThat(Duration.between(NOW, generated.record().expiresAt())).isEqualTo(Duration.ofDays(7));
        assertThat(generated.record().useLimit()).isEqualTo(10);
        assertThat(generated.record().useCount()).isZero();
        assertThat(generated.record().registrationAllowed()).isTrue();
        assertThat(generated.record().inviteGroupId()).isEqualTo(groupId);
        assertThat(generated.record().note()).isEqualTo("邀请加入「联机群」");
        assertThat(generated.url()).contains("/join#group=").doesNotContain("#token=");
        verify(links).insert(eq(generated.record()), anyString(), anyString());
    }

    @Test
    void shouldReusePendingGroupInvitationAndRejectStaleReplacement() {
        UUID groupId = UUID.randomUUID();
        when(groups.memberExists(groupId, owner.id())).thenReturn(true);
        when(groups.invitationGroup(groupId)).thenReturn(new GroupMapper.InvitationGroup("联机群", owner.id(), false));
        when(links.groupOwnerInvitationsAllowed()).thenReturn(true);
        var pending = groupLink(groupId, NOW.minusSeconds(60));
        when(links.currentGroupInvitation(groupId, owner.id())).thenReturn(pending);
        when(links.pendingToken(pending.id())).thenReturn(TOKEN);

        assertThat(service.createGroupInvitation(owner, groupId, null).url()).contains("/join#group=", TOKEN);
        assertThatThrownBy(() -> service.createGroupInvitation(owner, groupId, UUID.randomUUID()))
                .isInstanceOf(AuthException.class).hasMessageContaining("邀请已变更");
        verify(links, never()).insert(any(), anyString(), any());

        when(links.groupOwnerInvitationsAllowed()).thenReturn(false);
        var replaced = service.createGroupInvitation(owner, groupId, pending.id());
        assertThat(replaced.record().registrationAllowed()).isFalse();
        verify(links).revoke(pending.id(), NOW, null, AccessLink.RevocationReason.REPLACED);
    }

    @Test
    void shouldReadCurrentAccountDetailsOnlyForOwner() {
        UUID id = UUID.randomUUID();
        AccessLink used = new AccessLink(id, "INVITE", owner.id(), null, "手写备注", NOW.minusSeconds(60),
                NOW.plusSeconds(60), NOW, null, member.id(), null, null, null, null, null, 1, 0, true);
        when(links.findById(id)).thenReturn(used);
        when(users.findUserProfile(member.id())).thenReturn(member);
        when(users.findUserProfile(owner.id())).thenReturn(new AuthUser(owner.id(), owner.nickname(), "/avatars/owner", true, "", NOW));

        assertThatThrownBy(() -> service.details(new AuthenticatedUser(member.id(), member.nickname(), false), id))
                .isInstanceOf(AuthException.class);
        verify(links, never()).findById(id);
        var details = service.details(owner, id);
        assertThat(details.creatorNickname()).isEqualTo(owner.nickname());
        assertThat(details.creatorAvatar()).isEqualTo("/avatars/owner");
        assertThat(details.usedBy().nickname()).isEqualTo(member.nickname());
        assertThat(details.usedBy().avatar()).isEqualTo(member.avatar());
        assertThatThrownBy(() -> service.details(owner, UUID.randomUUID())).isInstanceOf(AuthException.class);
    }

    @Test
    void shouldAttributeManualRevocationToActingOwner() {
        var link = link("INVITE", null, NOW.plusSeconds(60));
        when(links.lockById(link.id())).thenReturn(link);
        service.revoke(owner, link.id());
        verify(links).revoke(link.id(), NOW, owner.id(), AccessLink.RevocationReason.MANUAL);
    }

    @Test
    void shouldReusePendingInvitationAndKeepLegacyLinkValid() {
        AccessLink pending = link("INVITE", null, NOW.plusSeconds(60));
        when(links.pendingInvitation(NOW)).thenReturn(pending);
        when(links.pendingToken(pending.id())).thenReturn(TOKEN);
        assertThat(service.invitation(owner).url()).contains(TOKEN);
        assertThat(service.invitation(owner).record().id()).isEqualTo(pending.id());
        when(links.pendingToken(pending.id())).thenReturn(null);
        assertThat(service.invitation(owner).url()).isNull();
        verify(links, never()).insert(any(), anyString(), any());
        verify(links, never()).revoke(any(), any(), any(), any());
    }

    @Test
    void shouldCreateInvitationOnlyWhenNoPendingInvitationExists() {
        var generated = service.invitation(owner);
        assertThat(generated.record().kind()).isEqualTo("INVITE");
        assertThat(generated.record().note()).isEmpty();
        assertThat(generated.record().useLimit()).isOne();
        assertThat(generated.record().useCount()).isZero();
        assertThat(generated.record().registrationAllowed()).isTrue();
        assertThat(generated.url()).contains("/join#token=");
        verify(links).insert(eq(generated.record()), anyString(), anyString());
    }

    @Test
    void shouldReadAndRenameOnlyPendingLinksWithoutReplacingToken() {
        AccessLink pending = link("INVITE", null, NOW.plusSeconds(60));
        when(links.lockById(pending.id())).thenReturn(pending);
        when(links.pendingToken(pending.id())).thenReturn(TOKEN);
        when(links.updateNote(pending.id(), "新备注")).thenReturn(1);
        service.updateNote(owner, pending.id(), "  新备注  ");
        assertThat(service.read(owner, pending.id()).url()).contains(TOKEN);
        verify(links).updateNote(pending.id(), "新备注");
        verify(links, never()).insert(any(), anyString(), any());
        verify(links, never()).revoke(any(), any(), any(), any());
        when(links.lockById(pending.id())).thenReturn(link("INVITE", null, NOW.minusSeconds(1)));
        assertThatThrownBy(() -> service.read(owner, pending.id())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> service.updateNote(owner, pending.id(), "失效备注")).isInstanceOf(AuthException.class);
        verify(links, never()).updateNote(pending.id(), "失效备注");
    }

    @Test
    void shouldRequireCurrentOwnerForReadingAndEditingLinks() {
        var ordinary = new AuthenticatedUser(member.id(), "朋友", false);
        assertThatThrownBy(() -> service.read(ordinary, UUID.randomUUID())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> service.updateNote(ordinary, UUID.randomUUID(), "备注")).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> service.invitation(ordinary)).isInstanceOf(AuthException.class);
        verifyNoInteractions(links);
    }

    @Test
    void shouldValidateFiltersAndApplyThemBeforePagination() {
        service.list(owner, 100, "PENDING", "INVITE");
        verify(links).list(100, "PENDING", "INVITE", NOW);
        assertThatThrownBy(() -> service.list(owner, 0, "OTHER", "")).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> service.list(owner, 0, "ALL", "ACTIVATE")).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> service.updateNote(owner, UUID.randomUUID(), "x".repeat(101))).isInstanceOf(AuthException.class);
    }

    @Test
    void shouldSearchRecoverableMembersWithAdministratorPermission() {
        service.members(owner, "  朋友%  ", 100);
        verify(links).members("朋友%", 100);
        assertThatThrownBy(() -> service.members(owner, "a".repeat(101), 0)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> service.members(owner, "", -1)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> service.members(new AuthenticatedUser(member.id(), "朋友", false), "", 0))
                .isInstanceOf(AuthException.class);
        verify(links, never()).members("", 0);
    }

    @Test
    void shouldRestrictRecoveryStatusToOwnerAndRequestedMembers() {
        assertThatThrownBy(() -> service.recoveryMembers(new AuthenticatedUser(member.id(), "朋友", false), "", 0, 5))
                .isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> service.recoveryMembers(owner, "", 0, 101)).isInstanceOf(AuthException.class);
        service.recoveryMembers(owner, " 朋友 ", 100, 5);
        verify(links).recoveryMembers("朋友", 100, 5, NOW);
    }

    @Test
    void shouldKeepNewRecoveryWhenConfirmationIsStale() {
        when(users.findUserProfile(member.id())).thenReturn(member);
        UUID current = UUID.randomUUID();
        UUID previous = UUID.randomUUID();
        when(links.hasOtherRecovery(member.id(), null, NOW)).thenReturn(true);
        when(links.hasOtherRecovery(member.id(), previous, NOW)).thenReturn(true);
        assertThatThrownBy(() -> service.create(owner, new AccessLinkRequest("RECOVERY", member.id(), "")))
                .isInstanceOf(AuthException.class).hasMessageContaining("该成员已有新的恢复链接");
        assertThatThrownBy(() -> service.create(owner, new AccessLinkRequest("RECOVERY", member.id(), "", previous)))
                .isInstanceOf(AuthException.class);
        verify(links, never()).revokeRecovery(any(), any());
        verify(links, never()).insert(any(), any(), any());
        service.create(owner, new AccessLinkRequest("RECOVERY", member.id(), "", current));
        verify(links).revokeRecovery(member.id(), NOW);
    }

    @Test
    void shouldUseThreeDaysAndSingleUseForOwnerInvitationAndTwelveHoursForRecovery() {
        var invitation = service.create(owner, new AccessLinkRequest("INVITE", null, "朋友一"));
        assertThat(Duration.between(NOW, invitation.record().expiresAt())).isEqualTo(Duration.ofDays(3));
        assertThat(invitation.record().useLimit()).isOne();
        assertThat(invitation.record().useCount()).isZero();
        assertThat(invitation.record().registrationAllowed()).isTrue();
        assertThat(invitation.url()).contains("/join#token=");
        when(users.findUserProfile(member.id())).thenReturn(member);
        var recovery = service.create(owner, new AccessLinkRequest("RECOVERY", member.id(), ""));
        assertThat(Duration.between(NOW, recovery.record().expiresAt())).isEqualTo(Duration.ofHours(12));
        assertThat(recovery.record().useLimit()).isOne();
        verify(links).revokeRecovery(eq(member.id()), eq(NOW));
    }

    @Test
    void shouldRejectMemberManagementAndAdminRecovery() {
        assertThatThrownBy(() -> service.create(new AuthenticatedUser(member.id(), "朋友", false),
                new AccessLinkRequest("INVITE", null, ""))).isInstanceOf(AuthException.class);
        when(users.findUserProfile(owner.id())).thenReturn(new AuthUser(owner.id(), "服主", "", true, "", NOW));
        assertThatThrownBy(() -> service.create(owner, new AccessLinkRequest("RECOVERY", owner.id(), "")))
                .isInstanceOf(AuthException.class);
        verify(links, never()).insert(any(), anyString(), any());
    }

    @Test
    void shouldActivateWithoutPasswordOnlyBeforeInitialization() {
        when(links.lockInitialization()).thenReturn(false, true);
        when(users.markInitialized(NOW)).thenReturn(1);
        when(links.lockByHash(anyString())).thenReturn(link("ACTIVATE", null, NOW.plusSeconds(60)));
        var first = service.redeem(TOKEN, KEY, null);
        assertThat(first.user().administrator()).isTrue();
        verifyNoInteractions(lifecycle);
        verify(links).consume(any(), eq(first.user().id()), eq(AuthSecrets.hash(KEY)), eq(NOW));

        assertThatThrownBy(() -> service.redeem(TOKEN, KEY, null)).isInstanceOf(AuthException.class);
        verify(users).insertUser(any(), eq(NOW));
    }

    @Test
    void shouldNotTreatMemberRecoveryAsOwnerLoginAfterPromotion() {
        when(links.lockByHash(anyString())).thenReturn(link("RECOVERY", null, NOW.plusSeconds(60)));
        when(users.findUserProfile(member.id())).thenReturn(new AuthUser(member.id(), "新服主", "", true, "", NOW));
        assertThatThrownBy(() -> service.redeem(TOKEN, KEY, null)).isInstanceOf(AuthException.class);
        verifyNoInteractions(sessions, lifecycle);
        verify(links, never()).consume(any(), any(), anyString(), any());
    }

    @Test
    void shouldRestoreSameProfileAndReplaceItsSession() {
        AccessLink link = link("RECOVERY", null, NOW.plusSeconds(60));
        when(links.lockByHash(AuthSecrets.hash(TOKEN))).thenReturn(link);
        when(users.findUserProfile(member.id())).thenReturn(member);
        var result = service.redeem(TOKEN, KEY, null);
        assertThat(result.user()).isSameAs(member);
        verify(users, never()).insertUser(any(), any());
        verify(sessions).recoverSession(eq(member), eq(result.sessionToken()));
    }

    @Test
    void shouldNotCreateOrReplaceAccountWhileAlreadyLoggedIn() {
        when(links.lockByHash(anyString())).thenReturn(link("INVITE", null, NOW.plusSeconds(60)));
        assertThatThrownBy(() -> service.redeem(TOKEN, KEY, owner)).isInstanceOf(AuthException.class);
        verifyNoInteractions(sessions);
        verify(links, never()).consume(any(), any(), anyString(), any());
    }

    @Test
    void shouldIssueIdenticalCredentialOnlyForOriginalRetryWithinTwoMinutes() {
        AccessLink pending = link("RECOVERY", null, NOW.plusSeconds(600));
        AccessLink completed = new AccessLink(pending.id(), "RECOVERY", owner.id(), member.id(), "", NOW,
                pending.expiresAt(), NOW.minusSeconds(60), null, member.id(), null, null, null, null, null, 1, 0, true);
        when(links.lockByHash(anyString())).thenReturn(pending, completed);
        when(users.findUserProfile(member.id())).thenReturn(member);
        when(links.redemptionKeyHash(pending.id())).thenReturn(AuthSecrets.hash(KEY));
        when(users.findSessionUser(anyString(), eq(NOW))).thenReturn(new AuthMapper.SessionUser(member.id(), "朋友", false, NOW.plusSeconds(60), null, false));
        var first = service.redeem(TOKEN, KEY, null);
        var retry = service.redeem(TOKEN, KEY, null);
        assertThat(retry.sessionToken()).isEqualTo(first.sessionToken());
        assertThatThrownBy(() -> service.redeem(TOKEN, "c".repeat(43), null)).isInstanceOf(AuthException.class);
        verify(links, times(1)).consume(any(), any(), anyString(), any());
        verify(sessions, times(1)).recoverSession(any(), anyString());
    }

    @Test
    void shouldRejectExpiredLinkWithoutChangingUserOrSession() {
        when(links.lockByHash(anyString())).thenReturn(link("RECOVERY", null, NOW));
        assertThatThrownBy(() -> service.redeem(TOKEN, KEY, null)).isInstanceOf(AuthException.class);
        verifyNoInteractions(sessions);
        verify(users, never()).insertUser(any(), any());
        verify(links).recordFailure(eq(AuthSecrets.hash(TOKEN)), anyString(), eq(NOW));
    }

    @Test
    void shouldNotResurrectLoggedOutSessionUsingRetryCredential() {
        AccessLink completed = new AccessLink(UUID.randomUUID(), "INVITE", owner.id(), null, "", NOW.minusSeconds(100),
                NOW.plusSeconds(600), NOW.minusSeconds(10), null, member.id(), null, null, null, null, null, 1, 0, true);
        when(links.lockByHash(anyString())).thenReturn(completed);
        when(links.redemptionKeyHash(completed.id())).thenReturn(AuthSecrets.hash(KEY));
        when(users.findUserProfile(member.id())).thenReturn(member);
        assertThatThrownBy(() -> service.redeem(TOKEN, KEY, null)).isInstanceOf(AuthException.class);
        verifyNoInteractions(sessions);
    }

    @Test
    void shouldRejectOriginalRetryAfterTwoMinuteWindow() {
        AccessLink completed = new AccessLink(UUID.randomUUID(), "INVITE", owner.id(), null, "", NOW.minusSeconds(200),
                NOW.plusSeconds(600), NOW.minusSeconds(120), null, member.id(), null, null, null, null, null, 1, 0, true);
        when(links.lockByHash(anyString())).thenReturn(completed);
        assertThatThrownBy(() -> service.redeem(TOKEN, KEY, null)).isInstanceOf(AuthException.class);
        verifyNoInteractions(sessions);
    }

    @Test
    void shouldCreateNumberedDefaultProfileAndKeepCredentialsOutOfListRecord() {
        when(links.lockByHash(anyString())).thenReturn(link("INVITE", null, NOW.plusSeconds(60)));
        when(links.nextGuestNumber()).thenReturn(1001L);
        var result = service.redeem(TOKEN, KEY, null);
        assertThat(result.user().nickname()).isEqualTo("行者1001");
        assertThat(result.user().avatar()).isEqualTo(DefaultAvatar.value());
        assertThat(result.user().signature()).isEmpty();
        assertThat(result.user().administrator()).isFalse();
        verify(users).insertUser(eq(result.user()), eq(NOW));
    }

    @Test
    void shouldCheckOnlyTheDisplayedServerInvitationWithoutReadingItsToken() {
        AccessLink used = link("INVITE", NOW, NOW.plusSeconds(60));
        AccessLink expired = link("INVITE", null, NOW);
        AccessLink recovery = link("RECOVERY", null, NOW.plusSeconds(60));
        for (AccessLink record : List.of(used, expired, recovery)) when(links.findById(record.id())).thenReturn(record);
        assertThat(service.invitationStatus(owner, used.id()).status()).isEqualTo("COMPLETED");
        assertThat(service.invitationStatus(owner, expired.id()).status()).isEqualTo("EXPIRED");
        assertThatThrownBy(() -> service.invitationStatus(owner, recovery.id())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> service.invitationStatus(new AuthenticatedUser(member.id(), "朋友", false), used.id()))
                .isInstanceOf(AuthException.class);
        verify(links, never()).pendingToken(any());
        verify(links, never()).lockInitialization();
    }

    @Test
    void shouldInvalidatePreviousUnconsumedLinkWhenRenewed() {
        AccessLink previous = link("INVITE", null, NOW.minusSeconds(1));
        when(links.lockById(previous.id())).thenReturn(previous);
        var renewed = service.renew(owner, previous.id());
        verify(links).revoke(previous.id(), NOW, null, AccessLink.RevocationReason.REPLACED);
        assertThat(renewed.record().id()).isNotEqualTo(previous.id());
    }

    private AccessLink link(String kind, Instant consumed, Instant expires) {
        return new AccessLink(UUID.randomUUID(), kind, owner.id(), "RECOVERY".equals(kind) ? member.id() : null,
                "", NOW.minusSeconds(100), expires, consumed, null, consumed == null ? null : member.id(),
                null, null, null, null, null, 1, 0, true);
    }

    private AccessLink groupLink(UUID groupId, Instant createdAt) {
        return new AccessLink(UUID.randomUUID(), "INVITE", owner.id(), null, "", createdAt,
                createdAt.plus(Duration.ofDays(7)), null, null, null, null, null, null, null, groupId,
                10, 0, true);
    }
}
