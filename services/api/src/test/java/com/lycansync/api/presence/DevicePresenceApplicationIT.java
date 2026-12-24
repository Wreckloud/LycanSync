package com.lycansync.api.presence;

import com.lycansync.api.group.GroupMembershipFixture;
import org.springframework.context.annotation.Import;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.dto.LocalLoginRequest;
import com.lycansync.api.auth.dto.LocalRegistrationRequest;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AccountLifecycleService;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.auth.service.LocalAuthService;
import com.lycansync.api.group.dto.CreateGroupRequest;
import com.lycansync.api.group.dto.GroupPresenceResponse;
import com.lycansync.api.group.service.GroupMemberPresenceService;
import com.lycansync.api.group.service.GroupService;
import com.lycansync.api.group.service.ServerManagementService;
import com.lycansync.api.presence.dto.DeviceHeartbeatRequest;
import com.lycansync.api.presence.dto.PresenceHeartbeatRequest;
import com.lycansync.api.presence.dto.PresencePrivacyRequest;
import com.lycansync.api.presence.model.UserActivityType;
import com.lycansync.api.presence.model.UserPresenceStatus;
import com.lycansync.api.presence.service.PresenceService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import java.util.UUID;

import static com.lycansync.api.presence.model.UserPresenceStatus.AWAY;
import static com.lycansync.api.presence.model.UserPresenceStatus.OFFLINE;
import static com.lycansync.api.presence.model.UserPresenceStatus.ONLINE;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 隔离两条登录会话，由第三位群成员核对真正公开的状态。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Testcontainers
@SpringBootTest(properties = "lycansync.multi-device.enabled=true")
@AutoConfigureMockMvc
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
@Import(GroupMembershipFixture.class)
class DevicePresenceApplicationIT {
    @Autowired
    private GroupMembershipFixture membership;


    private static final String PASSWORD = "device-test-password";
    private static final PresenceHeartbeatRequest.Activity GAME =
            new PresenceHeartbeatRequest.Activity(UserActivityType.GAME, "最终幻想14");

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

    @Autowired private LocalAuthService localAuth;
    @Autowired private AuthService auth;
    @Autowired private AccountLifecycleService accounts;
    @Autowired private ServerManagementService management;
    @Autowired private GroupService groups;
    @Autowired private GroupMemberPresenceService members;
    @Autowired private PresenceService presence;
    @Autowired private JdbcClient jdbc;
    @Autowired private MockMvc mvc;
    @Autowired private ObjectMapper json;

    private final UUID desktopRun = UUID.randomUUID();
    private final UUID mobileRun = UUID.randomUUID();
    private String desktopToken;
    private AuthenticatedUser desktop;
    private AuthenticatedUser mobile;
    private AuthenticatedUser observer;
    private UUID group;

    @BeforeEach
    void createAccounts() {
        String username = "player" + desktopRun.toString().substring(0, 8);
        desktopToken = localAuth.register(new LocalRegistrationRequest(username, PASSWORD)).sessionToken();
        desktop = auth.authenticate(desktopToken);
        mobile = auth.authenticate(localAuth.login(new LocalLoginRequest(username, PASSWORD)).sessionToken());
        observer = auth.authenticate(localAuth.register(new LocalRegistrationRequest("other" + username, PASSWORD)).sessionToken());
        group = groups.createGroup(desktop, new CreateGroupRequest("好友", null, null)).id();
        membership.join(group, observer.id());
    }

    @Test
    void accountClosureClearsBothSessionsAfterMarkingTheAccountDeleted() {
        var second = auth.authenticate(localAuth.login(new LocalLoginRequest(observer.nickname(), PASSWORD)).sessionToken());
        presence.deviceHeartbeat(observer, heartbeat(desktopRun, 1, ONLINE, GAME));
        presence.deviceHeartbeat(second, heartbeat(mobileRun, 1, AWAY, null));
        accounts.closeAccount(observer, observer.nickname());
        assertThat(jdbc.sql("SELECT deleted_at IS NOT NULL FROM app_user WHERE id = ?")
                .param(observer.id()).query(Boolean.class).single()).isTrue();
        assertOfflineAndRevoked(observer);
    }

    @Test
    void banRecomputesPresenceEvenAfterTheAccountWasBlocked() {
        var admin = jdbc.sql("SELECT nickname FROM app_user WHERE administrator").query(String.class).single();
        var owner = auth.authenticate(localAuth.login(new LocalLoginRequest(admin, PASSWORD)).sessionToken());
        presence.deviceHeartbeat(observer, heartbeat(mobileRun, 1, ONLINE, GAME));
        management.setBan(owner, observer.id(), true);
        assertThat(jdbc.sql("SELECT banned_at IS NOT NULL FROM app_user WHERE id = ?")
                .param(observer.id()).query(Boolean.class).single()).isTrue();
        assertOfflineAndRevoked(observer);
    }

    private void assertOfflineAndRevoked(AuthenticatedUser user) {
        assertThat(jdbc.sql("SELECT count(*) FROM auth_session WHERE user_id = ?")
                .param(user.id()).query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT status FROM user_presence WHERE user_id = ?")
                .param(user.id()).query(String.class).single()).isEqualTo("OFFLINE");
    }

    @Test
    void anotherDeviceDoesNotResetTheGameAndLogoutRecomputesImmediately() {
        var first = presence.deviceHeartbeat(desktop, heartbeat(desktopRun, 1, AWAY, GAME));
        var next = presence.deviceHeartbeat(mobile, heartbeat(mobileRun, 1, ONLINE, null));
        assertThat(next.status()).isEqualTo(ONLINE);
        assertThat(next.activityStartedAt()).isEqualTo(first.activityStartedAt());
        assertThat(observe().activityName()).isEqualTo(GAME.name());
        presence.updatePrivacy(mobile, new PresencePrivacyRequest(1L, false, true, false, false));
        assertThat(presence.deviceHeartbeat(desktop, heartbeat(desktopRun, 2, AWAY, GAME)).activityStartedAt())
                .isEqualTo(first.activityStartedAt());

        presence.deviceHeartbeat(mobile, heartbeat(mobileRun, 2, OFFLINE, null));
        assertThat(observe().status()).isEqualTo(AWAY);
        var other = new PresenceHeartbeatRequest.Activity(UserActivityType.MUSIC, "歌曲");
        presence.deviceHeartbeat(mobile, new DeviceHeartbeatRequest(mobileRun, null, 3L, 2L, ONLINE, other));
        assertThat(observe().activityName()).isEqualTo(GAME.name());
        auth.logout(desktopToken);
        assertThat(observe().activityName()).isEqualTo(other.name());
        assertThatThrownBy(() -> presence.deviceHeartbeat(desktop, heartbeat(desktopRun, 3, ONLINE, GAME)))
                .isInstanceOf(AuthException.class);
    }

    @Test
    void expiredGameEndsAtItsOwnHeartbeatEvenWhenMobileRemainsOnline() {
        presence.deviceHeartbeat(desktop, heartbeat(desktopRun, 1, ONLINE, GAME));
        presence.deviceHeartbeat(mobile, heartbeat(mobileRun, 1, AWAY, null));
        jdbc.sql("""
                UPDATE user_presence SET activity_started_at = now() - interval '10 minutes',
                    activity_seen_at = now() - interval '2 minutes'
                WHERE user_id = ?
                """).param(desktop.id()).update();
        jdbc.sql("UPDATE auth_session SET presence_seen_at = now() - interval '2 minutes' WHERE token_hash = ?")
                .param(desktop.sessionHash()).update();
        presence.markExpiredOffline();
        GroupPresenceResponse expired = observe();
        assertThat(expired.status()).isEqualTo(AWAY);
        assertThat(expired.activityName()).isNull();
        assertThat(expired.recentGame().playedSeconds()).isEqualTo(480);
        jdbc.sql("UPDATE auth_session SET presence_seen_at = now() - interval '2 minutes' WHERE token_hash = ?")
                .param(mobile.sessionHash()).update();
        presence.markExpiredOffline();
        assertThat(observe().status()).isEqualTo(OFFLINE);
        assertThat(observe().recentGame()).isEqualTo(expired.recentGame());
    }

    @Test
    void invisibleWinsAgainstStalePreferencesLegacyClientsAndDelayedRuns() throws Exception {
        var request = heartbeat(desktopRun, 1, ONLINE, GAME);
        mvc.perform(get("/api/presence/state").header("Authorization", "Bearer " + desktopToken))
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("OFFLINE"));
        mvc.perform(post("/api/presence/device").header("Authorization", "Bearer " + desktopToken)
                        .contentType(MediaType.APPLICATION_JSON).content(json.writeValueAsBytes(request)))
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("ONLINE"));
        var hide = new PresencePrivacyRequest(1L, true, true, true, false);
        presence.updatePrivacy(mobile, hide);
        var hidden = observe();
        assertThat(hidden.status()).isEqualTo(OFFLINE);
        assertThat(hidden.lastOnlineAt()).isNotNull();
        assertThat(hidden.lastSeenAt()).isNull();
        assertThat(hidden.activityName()).isNull();
        var restart = new DeviceHeartbeatRequest(UUID.randomUUID(), desktopRun, 1L, 1L, ONLINE, GAME);
        assertThat(presence.deviceHeartbeat(desktop, restart).invisible()).isTrue();
        assertThatThrownBy(() -> presence.deviceHeartbeat(desktop, restart)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> presence.deviceHeartbeat(desktop, heartbeat(desktopRun, 3, OFFLINE, null)))
                .isInstanceOf(AuthException.class);
        mvc.perform(post("/api/presence/privacy").header("Authorization", "Bearer " + desktopToken)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(json.writeValueAsBytes(new PresencePrivacyRequest(1L, false, true, true, false))))
                .andExpect(status().isConflict());
        mvc.perform(post("/api/presence/heartbeat").header("Authorization", "Bearer " + desktopToken)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"status\":\"ONLINE\"}"))
                .andExpect(status().isConflict());
        assertThat(observe()).isEqualTo(hidden);
        assertThat(jdbc.sql("SELECT count(*) FROM auth_session WHERE user_id = ? AND activity_name IS NOT NULL")
                .param(desktop.id()).query(Long.class).single()).isZero();
    }

    @Test
    void onlyTheMigratedSessionCanImportVisibilityWithoutExpandingIt() {
        jdbc.sql("UPDATE auth_session SET created_at = NULL WHERE token_hash = ?").param(desktop.sessionHash()).update();
        jdbc.sql("INSERT INTO user_presence(user_id, status, show_activity) VALUES (?, 'OFFLINE', false)")
                .param(desktop.id()).update();
        assertThat(presence.state(desktop).canMigrate()).isTrue();
        assertThat(presence.state(mobile).canMigrate()).isFalse();
        var migrate = new PresencePrivacyRequest(0L, false, false, true, true);
        assertThatThrownBy(() -> presence.updatePrivacy(mobile, migrate)).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> presence.updatePrivacy(desktop, new PresencePrivacyRequest(0L, false, true, true, true)))
                .isInstanceOf(AuthException.class);
        assertThat(presence.updatePrivacy(desktop, migrate).canMigrate()).isFalse();
        assertThat(presence.deviceHeartbeat(desktop, heartbeat(desktopRun, 1, ONLINE, GAME)).showActivity()).isFalse();
        assertThat(observe().activityName()).isNull();
        assertThatThrownBy(() -> presence.updatePrivacy(desktop, migrate)).isInstanceOf(AuthException.class);
    }

    private GroupPresenceResponse observe() {
        return members.findPresences(group, observer).stream().filter(member -> member.userId().equals(desktop.id()))
                .findFirst().orElseThrow();
    }

    private DeviceHeartbeatRequest heartbeat(UUID run, long sequence, UserPresenceStatus status,
                                             PresenceHeartbeatRequest.Activity activity) {
        return new DeviceHeartbeatRequest(run, null, sequence, 1L, status, activity);
    }
}
