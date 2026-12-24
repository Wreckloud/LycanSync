package com.lycansync.api.auth;

import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.dto.QqConfigurationRequest;
import com.lycansync.api.auth.dto.AccessLinkRequest;
import com.lycansync.api.auth.config.QqLoginProperties;
import com.lycansync.api.auth.mapper.QqConfigurationMapper;
import com.lycansync.api.auth.service.OwnerSettingsService;
import com.lycansync.api.auth.service.QqConfigurationService;
import com.lycansync.api.auth.mapper.QqIdentityMapper;
import com.lycansync.api.auth.service.AccessLinkService;
import com.lycansync.api.auth.service.AccountLifecycleService;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.auth.service.DefaultAvatar;
import com.lycansync.api.auth.service.QqIdentityClient;
import com.lycansync.api.auth.service.QqLoginService;
import com.lycansync.api.group.dto.CreateGroupRequest;
import com.lycansync.api.group.service.GroupService;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.when;

/**
 * 独立 PostgreSQL 验证 QQ 账号创建、身份查询和原服主权限保留。
 *
 * @author Wreckloud
 * @since 2026-11-03
 */
@Testcontainers
@ActiveProfiles("test-fixtures")
@SpringBootTest(properties = {"lycansync.qq.enabled=true", "lycansync.qq.app-id=1234567",
        "lycansync.qq.android-app-id=7654321",
        "lycansync.qq.app-key=test-only-key", "lycansync.qq.callback-url=https://example.com/api/auth/qq/callback",
        "lycansync.account.public-url=https://example.com"})
@Transactional
// 数据库容器按测试类关闭，避免缓存上下文的定时任务继续访问已销毁的数据库。
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class QqLoginApplicationIT {
    @Container
    static final PostgreSQLContainer<?> POSTGRES = new PostgreSQLContainer<>("postgres:18.6-bookworm")
            .withDatabaseName("lycansync_qq_test");
    @DynamicPropertySource
    static void database(DynamicPropertyRegistry properties) {
        properties.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        properties.add("spring.datasource.username", POSTGRES::getUsername);
        properties.add("spring.datasource.password", POSTGRES::getPassword);
        properties.add("spring.flyway.url", POSTGRES::getJdbcUrl);
        properties.add("spring.flyway.user", POSTGRES::getUsername);
        properties.add("spring.flyway.password", POSTGRES::getPassword);
    }

    @Autowired private JdbcClient jdbc;
    @Autowired private AccessLinkService links;
    @Autowired private AccountLifecycleService accounts;
    @Autowired private AuthService sessions;
    @Autowired private QqLoginService login;
    @Autowired private GroupService groups;
    @Autowired private QqIdentityMapper identities;
    @Autowired private OwnerSettingsService settings;
    @Autowired private QqConfigurationMapper configurations;
    @Autowired private PlatformTransactionManager transactionManager;
    @MockitoBean private QqIdentityClient client;
    private String ownerToken;
    private static final String VERIFIER = "v".repeat(43);
    private static final String OPEN_ID = "A".repeat(32);
    private static final String UNION_ID = "Ab9_".repeat(9);

    @BeforeEach
    void setup() {
        jdbc.sql("TRUNCATE TABLE group_invitation_use").update();
        assertThat(jdbc.sql("SELECT current_database()").query(String.class).single()).isEqualTo("lycansync_qq_test");
        var activation = links.activation();
        ownerToken = links.redeem(activation.url().substring(activation.url().indexOf("#token=") + 7), AuthSecrets.generate(), null).sessionToken();
        authorizeAs(OPEN_ID, UNION_ID);
    }

    private void authorizeAs(String openId, String unionId) {
        when(client.exchange(org.mockito.ArgumentMatchers.eq("test-code"), org.mockito.ArgumentMatchers.any()))
                .thenReturn(new QqIdentityClient.Identity(openId, unionId, "QQ 昵称", DefaultAvatar.value()));
    }

    private QqLoginService.Start ready(boolean binding) {
        return ready(binding, null);
    }

    private QqLoginService.Start ready(boolean binding, String inviteToken) {
        var flow = login.start(AuthSecrets.hash(VERIFIER), false, binding, binding ? sessions.authenticate(ownerToken) : null, inviteToken);
        var browser = login.authorize(flow.request(), null);
        login.callback(flow.request(), browser.browserProof(), "test-code", null);
        return flow;
    }

    private String token(AccessLinkService.GeneratedLink invite) {
        String url = invite.url();
        return url.contains("#group=") ? url.split("#group=", 2)[1] : url.split("#token=", 2)[1];
    }

    private QqLoginService.Start readyWithInvitation() {
        var invite = links.create(sessions.authenticate(ownerToken), new AccessLinkRequest("INVITE", null, ""));
        assertThat(invite.url()).contains("/join#token=");
        assertThat(invite.record().useLimit()).isOne();
        return ready(false, token(invite));
    }

    @Test
    void newQqUserJoinsInvitedGroupAndCanLoginAgainWithoutAnInvite() {
        var owner = sessions.authenticate(ownerToken);
        var group = groups.createGroup(owner, new CreateGroupRequest("邀请指定群", "", ""));
        var invite = links.createGroupInvitation(owner, group.id(), null);
        assertThat(invite.url()).contains("/join#group=");
        assertThat(invite.record().useLimit()).isEqualTo(10);
        var first = login.exchange(ready(false, token(invite)).request(), VERIFIER);
        assertThat(first.user().administrator()).isFalse();
        assertThat(first.newAccount()).isTrue();
        assertThat(groups.findGroups(sessions.authenticate(first.sessionToken()))).extracting(view -> view.id()).containsExactly(group.id());
        assertThat(links.preview(token(invite)).status()).isEqualTo("PENDING");
        assertThat(links.createGroupInvitation(owner, group.id(), null).record().useCount()).isOne();
        assertThat(identities.findWebsiteIdentity("1234567", OPEN_ID).userId()).isEqualTo(first.user().id());
        assertThat(identities.findUserIdByUnionId(UNION_ID)).isEqualTo(first.user().id().toString());
        var second = login.exchange(ready(false).request(), VERIFIER);
        assertThat(second.user().id()).isEqualTo(first.user().id());
        assertThat(second.newAccount()).isFalse();
        assertThat(jdbc.sql("SELECT type FROM chat_message WHERE group_id = :groupId AND sender_user_id = :userId")
                .param("groupId", group.id()).param("userId", first.user().id()).query(String.class).list())
                .containsExactly("MEMBER_JOINED");
    }

    @Test
    void firstQqLoginWithoutAnInviteCannotCreateAnAccount() {
        var flow = ready(false);
        assertThatThrownBy(() -> login.exchange(flow.request(), VERIFIER)).isInstanceOf(AuthException.class).hasMessageContaining("需要邀请");
        assertThat(identities.findWebsiteIdentity("1234567", OPEN_ID)).isNull();
        assertThat(jdbc.sql("SELECT count(*) FROM app_user").query(Long.class).single()).isEqualTo(1);
    }

    @Test
    void removedInvitationIsCheckedAgainAfterQqAuthorization() {
        var owner = sessions.authenticate(ownerToken);
        var group = groups.createGroup(owner, new CreateGroupRequest("邀请指定群", "", ""));
        var invite = links.createGroupInvitation(owner, group.id(), null);
        var flow = ready(false, token(invite));
        links.revokeGroupInvitation(owner, group.id(), invite.record().id());
        assertThatThrownBy(() -> login.exchange(flow.request(), VERIFIER)).isInstanceOf(AuthException.class).hasMessageContaining("撤销");
        assertThat(identities.findWebsiteIdentity("1234567", OPEN_ID)).isNull();
    }

    @Test
    void closingAccountReleasesQqOnlyOnCommitAndAllowsRegistrationAgain() {
        var flow = readyWithInvitation();
        var first = login.exchange(flow.request(), VERIFIER);
        var member = sessions.authenticate(first.sessionToken());

        var rollback = new TransactionTemplate(transactionManager);
        rollback.setPropagationBehavior(TransactionDefinition.PROPAGATION_NESTED);
        rollback.executeWithoutResult(status -> {
            accounts.closeAccount(member, member.nickname());
            assertThat(jdbc.sql("SELECT count(*) FROM auth_qq_identity WHERE user_id = :id")
                    .param("id", member.id()).query(Long.class).single()).isZero();
            status.setRollbackOnly();
        });
        assertThat(identities.findWebsiteIdentity("1234567", OPEN_ID).userId()).isEqualTo(member.id());
        assertThat(identities.findUserIdByUnionId(UNION_ID)).isEqualTo(member.id().toString());
        assertThat(sessions.authenticate(first.sessionToken()).id()).isEqualTo(member.id());

        accounts.closeAccount(member, member.nickname());
        assertThat(identities.findWebsiteIdentity("1234567", OPEN_ID)).isNull();
        assertThat(identities.findUserIdByUnionId(UNION_ID)).isNull();
        assertThatThrownBy(() -> sessions.authenticate(first.sessionToken())).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> login.exchange(flow.request(), VERIFIER)).isInstanceOf(AuthException.class);

        var replacement = login.exchange(readyWithInvitation().request(), VERIFIER);
        assertThat(replacement.newAccount()).isTrue();
        assertThat(replacement.user().id()).isNotEqualTo(member.id());
        assertThat(replacement.user().administrator()).isFalse();
        assertThat(identities.findWebsiteIdentity("1234567", OPEN_ID).userId()).isEqualTo(replacement.user().id());
        assertThat(identities.findUserIdByUnionId(UNION_ID)).isEqualTo(replacement.user().id().toString());
        assertThat(jdbc.sql("SELECT nickname FROM app_user WHERE id = :id AND deleted_at IS NOT NULL")
                .param("id", member.id()).query(String.class).single()).isEqualTo("账号已注销");
    }

    @Test
    void migrationsReleaseClosedAccountsAndKeepOwnerSessionAndQqBinding() {
        String schema = "qq_migration_" + UUID.randomUUID().toString().replace("-", "");
        String jdbcUrl = POSTGRES.getJdbcUrl();
        var configuration = Flyway.configure().dataSource(jdbcUrl, POSTGRES.getUsername(), POSTGRES.getPassword())
                .schemas(schema).defaultSchema(schema);
        configuration.target("24").load().migrate();
        String schemaUrl = jdbcUrl + (jdbcUrl.contains("?") ? "&" : "?") + "currentSchema=" + schema;
        JdbcClient migrationJdbc = JdbcClient.create(new DriverManagerDataSource(schemaUrl, POSTGRES.getUsername(), POSTGRES.getPassword()));
        try {
            UUID closed = UUID.randomUUID();
            UUID active = UUID.randomUUID();
            migrationJdbc.sql("INSERT INTO app_user (id, nickname, avatar, created_at, deleted_at) "
                            + "VALUES (:closed, '账号已注销', '', NOW(), NOW()), (:active, '正常账号', '', NOW(), NULL)")
                    .param("closed", closed).param("active", active).update();
            migrationJdbc.sql("INSERT INTO auth_qq_identity (app_id, open_id, user_id, nickname, created_at) "
                            + "VALUES ('1234567', :closedOpenId, :closed, '旧 QQ', NOW()), ('1234567', :activeOpenId, :active, '正常 QQ', NOW())")
                    .param("closedOpenId", OPEN_ID).param("closed", closed)
                    .param("activeOpenId", "B".repeat(32)).param("active", active).update();

            assertThat(configuration.target("25").load().migrate().migrationsExecuted).isEqualTo(1);
            assertThat(migrationJdbc.sql("SELECT user_id FROM auth_qq_identity").query(UUID.class).list()).containsExactly(active);
            assertThat(migrationJdbc.sql("SELECT id FROM app_user").query(UUID.class).list()).containsExactlyInAnyOrder(closed, active);
            configuration.target("28").load().migrate();
            assertThat(configuration.target("29").load().migrate().migrationsExecuted).isEqualTo(1);
            assertThat(migrationJdbc.sql("SELECT user_id FROM auth_qq_identity WHERE binding_id IS NOT NULL")
                    .query(UUID.class).list()).containsExactly(active);
            assertThat(migrationJdbc.sql("SELECT nickname FROM auth_qq_identity").query(String.class).single()).isEqualTo("正常 QQ");

            configuration.target("35").load().migrate();
            migrationJdbc.sql("UPDATE app_user SET administrator = true WHERE id = :id").param("id", active).update();
            migrationJdbc.sql("UPDATE system_state SET initialized_at = now(), owner_recovery_user_id = :id, owner_recovery_hash = 'legacy'")
                    .param("id", active).update();
            migrationJdbc.sql("INSERT INTO auth_session(token_hash, user_id, expires_at) VALUES (repeat('a', 64), :id, now() + interval '1 day')")
                    .param("id", active).update();
            configuration.target("37").load().migrate();
            configuration.target("46").load().migrate();
            assertThat(configuration.target("47").load().migrate().migrationsExecuted).isOne();
            assertThat(migrationJdbc.sql("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'system_state'")
                    .query(String.class).list()).contains("initialized_at").doesNotContain("owner_recovery_hash", "owner_recovery_user_id");
            assertThat(migrationJdbc.sql("SELECT u.id FROM app_user u JOIN auth_session s ON s.user_id = u.id "
                            + "JOIN auth_qq_identity q ON q.user_id = u.id WHERE u.administrator AND q.binding_id IS NOT NULL AND q.union_id IS NULL")
                    .query(UUID.class).single()).isEqualTo(active);
        } finally {
            migrationJdbc.sql("DROP SCHEMA " + schema + " CASCADE").update();
        }
    }

    @Test
    void androidLoginRequiresTheExistingWebsiteLinkAndStopsAfterUnlink() {
        var owner = sessions.authenticate(ownerToken);
        when(client.androidUnionId(VERIFIER, "7654321")).thenReturn(UNION_ID);
        authorizeAs(OPEN_ID, null);
        var bound = login.confirmBinding(ready(true).request(), VERIFIER, owner);
        assertThatThrownBy(() -> login.androidLogin(VERIFIER, null)).hasMessageContaining("网页登录");
        authorizeAs(OPEN_ID, UNION_ID);
        login.exchange(ready(false).request(), VERIFIER);
        assertThat(identities.findLinkedUserId("9999999", UNION_ID)).isNull();
        var result = login.androidLogin(VERIFIER, null);
        var current = sessions.authenticate(result.sessionToken());
        assertThat(current.id()).isEqualTo(owner.id());
        assertThat(result.user().administrator()).isTrue();
        login.unlinkBinding(current, UUID.fromString(bound.revision()));
        assertThatThrownBy(() -> login.androidLogin(VERIFIER, null)).hasMessageContaining("网页登录");
    }

    @Test
    void existingOwnerGainsUnionIdOnlyAfterConfirmationWithoutChangingBinding() {
        var owner = sessions.authenticate(ownerToken);
        authorizeAs(OPEN_ID, null);
        var bound = login.confirmBinding(ready(true).request(), VERIFIER, owner);
        authorizeAs(OPEN_ID, UNION_ID);
        var pending = ready(false);
        assertThat(identities.findUserIdByUnionId(UNION_ID)).isNull();
        var result = login.exchange(pending.request(), VERIFIER);
        assertThat(result.user().id()).isEqualTo(owner.id());
        assertThat(result.user().administrator()).isTrue();
        assertThat(identities.findUserIdByUnionId(UNION_ID)).isEqualTo(owner.id().toString());
        assertThat(login.binding(owner)).isEqualTo(bound);

        authorizeAs(OPEN_ID, null);
        assertThat(login.exchange(ready(false).request(), VERIFIER).user().id()).isEqualTo(owner.id());
        assertThat(identities.findWebsiteIdentity("1234567", OPEN_ID).unionId()).isEqualTo(UNION_ID);
    }

    @Test
    void unionIdCannotOverrideAnotherBindingOrTurnAnInvitationIntoASecondAccount() {
        var owner = sessions.authenticate(ownerToken);
        var bound = login.confirmBinding(ready(true).request(), VERIFIER, owner);
        authorizeAs("B".repeat(32), UNION_ID);
        var invited = readyWithInvitation();
        assertThatThrownBy(() -> login.exchange(invited.request(), VERIFIER))
                .isInstanceOf(AuthException.class).hasMessageContaining("身份与已有绑定不一致");
        assertThat(identities.findWebsiteIdentity("1234567", "B".repeat(32))).isNull();
        assertThat(identities.findUserIdByUnionId(UNION_ID)).isEqualTo(owner.id().toString());
        assertThat(login.binding(owner)).isEqualTo(bound);
        assertThat(jdbc.sql("SELECT count(*) FROM app_user").query(Long.class).single()).isOne();
    }

    @Test
    void bindingKeepsOwnerAndRejectsUsingBindingAsLogin() {
        var owner = sessions.authenticate(ownerToken);
        var flow = ready(true);
        assertThatThrownBy(() -> login.exchange(flow.request(), VERIFIER)).isInstanceOf(AuthException.class);
        assertThat(login.confirmBinding(flow.request(), VERIFIER, owner).bound()).isTrue();
        var result = login.exchange(ready(false).request(), VERIFIER);
        assertThat(result.user().id()).isEqualTo(owner.id());
        assertThat(result.user().administrator()).isTrue();
    }

    @Test
    void unlinkKeepsSessionAndRejectsOldAuthorizationAndOldUnlinkAfterRebinding() {
        var first = login.exchange(readyWithInvitation().request(), VERIFIER);
        var member = sessions.authenticate(first.sessionToken());
        var firstRevision = UUID.fromString(login.binding(member).revision());
        assertThat(login.unlinkBinding(member, firstRevision).bound()).isFalse();
        assertThat(identities.findUserIdByUnionId(UNION_ID)).isNull();
        assertThat(login.unlinkBinding(member, firstRevision).bound()).isFalse();
        assertThat(sessions.authenticate(first.sessionToken()).id()).isEqualTo(member.id());

        var pending = login.start(AuthSecrets.hash(VERIFIER), false, true, member);
        var browser = login.authorize(pending.request(), null);
        login.callback(pending.request(), browser.browserProof(), "test-code", null);
        var duplicate = login.start(AuthSecrets.hash(VERIFIER), false, true, member);
        var duplicateBrowser = login.authorize(duplicate.request(), null);
        login.callback(duplicate.request(), duplicateBrowser.browserProof(), "test-code", null);
        var previous = login.confirmBinding(pending.request(), VERIFIER, member);
        assertThat(previous.revision()).isNotEqualTo(firstRevision.toString());
        assertThatThrownBy(() -> login.unlinkBinding(member, firstRevision))
                .isInstanceOf(AuthException.class).hasMessageContaining("绑定已变化");
        assertThat(login.binding(member)).isEqualTo(previous);
        assertThat(login.unlinkBinding(member, UUID.fromString(previous.revision())).bound()).isFalse();
        assertThatThrownBy(() -> login.confirmBinding(duplicate.request(), VERIFIER, member))
                .isInstanceOf(AuthException.class);
        assertThat(login.binding(member).bound()).isFalse();

        var replacement = login.start(AuthSecrets.hash(VERIFIER), false, true, member);
        var replacementBrowser = login.authorize(replacement.request(), null);
        login.callback(replacement.request(), replacementBrowser.browserProof(), "test-code", null);
        assertThat(login.confirmBinding(replacement.request(), VERIFIER, member).bound()).isTrue();
        var signedInAgain = login.exchange(ready(false).request(), VERIFIER);
        assertThat(signedInAgain.user().id()).isEqualTo(member.id());
        assertThat(signedInAgain.newAccount()).isFalse();
    }

    @Test
    void ownerCanUnlinkWhenQqLoginIsDisabled() {
        var owner = sessions.authenticate(ownerToken);
        var binding = login.confirmBinding(ready(true).request(), VERIFIER, owner);
        var revision = UUID.fromString(binding.revision());
        settings.saveQqSettings(owner, new QqConfigurationRequest(false, "1234567", "", "https://example.com/api/auth/qq/callback"));
        assertThat(login.unlinkBinding(owner, revision).bound()).isFalse();
        assertThat(sessions.authenticate(ownerToken).administrator()).isTrue();
    }

    @Test
    void savedQqConfigurationSurvivesServiceRecreationAndControlsLogin() {
        var owner = sessions.authenticate(ownerToken);
        settings.saveQqSettings(owner, new QqConfigurationRequest(false, "1234567", "", "https://example.com/api/auth/qq/callback"));
        var restored = new QqConfigurationService(new QqLoginProperties(), configurations);
        assertThat(restored.isEnabled()).isFalse();
        assertThat(restored.current().appKey()).isEqualTo("test-only-key");
        assertThatThrownBy(() -> login.start(AuthSecrets.hash(VERIFIER), false, false, null)).isInstanceOf(AuthException.class);
        settings.saveQqSettings(owner, new QqConfigurationRequest(true, "1234567", "rotated-key", "https://example.com/api/auth/qq/callback"));
        assertThat(restored.isEnabled()).isTrue();
        assertThat(restored.current().appKey()).isEqualTo("rotated-key");
        login.exchange(readyWithInvitation().request(), VERIFIER);
        assertThatThrownBy(() -> settings.saveQqSettings(owner,
                new QqConfigurationRequest(true, "7654321", "other-key", "https://example.com/api/auth/qq/callback")))
                .isInstanceOf(AuthException.class).hasMessageContaining("已有成员绑定");
        assertThat(restored.current().appId()).isEqualTo("1234567");
    }
}
