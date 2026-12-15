package com.lycansync.api.auth;

import com.lycansync.api.auth.dto.AccessLinkRequest;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.mapper.AccountLifecycleMapper;
import com.lycansync.api.auth.model.AccessLink.RevocationReason;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AccessLinkService;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.auth.service.DeviceService;
import com.lycansync.api.auth.service.AccountLifecycleService;
import com.lycansync.api.auth.service.LocalAuthService;
import com.lycansync.api.auth.dto.LocalLoginRequest;
import com.lycansync.api.auth.dto.LocalRegistrationRequest;
import java.time.Instant;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * 独立 PostgreSQL 验证邀请一次性消费、并发与账号恢复事务。
 * @author Wreckloud
 * @since 2026-10-10
 */
@Testcontainers
@SpringBootTest(properties = {"lycansync.account.public-url=https://example.com", "lycansync.multi-device.enabled=true"})
// 数据库容器按测试类关闭，避免缓存上下文的定时任务继续访问已销毁的数据库。
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class AccessLinkApplicationIT {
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
    @Autowired private DeviceService devices;
    @Autowired private LocalAuthService local;
    @Autowired private AccountLifecycleMapper accounts;
    @Autowired private AccountLifecycleService lifecycle;
    @Autowired private JdbcClient jdbc;
    private AuthenticatedUser owner;

    private void offerTransfer(UUID targetId) {
        jdbc.sql("UPDATE system_state SET transfer_target_user_id = :id, transfer_expires_at = now() + interval '24 hours' WHERE id = 1")
                .param("id", targetId).update();
    }

    @BeforeEach
    void setup() {
        jdbc.sql("TRUNCATE auth_device_pairing, diagnostic_automatic_upload, diagnostic_report, rtc_voice_time, system_state, auth_qq_identity, auth_access_link, user_presence, chat_attachment, chat_file_delivery, chat_file_attachment, chat_file_upload_reservation, chat_message_reedit, chat_message, group_member, chat_group, auth_session, auth_local_credential, app_user").update();
        jdbc.sql("INSERT INTO system_state(id) VALUES (1)").update();
        var activation = links.activation();
        var result = links.redeem(token(activation), AuthSecrets.generate(), null);
        owner = sessions.authenticate(result.sessionToken());
        assertThat(owner.administrator()).isTrue();
    }

    @Test
    void shouldRecoverOnlyCurrentOwnerAndCancelTransferOnSuccessfulRedemption() {
        var member = links.redeem(token(links.invitation(owner)), AuthSecrets.generate(), null).user();
        offerTransfer(member.id());
        var before = accounts.state();
        String login = AuthSecrets.generate();
        UUID id = insertOwnerLogin(login);
        assertThat(links.preview(login).kind()).isEqualTo("OWNER_LOGIN");
        assertThat(links.list(owner, 0, "PENDING", "")).isEmpty();
        assertThatThrownBy(() -> links.read(owner, id)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> links.renew(owner, id)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> links.revoke(owner, id)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> links.details(owner, id)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> links.redeem(login, AuthSecrets.generate(), owner)).isInstanceOf(AuthException.class);
        assertThat(accounts.state()).isEqualTo(before);
        assertThat(jdbc.sql("SELECT token_hash FROM auth_session WHERE user_id = :id")
                .param("id", owner.id()).query(String.class).single()).isEqualTo(owner.sessionHash());

        String key = AuthSecrets.generate();
        var restored = links.redeem(login, key, null);
        assertThat(restored.user().id()).isEqualTo(owner.id());
        assertThat(sessions.authenticate(restored.sessionToken()).administrator()).isTrue();
        assertThat(accounts.state().transferTargetId()).isNull();
        assertThat(links.redeem(login, key, null).sessionToken()).isEqualTo(restored.sessionToken());
        assertThatThrownBy(() -> links.redeem(login, AuthSecrets.generate(), null)).isInstanceOf(AuthException.class);
        assertThat(jdbc.sql("SELECT count(*) FROM auth_session WHERE token_hash = :hash")
                .param("hash", owner.sessionHash()).query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT count(*) FROM app_user").query(Long.class).single()).isEqualTo(2);
    }

    @Test
    void shouldKeepTransferSessionAndLinkWhenOwnerSessionReplacementFails() {
        var member = links.redeem(token(links.invitation(owner)), AuthSecrets.generate(), null).user();
        offerTransfer(member.id());
        String login = AuthSecrets.generate();
        insertOwnerLogin(login);
        jdbc.sql("ALTER TABLE auth_session ADD CONSTRAINT reject_owner_login CHECK (user_id != '"
                + owner.id() + "') NOT VALID").update();
        try {
            assertThatThrownBy(() -> links.redeem(login, AuthSecrets.generate(), null))
                    .isInstanceOf(org.springframework.dao.DataAccessException.class);
            assertThat(links.preview(login).status()).isEqualTo("PENDING");
            assertThat(accounts.state().transferTargetId()).isEqualTo(member.id());
            assertThat(jdbc.sql("SELECT token_hash FROM auth_session WHERE user_id = :id")
                    .param("id", owner.id()).query(String.class).single()).isEqualTo(owner.sessionHash());
        } finally {
            jdbc.sql("ALTER TABLE auth_session DROP CONSTRAINT reject_owner_login").update();
        }
    }

    @Test
    void shouldInvalidateTerminalLinkOnOwnerTransfer() {
        var joined = links.redeem(token(links.invitation(owner)), AuthSecrets.generate(), null);
        var member = sessions.authenticate(joined.sessionToken());
        String login = AuthSecrets.generate();
        insertOwnerLogin(login);
        offerTransfer(member.id());
        lifecycle.acceptTransfer(member);
        assertThat(links.preview(login).status()).isEqualTo("REVOKED");
        assertThatThrownBy(() -> links.redeem(login, AuthSecrets.generate(), null)).isInstanceOf(AuthException.class);
        assertThat(sessions.authenticate(joined.sessionToken()).administrator()).isTrue();
    }

    private UUID insertOwnerLogin(String login) {
        UUID id = UUID.randomUUID();
        jdbc.sql("""
                INSERT INTO auth_access_link(id, token_hash, kind, target_id, created_at, expires_at)
                VALUES (:id, :hash, 'RECOVERY', :owner, now(), now() + interval '10 minutes')
                """).param("id", id).param("hash", AuthSecrets.hash(login)).param("owner", owner.id()).update();
        return id;
    }

    @Test
    void pairingRequiresOriginalProofAndLiveApprovalAndNeverDisclosesOtherAccounts() {
        var reader = local.register(new LocalRegistrationRequest("Reader", "reader-password"));
        var a = sessions.authenticate(reader.sessionToken());
        var request = devices.start("我的电脑");
        var preview = devices.preview(a, request.code());
        assertThat(preview.pairing().checkCode()).isEqualTo(request.checkCode());
        assertThatThrownBy(() -> devices.exchange(request.proof())).isInstanceOf(AuthException.class);
        devices.approve(a, preview.pairing().id());
        assertThatThrownBy(() -> devices.approve(a, preview.pairing().id())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> devices.exchange(AuthSecrets.generate())).isInstanceOf(AuthException.class);
        var b = devices.exchange(request.proof());
        assertThat(b.user().id()).isEqualTo(a.id());
        assertThat(devices.exchange(request.proof()).sessionToken()).isEqualTo(b.sessionToken());
        var list = devices.list(a);
        assertThat(list).hasSize(2);
        assertThat(list.get(0).current()).isTrue();
        assertThat(list.get(1).deviceName()).isEqualTo("我的电脑");
        assertThat(devices.list(owner)).hasSize(1);
        assertThatThrownBy(() -> devices.revoke(owner, list.get(1).id())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> devices.revoke(a, list.get(0).id())).isInstanceOf(AuthException.class);
        devices.revoke(a, list.get(1).id());
        assertThatThrownBy(() -> sessions.authenticate(b.sessionToken())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> devices.exchange(request.proof())).isInstanceOf(AuthException.class);
        assertThat(devices.list(a)).hasSize(1);
    }

    private void confirmInTerminal(AuthenticatedUser current, UUID pairing) {
        assertThat(jdbc.sql("UPDATE auth_device_pairing SET approved_session_id = ? "
                + "WHERE id = ? AND approved_session_id IS NULL")
                .param(devices.list(current).get(0).id()).param(pairing).update()).isOne();
    }

    @Test
    void terminalConfirmationRequiresTheSameApplicationAndOwnerSessionAndCannotBeReplayed() {
        var request = devices.start("新设备");
        var id = devices.preview(owner, request.code()).pairing().id();
        assertThatThrownBy(() -> devices.approve(owner, id)).isInstanceOf(AuthException.class);
        confirmInTerminal(owner, id);
        assertThatThrownBy(() -> devices.exchange(request.proof())).isInstanceOf(AuthException.class);
        assertThat(devices.preview(owner, request.code()).pairing().id()).isEqualTo(id);
        var another = devices.start("另一台电脑");
        var otherId = devices.preview(owner, another.code()).pairing().id();
        assertThatThrownBy(() -> devices.approve(owner, otherId)).isInstanceOf(AuthException.class);
        devices.approve(owner, id);
        assertThatThrownBy(() -> devices.approve(owner, id)).isInstanceOf(AuthException.class);
        var b = sessions.authenticate(devices.exchange(request.proof()).sessionToken());
        assertThat(b.administrator()).isTrue();

        var reader = local.register(new LocalRegistrationRequest("Reader", "reader-password"));
        var member = sessions.authenticate(reader.sessionToken());
        confirmInTerminal(b, otherId);
        assertThatThrownBy(() -> devices.preview(owner, another.code())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> devices.approve(owner, otherId)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> devices.approve(member, otherId)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> devices.exchange(another.proof())).isInstanceOf(AuthException.class);
        devices.approve(b, otherId);

        var pending = devices.start("尚未确认");
        var pendingId = devices.preview(owner, pending.code()).pairing().id();
        confirmInTerminal(owner, pendingId);
        devices.revoke(owner, null);
        assertThatThrownBy(() -> devices.approve(owner, pendingId)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> devices.exchange(another.proof())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> devices.revoke(b, null)).isInstanceOf(AuthException.class);
        assertThat(devices.list(owner)).hasSize(1);
    }

    @Test
    void ownerPairingRejectsCancelledExpiredAndRevokedApprovals() {
        var cancelled = devices.start("新设备");
        var id = devices.preview(owner, cancelled.code()).pairing().id();
        confirmInTerminal(owner, id);
        devices.cancel(cancelled.proof());
        assertThatThrownBy(() -> devices.approve(owner, id)).isInstanceOf(AuthException.class);

        var pending = devices.start("尚未领取");
        var pendingId = devices.preview(owner, pending.code()).pairing().id();
        confirmInTerminal(owner, pendingId);
        devices.approve(owner, pendingId);
        devices.revoke(owner, null);
        assertThatThrownBy(() -> devices.exchange(pending.proof())).isInstanceOf(AuthException.class);

        var expired = devices.start("新设备");
        var expiredId = devices.preview(owner, expired.code()).pairing().id();
        confirmInTerminal(owner, expiredId);
        jdbc.sql("UPDATE auth_device_pairing SET expires_at = now() WHERE code = ?").param(expired.code()).update();
        assertThatThrownBy(() -> devices.preview(owner, expired.code())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> devices.approve(owner, expiredId)).isInstanceOf(AuthException.class);
        assertThat(devices.list(owner)).hasSize(1);
    }

    @Test
    void independentLoginsSurviveRenewalAndOnlyRecoveryRevokesEveryDevice() {
        String password = "reader-password";
        var a = local.register(new LocalRegistrationRequest("Reader", password));
        var b = local.login(new LocalLoginRequest("Reader", password));
        jdbc.sql("UPDATE auth_session SET expires_at = now() + interval '1 hour' WHERE token_hash = ?")
                .param(AuthSecrets.hash(a.sessionToken())).update();
        assertThat(sessions.authenticate(a.sessionToken()).id()).isEqualTo(sessions.authenticate(b.sessionToken()).id());
        assertThat(jdbc.sql("SELECT count(DISTINCT id) FROM auth_session WHERE user_id = ? AND expires_at > now() + interval '29 days'")
                .param(a.user().id()).query(Long.class).single()).isEqualTo(2);
        sessions.logout(b.sessionToken());
        assertThatThrownBy(() -> sessions.authenticate(b.sessionToken())).isInstanceOf(AuthException.class);
        assertThat(sessions.authenticate(a.sessionToken()).id()).isEqualTo(a.user().id());
        var c = local.login(new LocalLoginRequest("Reader", password));
        var recovery = links.create(owner, new AccessLinkRequest("RECOVERY", a.user().id(), "找回"));
        String key = AuthSecrets.generate();
        var restored = links.redeem(token(recovery), key, null);
        assertThatThrownBy(() -> sessions.authenticate(a.sessionToken())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> sessions.authenticate(c.sessionToken())).isInstanceOf(AuthException.class);
        var later = local.login(new LocalLoginRequest("Reader", password));
        assertThat(links.redeem(token(recovery), key, null).sessionToken()).isEqualTo(restored.sessionToken());
        assertThat(sessions.authenticate(later.sessionToken()).id()).isEqualTo(a.user().id());
    }

    @Test
    void retryingOwnerRecoveryCannotResurrectLoggedOutDeviceOrRevokeLaterLogin() {
        String login = AuthSecrets.generate();
        insertOwnerLogin(login);
        String key = AuthSecrets.generate();
        var request = devices.start("原来的第二台设备");
        UUID id = devices.preview(owner, request.code()).pairing().id();
        confirmInTerminal(owner, id);
        devices.approve(owner, id);
        var old = devices.exchange(request.proof());
        assertThat(devices.list(owner)).hasSize(2);
        var first = links.redeem(login, key, null);
        assertThatThrownBy(() -> sessions.authenticate(old.sessionToken())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> devices.list(owner)).isInstanceOf(AuthException.class);
        var recovered = sessions.authenticate(first.sessionToken());
        assertThat(devices.list(recovered)).hasSize(1);
        var next = devices.start("找回后添加的设备");
        UUID nextId = devices.preview(recovered, next.code()).pairing().id();
        confirmInTerminal(recovered, nextId);
        devices.approve(recovered, nextId);
        var added = devices.exchange(next.proof());
        assertThat(links.redeem(login, key, null).sessionToken()).isEqualTo(first.sessionToken());
        assertThat(sessions.authenticate(added.sessionToken()).id()).isEqualTo(owner.id());
        String secondLogin = AuthSecrets.generate();
        insertOwnerLogin(secondLogin);
        var later = links.redeem(secondLogin, AuthSecrets.generate(), null);
        assertThatThrownBy(() -> links.redeem(login, key, null)).isInstanceOf(AuthException.class);
        assertThat(sessions.authenticate(later.sessionToken()).id()).isEqualTo(owner.id());
        sessions.logout(later.sessionToken());
        assertThatThrownBy(() -> sessions.authenticate(first.sessionToken())).isInstanceOf(AuthException.class);
    }

    @Test
    void shouldConsumeInvitationAndRestoreOriginalAccountWithoutResurrectingOldRetry() {
        var invitation = links.create(owner, new AccessLinkRequest("INVITE", null, "朋友"));
        String key = AuthSecrets.generate();
        var original = links.redeem(token(invitation), key, null);
        assertThat(links.redeem(token(invitation), key, null).sessionToken()).isEqualTo(original.sessionToken());
        assertThatThrownBy(() -> links.redeem(token(invitation), AuthSecrets.generate(), null)).isInstanceOf(AuthException.class);
        var recovery = links.create(owner, new AccessLinkRequest("RECOVERY", original.user().id(), "换电脑"));
        assertThat(links.recoveryMembers(owner, original.user().id().toString(), 0, 5))
                .singleElement().satisfies(member -> assertThat(member.pendingRecoveryId()).isEqualTo(recovery.record().id()));
        var restored = links.redeem(token(recovery), AuthSecrets.generate(), null);
        assertThat(links.recoveryMembers(owner, "", 0, 5)).singleElement()
                .satisfies(member -> assertThat(member.pendingRecoveryId()).isNull());
        assertThat(restored.user()).usingRecursiveComparison().ignoringFields("createdAt").isEqualTo(original.user());
        // PostgreSQL 保存到微秒，恢复账号读取的是落库后的时间精度。
        assertThat(restored.user().createdAt()).isCloseTo(original.user().createdAt(),
                org.assertj.core.api.Assertions.within(1, java.time.temporal.ChronoUnit.MICROS));
        assertThatThrownBy(() -> sessions.authenticate(original.sessionToken())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> links.redeem(token(invitation), key, null)).isInstanceOf(AuthException.class);
        assertThat(sessions.authenticate(restored.sessionToken()).id()).isEqualTo(original.user().id());
        assertThat(jdbc.sql("SELECT count(*) FROM app_user").query(Long.class).single()).isEqualTo(2);
    }

    @Test
    void shouldAllowOnlyOneRecipientUnderConcurrentRedemption() throws Exception {
        var invitation = links.create(owner, new AccessLinkRequest("INVITE", null, ""));
        var executor = Executors.newFixedThreadPool(2);
        try {
            Future<Boolean> first = executor.submit(() -> redeemOnce(token(invitation)));
            Future<Boolean> second = executor.submit(() -> redeemOnce(token(invitation)));
            assertThat(first.get(10, TimeUnit.SECONDS) != second.get(10, TimeUnit.SECONDS)).isTrue();
            assertThat(jdbc.sql("SELECT count(*) FROM app_user").query(Long.class).single()).isEqualTo(2);
            assertThat(links.list(owner, 0, "ALL", "").get(0).consumedAt()).isNotNull();
        } finally { executor.shutdownNow(); }
    }

    @Test
    void shouldRollbackUserLinkAndSessionWhenSessionInsertionFails() {
        var invitation = links.create(owner, new AccessLinkRequest("INVITE", null, ""));
        jdbc.sql("ALTER TABLE auth_session ADD CONSTRAINT reject_member_session CHECK (user_id = '" + owner.id() + "')").update();
        try {
            assertThatThrownBy(() -> links.redeem(token(invitation), AuthSecrets.generate(), null))
                    .isInstanceOf(org.springframework.dao.DataAccessException.class);
            assertThat(jdbc.sql("SELECT count(*) FROM app_user").query(Long.class).single()).isEqualTo(1);
            assertThat(links.list(owner, 0, "ALL", "").get(0).consumedAt()).isNull();
        } finally { jdbc.sql("ALTER TABLE auth_session DROP CONSTRAINT reject_member_session").update(); }
    }

    @Test
    void shouldInvalidateOldRecoveryAndInvitationAfterRegeneration() {
        var invitation = links.create(owner, new AccessLinkRequest("INVITE", null, ""));
        var renewed = links.renew(owner, invitation.record().id());
        assertThat(links.preview(token(invitation)).status()).isEqualTo("REVOKED");
        assertThat(links.details(owner, invitation.record().id()).revocationReason()).isEqualTo(RevocationReason.REPLACED);
        var member = links.redeem(token(renewed), AuthSecrets.generate(), null).user();
        var first = links.create(owner, new AccessLinkRequest("RECOVERY", member.id(), ""));
        assertThatThrownBy(() -> links.create(owner, new AccessLinkRequest("RECOVERY", member.id(), "")))
                .isInstanceOf(AuthException.class);
        var second = links.create(owner, new AccessLinkRequest("RECOVERY", member.id(), "", first.record().id()));
        assertThatThrownBy(() -> links.renew(owner, first.record().id())).isInstanceOf(AuthException.class);
        assertThat(links.preview(token(first)).status()).isEqualTo("REVOKED");
        assertThat(links.details(owner, first.record().id()).revocationReason()).isEqualTo(RevocationReason.REPLACED);
        assertThat(links.preview(token(second)).status()).isEqualTo("PENDING");
    }

    @Test
    void shouldKeepPendingInvitationCopyableAcrossReadsAndNoteEdits() {
        var invitation = links.invitation(owner);
        assertThat(links.invitation(owner).url()).isEqualTo(invitation.url());
        links.updateNote(owner, invitation.record().id(), "一起开黑");
        var renamed = links.read(owner, invitation.record().id());
        assertThat(renamed.url()).isEqualTo(invitation.url());
        assertThat(renamed.record().note()).isEqualTo("一起开黑");
        assertThat(links.list(owner, 0, "PENDING", "INVITE")).hasSize(1);
        links.redeem(token(invitation), AuthSecrets.generate(), null);
        assertThat(links.list(owner, 0, "PENDING", "")).isEmpty();
        assertThat(links.list(owner, 0, "USED", "")).hasSize(1);
        assertThat(jdbc.sql("SELECT count(*) FROM auth_access_link WHERE pending_token IS NOT NULL").query(Long.class).single()).isZero();
        assertThatThrownBy(() -> links.read(owner, invitation.record().id())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> links.updateNote(owner, invitation.record().id(), "已使用")).isInstanceOf(AuthException.class);
    }

    @Test
    void shouldKeepLegacyInvitationWithoutSecretUntilExplicitRenewal() {
        var invitation = links.invitation(owner);
        jdbc.sql("UPDATE auth_access_link SET pending_token = NULL WHERE id = :id").param("id", invitation.record().id()).update();
        assertThat(links.invitation(owner).record().id()).isEqualTo(invitation.record().id());
        assertThat(links.invitation(owner).url()).isNull();
        assertThat(links.preview(token(invitation)).status()).isEqualTo("PENDING");
        var renewed = links.renew(owner, invitation.record().id());
        assertThat(links.read(owner, renewed.record().id()).url()).isEqualTo(renewed.url());
        assertThat(links.list(owner, 0, "REVOKED", "")).hasSize(1);
        links.revoke(owner, renewed.record().id());
        links.revoke(owner, invitation.record().id());
        var details = links.details(owner, renewed.record().id());
        assertThat(details.revocationReason()).isEqualTo(RevocationReason.MANUAL);
        assertThat(details.revokedBy().nickname()).isEqualTo(owner.nickname());
        assertThat(links.details(owner, invitation.record().id()).revocationReason()).isEqualTo(RevocationReason.REPLACED);
        assertThat(links.list(owner, 0, "PENDING", "")).isEmpty();
        assertThat(jdbc.sql("SELECT count(*) FROM auth_access_link WHERE pending_token IS NOT NULL").query(Long.class).single()).isZero();
    }

    @Test
    void shouldKeepLegacyRevocationAndDistinguishAccountLifecycleInvalidation() {
        var legacy = links.create(owner, new AccessLinkRequest("INVITE", null, "旧链接"));
        var invitation = links.create(owner, new AccessLinkRequest("INVITE", null, ""));
        var member = links.redeem(token(invitation), AuthSecrets.generate(), null).user();
        var recovery = links.create(owner, new AccessLinkRequest("RECOVERY", member.id(), ""));
        var pending = links.create(owner, new AccessLinkRequest("INVITE", null, ""));
        jdbc.sql("UPDATE auth_access_link SET revoked_at = now() WHERE id = :id").param("id", legacy.record().id()).update();
        accounts.revokeLinks(member.id(), Instant.now());
        accounts.revokePendingLinks(Instant.now());

        var legacyDetails = links.details(owner, legacy.record().id());
        assertThat(legacyDetails.revocationReason()).isNull();
        assertThat(legacyDetails.revokedBy()).isNull();
        assertThat(links.details(owner, recovery.record().id()).revocationReason()).isEqualTo(RevocationReason.ACCOUNT_CLOSED);
        assertThat(links.details(owner, pending.record().id()).revocationReason()).isEqualTo(RevocationReason.OWNER_TRANSFERRED);
        assertThat(links.details(owner, pending.record().id()).revokedBy()).isNull();
        assertThat(links.preview(token(invitation)).status()).isEqualTo("COMPLETED");
    }

    private boolean redeemOnce(String token) {
        try { links.redeem(token, AuthSecrets.generate(), null); return true; }
        catch (AuthException exception) { return false; }
    }
    private String token(AccessLinkService.GeneratedLink generated) {
        return generated.url().substring(generated.url().indexOf("#token=") + 7);
    }
}
