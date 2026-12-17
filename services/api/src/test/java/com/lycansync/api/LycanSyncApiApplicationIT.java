package com.lycansync.api;

import com.lycansync.api.auth.mapper.AuthMapper;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.diagnostics.mapper.DiagnosticReportMapper;
import com.lycansync.api.system.mapper.SystemStateMapper;
import org.flywaydb.core.Flyway;
import org.flywaydb.core.api.output.MigrateResult;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.info.BuildProperties;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.UUID;
import java.util.zip.GZIPOutputStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 后端应用与 PostgreSQL 集成测试。
 *
 * @author Wreckloud
 * @since 2026-09-02
 */
@Testcontainers
@SpringBootTest(properties = "logging.level.com.lycansync.api.common.error=OFF")
@AutoConfigureMockMvc
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class LycanSyncApiApplicationIT {

    @Container
    private static final PostgreSQLContainer<?> POSTGRESQL =
            new PostgreSQLContainer<>("postgres:18.6-bookworm")
                    .withDatabaseName("lycansync")
                    .withUsername("lycansync_test")
                    .withPassword("lycansync_test");

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private JdbcClient jdbcClient;

    @Autowired
    private SystemStateMapper systemStateMapper;

    @Autowired
    private Flyway flyway;

    @Autowired
    private BuildProperties buildProperties;

    @Autowired
    private AuthMapper authMapper;

    @Autowired
    private DiagnosticReportMapper diagnosticReports;

    private String authenticatedSession() {
        return authenticatedSession(UUID.randomUUID(), false);
    }

    private String authenticatedSession(UUID userId, boolean administrator) {
        AuthUser user = new AuthUser(userId, "测试", "", administrator, "", Instant.now());
        authMapper.insertUser(user, Instant.now());
        String token = AuthSecrets.generate();
        authMapper.insertSession(AuthSecrets.hash(token), user.id(), Instant.now().plusSeconds(600));
        return "Bearer " + token;
    }

    @Test
    void shouldDeliverRequestedDiagnosticOnlyToConsentingMemberAndStoreItForOwner() throws Exception {
        jdbcClient.sql("UPDATE system_state SET initialized_at = CURRENT_TIMESTAMP WHERE id = 1").update();
        UUID memberId = UUID.randomUUID();
        String owner = authenticatedSession(UUID.randomUUID(), true);
        String member = authenticatedSession(memberId, false);
        String peer = authenticatedSession();
        var request = "/api/diagnostics/reports/request";
        var heartbeat = "/api/presence/heartbeat";
        var reports = "/api/diagnostics/reports";
        var online = "{\"status\":\"ONLINE\"}";

        mockMvc.perform(post(request).param("memberId", memberId.toString()).header("Authorization", peer))
                .andExpect(status().isForbidden());
        mockMvc.perform(post(request).param("memberId", memberId.toString()).header("Authorization", owner))
                .andExpect(status().isAccepted());
        mockMvc.perform(post(heartbeat).header("Authorization", member)
                        .contentType("application/json").content(online))
                .andExpect(status().isNoContent());
        mockMvc.perform(post(heartbeat).param("acceptDiagnosticRequest", "true").header("Authorization", peer)
                        .contentType("application/json").content(online))
                .andExpect(status().isNoContent());
        mockMvc.perform(post(heartbeat).param("acceptDiagnosticRequest", "true").header("Authorization", member)
                        .contentType("application/json").content(online))
                .andExpect(status().isOk()).andExpect(content().string("true"));
        mockMvc.perform(post(heartbeat).param("acceptDiagnosticRequest", "true").header("Authorization", member)
                        .contentType("application/json").content(online))
                .andExpect(status().isNoContent());

        byte[] report = "{\"kind\":\"lycansync-diagnostics\",\"samples\":[{}]}".getBytes(StandardCharsets.UTF_8);
        var compressed = new ByteArrayOutputStream();
        try (var gzip = new GZIPOutputStream(compressed)) { gzip.write(report); }
        mockMvc.perform(post(reports).header("Authorization", member)
                        .contentType("application/gzip").content(compressed.toByteArray()))
                .andExpect(status().isNoContent());
        mockMvc.perform(get(reports).header("Authorization", member)).andExpect(status().isForbidden());
        mockMvc.perform(get(reports).header("Authorization", owner))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$[0].userId").value(memberId.toString()));
        UUID reportId = jdbcClient.sql("SELECT id FROM diagnostic_report WHERE user_id = :memberId")
                .param("memberId", memberId).query(UUID.class).single();
        mockMvc.perform(get(reports + "/{id}", reportId).header("Authorization", owner))
                .andExpect(status().isOk()).andExpect(header().string("Content-Encoding", "gzip"))
                .andExpect(content().bytes(compressed.toByteArray()));
    }

    @Test
    void shouldUpgradeFromRelease098AndRestoreItsBackupForRollback() throws Exception {
        String schema = "device_upgrade";
        String url = POSTGRESQL.getJdbcUrl();
        String username = POSTGRESQL.getUsername();
        String password = POSTGRESQL.getPassword();
        // v0.9.8 的最后一条迁移是 V35。旧字段只在升级前和回退库中使用。
        Flyway.configure().dataSource(url, username, password).schemas(schema).defaultSchema(schema).target("35").load().migrate();
        var db = deviceDatabase(url, schema);
        UUID owner = UUID.randomUUID();
        UUID group = UUID.randomUUID();
        String hash = AuthSecrets.hash(AuthSecrets.generate());
        String oldRecoveryHash = AuthSecrets.hash(AuthSecrets.generate());
        db.sql("INSERT INTO app_user(id, nickname, avatar, administrator, created_at) VALUES (?, '原账号', '', true, now())")
                .param(owner).update();
        db.sql("UPDATE system_state SET initialized_at = now(), owner_recovery_user_id = ?, owner_recovery_hash = ? WHERE id = 1")
                .param(owner).param(oldRecoveryHash).update();
        db.sql("INSERT INTO auth_session(token_hash, user_id, expires_at) VALUES (?, ?, '2035-01-01T00:00:00Z')")
                .param(hash).param(owner).update();
        db.sql("INSERT INTO chat_group(id, name, description, created_at, updated_at, owner_user_id, next_message_sequence) "
                + "VALUES (?, '老群', '', now(), now(), ?, 2)").param(group).param(owner).update();
        db.sql("INSERT INTO group_member(group_id, user_id, joined_at) VALUES (?, ?, now())").param(group).param(owner).update();
        String message = "INSERT INTO chat_message(id, group_id, sender_user_id, type, content, created_at, sequence_number) "
                + "VALUES (gen_random_uuid(), ?, ?, 'TEXT', ?, now(), ?)";
        db.sql(message).param(group).param(owner).param("历史消息").param(1).update();
        var backup = POSTGRESQL.execInContainer("pg_dump", "-U", username, "-Fc", "-n", schema,
                "-f", "/tmp/device.dump", POSTGRESQL.getDatabaseName());
        assertThat(backup.getExitCode()).as(backup.getStderr()).isZero();

        String restored = restoreDeviceBackup("device_restore");
        db = deviceDatabase(restored, schema);
        var upgrade = Flyway.configure().dataSource(restored, username, password).schemas(schema).defaultSchema(schema);
        assertThat(upgrade.target("37").load().migrate().migrationsExecuted).isOne();
        assertThat(db.sql("SELECT count(*) FROM information_schema.columns WHERE table_schema = current_schema() "
                + "AND table_name = 'system_state' AND column_name IN ('owner_recovery_user_id', 'owner_recovery_hash')")
                .query(Long.class).single()).isZero();
        assertThat(db.sql("SELECT id FROM app_user WHERE administrator").query(UUID.class).single()).isEqualTo(owner);
        assertThat(db.sql("SELECT user_id FROM auth_session WHERE token_hash = ?").param(hash)
                .query(UUID.class).single()).isEqualTo(owner);

        var multiDevice = upgrade.target("43").load();
        assertThat(multiDevice.migrate().migrationsExecuted).isEqualTo(6);
        assertThat(db.sql("SELECT id FROM auth_session WHERE token_hash = ? AND created_at IS NULL "
                + "AND user_id = ? AND expires_at = '2035-01-01T00:00:00Z'").param(hash).param(owner)
                .query(UUID.class).single()).isNotNull();
        assertThat(db.sql("SELECT invisible FROM user_presence").query(Boolean.class).single()).isTrue();
        assertThat(db.sql("SELECT read_sequence FROM group_member").query(Long.class).single()).isOne();
        db.sql("INSERT INTO auth_session(token_hash, user_id, expires_at) VALUES (?, ?, now() + interval '1 day')")
                .param(AuthSecrets.hash(AuthSecrets.generate())).param(owner).update();
        db.sql(message).param(group).param(owner).param("升级后的消息").param(2).update();
        db.sql("UPDATE chat_group SET next_message_sequence = 3").update();
        assertThat(multiDevice.migrate().migrationsExecuted).isZero();
        assertThat(db.sql("SELECT count(DISTINCT id) FROM auth_session").query(Long.class).single()).isEqualTo(2);
        assertThat(db.sql("SELECT content FROM chat_message ORDER BY sequence_number").query(String.class).list())
                .containsExactly("历史消息", "升级后的消息");

        // 只在独立空库演练旧 API 回退，不能用旧备份覆盖升级后新增的消息和会话。
        var rollback = deviceDatabase(restoreDeviceBackup("device_rollback"), schema);
        assertThat(rollback.sql("SELECT owner_recovery_hash FROM system_state WHERE owner_recovery_user_id = ?")
                .param(owner).query(String.class).single()).isEqualTo(oldRecoveryHash);
        assertThat(rollback.sql("SELECT content FROM chat_message").query(String.class).single()).isEqualTo("历史消息");
        assertThat(rollback.sql("SELECT token_hash FROM auth_session").query(String.class).single()).isEqualTo(hash);
        String replacement = AuthSecrets.hash(AuthSecrets.generate());
        rollback.sql("INSERT INTO auth_session(token_hash, user_id, expires_at) VALUES (?, ?, now() + interval '1 day') "
                + "ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at")
                .param(replacement).param(owner).update();
        assertThat(rollback.sql("SELECT token_hash FROM auth_session").query(String.class).single()).isEqualTo(replacement);
        assertThat(db.sql("SELECT count(*) FROM auth_session").query(Long.class).single()).isEqualTo(2);
        assertThat(db.sql("SELECT content FROM chat_message WHERE sequence_number = 2").query(String.class).single())
                .isEqualTo("升级后的消息");
    }

    private JdbcClient deviceDatabase(String url, String schema) {
        return JdbcClient.create(new DriverManagerDataSource(url + (url.contains("?") ? "&" : "?") + "currentSchema=" + schema,
                POSTGRESQL.getUsername(), POSTGRESQL.getPassword()));
    }

    private String restoreDeviceBackup(String database) throws Exception {
        String username = POSTGRESQL.getUsername();
        var create = POSTGRESQL.execInContainer("createdb", "-U", username, database);
        assertThat(create.getExitCode()).as(create.getStderr()).isZero();
        var restore = POSTGRESQL.execInContainer("pg_restore", "-U", username, "-e", "-d", database, "/tmp/device.dump");
        assertThat(restore.getExitCode()).as(restore.getStderr()).isZero();
        return POSTGRESQL.getJdbcUrl().replace("/" + POSTGRESQL.getDatabaseName(), "/" + database);
    }

    @Test
    void shouldUpgradeV26DiagnosticReportsWithoutDeletingHistory() {
        String schema = "diagnostic_upgrade";
        Flyway.configure().dataSource(POSTGRESQL.getJdbcUrl(), POSTGRESQL.getUsername(), POSTGRESQL.getPassword())
                .schemas(schema).defaultSchema(schema).target("26").load().migrate();
        String url = POSTGRESQL.getJdbcUrl() + (POSTGRESQL.getJdbcUrl().contains("?") ? "&" : "?")
                + "currentSchema=" + schema;
        var migrated = JdbcClient.create(new DriverManagerDataSource(url, POSTGRESQL.getUsername(), POSTGRESQL.getPassword()));
        UUID member = UUID.randomUUID();
        UUID report = UUID.randomUUID();
        migrated.sql("INSERT INTO app_user(id, nickname, avatar, created_at) VALUES (:id, '历史成员', '', CURRENT_TIMESTAMP)")
                .param("id", member).update();
        migrated.sql("""
                        INSERT INTO diagnostic_report(id, user_id, uploaded_at, json_bytes, compressed_report)
                        VALUES (:id, :member, CURRENT_TIMESTAMP - INTERVAL '8 days', 1, :report)
                        """)
                .param("id", report).param("member", member).param("report", new byte[]{1}).update();

        var upgrade = Flyway.configure().dataSource(POSTGRESQL.getJdbcUrl(), POSTGRESQL.getUsername(), POSTGRESQL.getPassword())
                .schemas(schema).defaultSchema(schema).target("27").load();
        assertThat(upgrade.migrate().migrationsExecuted).isEqualTo(1);
        assertThat(migrated.sql("SELECT automatic FROM diagnostic_report WHERE id = :id")
                .param("id", report).query(Boolean.class).single()).isFalse();
        assertThat(migrated.sql("SELECT COUNT(*) FROM diagnostic_automatic_upload").query(Long.class).single()).isZero();
        assertThat(upgrade.migrate().migrationsExecuted).isZero();
    }

    @Test
    void shouldClaimAutomaticDiagnosticUploadOnlyAfterRolling24Hours() {
        UUID member = UUID.randomUUID();
        authenticatedSession(member, false);
        assertThat(diagnosticReports.claimAutomaticUpload(member)).isEqualTo(1);
        assertThat(diagnosticReports.claimAutomaticUpload(member)).isZero();
        jdbcClient.sql("UPDATE diagnostic_automatic_upload SET uploaded_at = clock_timestamp() - INTERVAL '23 hours' WHERE user_id = :id")
                .param("id", member).update();
        assertThat(diagnosticReports.claimAutomaticUpload(member)).isZero();
        jdbcClient.sql("UPDATE diagnostic_automatic_upload SET uploaded_at = clock_timestamp() - INTERVAL '25 hours' WHERE user_id = :id")
                .param("id", member).update();
        assertThat(diagnosticReports.claimAutomaticUpload(member)).isEqualTo(1);
    }

    @Test
    void shouldHideAndRemoveOnlyExpiredDiagnosticReportsAndAutomaticClaims() {
        UUID member = UUID.randomUUID();
        UUID expiredMember = UUID.randomUUID();
        authenticatedSession(member, false);
        authenticatedSession(expiredMember, false);
        UUID fresh = UUID.randomUUID();
        UUID expired = UUID.randomUUID();
        byte[] compressed = {1, 2, 3};
        diagnosticReports.insert(fresh, member, 3, compressed, false, null);
        diagnosticReports.insert(expired, expiredMember, 3, compressed, true, null);
        diagnosticReports.claimAutomaticUpload(member);
        diagnosticReports.claimAutomaticUpload(expiredMember);
        jdbcClient.sql("UPDATE diagnostic_report SET uploaded_at = CURRENT_TIMESTAMP - INTERVAL '8 days' WHERE id = :id")
                .param("id", expired).update();
        jdbcClient.sql("UPDATE diagnostic_automatic_upload SET uploaded_at = CURRENT_TIMESTAMP - INTERVAL '8 days' WHERE user_id = :id")
                .param("id", expiredMember).update();

        assertThat(diagnosticReports.list()).extracting(entry -> entry.id()).contains(fresh).doesNotContain(expired);
        assertThat(diagnosticReports.content(fresh)).hasValue(compressed);
        assertThat(diagnosticReports.content(expired)).isEmpty();
        diagnosticReports.expire();
        diagnosticReports.expireAutomaticClaims();
        assertThat(jdbcClient.sql("SELECT COUNT(*) FROM diagnostic_report WHERE id = :id")
                .param("id", expired).query(Long.class).single()).isZero();
        assertThat(diagnosticReports.content(fresh)).hasValue(compressed);
        assertThat(jdbcClient.sql("SELECT COUNT(*) FROM diagnostic_automatic_upload WHERE user_id = :id")
                .param("id", expiredMember).query(Long.class).single()).isZero();
        assertThat(jdbcClient.sql("SELECT COUNT(*) FROM diagnostic_automatic_upload WHERE user_id = :id")
                .param("id", member).query(Long.class).single()).isEqualTo(1);
    }

    @Test
    void shouldKeepManualDiagnosticReportsBeforeNewerAutomaticSummaries() {
        UUID member = UUID.randomUUID();
        authenticatedSession(member, false);
        UUID manual = UUID.randomUUID();
        diagnosticReports.insert(manual, member, 1, new byte[]{1}, false, null);
        jdbcClient.sql("UPDATE diagnostic_report SET uploaded_at = CURRENT_TIMESTAMP - INTERVAL '6 days' WHERE id = :id")
                .param("id", manual).update();
        for (int index = 0; index < 3; index++) {
            diagnosticReports.insert(UUID.randomUUID(), member, 1, new byte[]{1}, true, null);
        }
        diagnosticReports.prune(member);
        assertThat(jdbcClient.sql("SELECT COUNT(*) FROM diagnostic_report WHERE user_id = :id")
                .param("id", member).query(Long.class).single()).isEqualTo(3);
        assertThat(diagnosticReports.content(manual)).isPresent();
    }

    @DynamicPropertySource
    static void configureDatabase(DynamicPropertyRegistry registry) {
        // 同时覆盖应用与迁移连接，防止测试误用本机开发数据库。
        registry.add("spring.datasource.url", POSTGRESQL::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRESQL::getUsername);
        registry.add("spring.datasource.password", POSTGRESQL::getPassword);
        registry.add("spring.flyway.url", POSTGRESQL::getJdbcUrl);
        registry.add("spring.flyway.user", POSTGRESQL::getUsername);
        registry.add("spring.flyway.password", POSTGRESQL::getPassword);
    }

    @BeforeEach
    void resetSystemState() {
        // 仅重置临时测试库，避免用例之间共享初始化状态。
        jdbcClient.sql("""
                        INSERT INTO system_state (id, initialized_at)
                        VALUES (1, NULL)
                        ON CONFLICT (id) DO UPDATE SET initialized_at = NULL
                        """)
                .update();
    }

    @Test
    void shouldMapUninitializedState() {
        assertThat(systemStateMapper.findInitialized()).contains(false);
    }

    @Test
    void shouldMapInitializedState() {
        jdbcClient.sql("UPDATE system_state SET initialized_at = CURRENT_TIMESTAMP WHERE id = 1")
                .update();

        assertThat(systemStateMapper.findInitialized()).contains(true);
    }

    @Test
    void shouldMapMissingStateToEmptyOptional() {
        jdbcClient.sql("DELETE FROM system_state WHERE id = 1").update();

        assertThat(systemStateMapper.findInitialized()).isEmpty();
    }

    @Test
    void shouldReturnUninitializedStateFromDatabase() throws Exception {
        mockMvc.perform(get("/api/system/initialization"))
                .andExpect(status().isOk())
                .andExpect(header().string("Cache-Control", "no-store"))
                .andExpect(jsonPath("$.initialized").value(false))
                .andExpect(jsonPath("$.serverTime").isNotEmpty())
                .andExpect(jsonPath("$.apiVersion").doesNotExist());
    }

    @Test
    void shouldReturnInitializedStateFromDatabase() throws Exception {
        jdbcClient.sql("UPDATE system_state SET initialized_at = CURRENT_TIMESTAMP WHERE id = 1")
                .update();

        mockMvc.perform(get("/api/system/initialization"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.initialized").value(true))
                .andExpect(jsonPath("$.serverTime").isNotEmpty());
    }

    @Test
    void shouldFailWhenSystemStateIsMissing() throws Exception {
        jdbcClient.sql("DELETE FROM system_state WHERE id = 1").update();

        mockMvc.perform(get("/api/system/initialization"))
                .andExpect(status().isInternalServerError())
                .andExpect(jsonPath("$.code").value("SYSTEM_STATE_NOT_FOUND"));
    }

    @Test
    void shouldRemoveOldSystemStatusEndpoint() throws Exception {
        mockMvc.perform(get("/api/v1/system/status").header("Authorization", authenticatedSession()))
                .andExpect(status().isNotFound());
    }

    @Test
    void shouldRemoveVersionedInitializationEndpoint() throws Exception {
        mockMvc.perform(get("/api/v1/system/initialization").header("Authorization", authenticatedSession()))
                .andExpect(status().isNotFound());
    }

    @Test
    void shouldKeepActuatorHealthEndpoint() throws Exception {
        mockMvc.perform(get("/actuator/health"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("UP"))
                .andExpect(jsonPath("$.components").doesNotExist());
    }

    @Test
    void shouldDocumentConsolidatedEndpointAndApplicationVersion() throws Exception {
        mockMvc.perform(get("/v3/api-docs"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.info.version").value(buildProperties.getVersion()))
                .andExpect(jsonPath("$.paths['/api/v1/system/status']").doesNotExist())
                .andExpect(jsonPath("$.paths['/api/v1/system/initialization']").doesNotExist())
                .andExpect(jsonPath("$.paths['/api/rtc/token']").doesNotExist())
                .andExpect(jsonPath("$.paths['/api/system/initialization'].get.responses['200']").exists())
                .andExpect(jsonPath("$.components.schemas.SystemInitializationStatusResponse.properties.initialized.type")
                        .value("boolean"))
                .andExpect(jsonPath("$.components.schemas.SystemInitializationStatusResponse.properties.serverTime.format")
                        .value("date-time"))
                .andExpect(jsonPath("$.components.schemas.SystemInitializationStatusResponse.properties.apiVersion")
                        .doesNotExist())
                .andExpect(jsonPath("$.components.schemas.SystemStatusResponse").doesNotExist());
    }

    @Test
    void shouldNotRepeatAppliedMigration() {
        MigrateResult result = flyway.migrate();

        assertThat(result.migrationsExecuted).isZero();
    }

    @Test
    void shouldNotExposeRtcTokenEndpointWithoutLocalProfile() throws Exception {
        mockMvc.perform(post("/api/rtc/token").header("Authorization", authenticatedSession())
                        .contentType("application/json")
                        .content("{\"groupId\":\"01b08c29-d1e5-4bca-987f-64946541e93b\"}"))
                .andExpect(status().isNotFound());
    }
}
