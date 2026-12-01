package com.lycansync.api;

import com.lycansync.api.auth.mapper.AuthMapper;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.auth.service.AuthSecrets;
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

    private String authenticatedSession() {
        return authenticatedSession(UUID.randomUUID(), false);
    }

    private String authenticatedSession(UUID userId, boolean administrator) {
        AuthUser user = new AuthUser(userId, "测试", "", administrator, "", Instant.now());
        authMapper.insertUser(user, Instant.now());
        String token = AuthSecrets.generate();
        authMapper.replaceSession(AuthSecrets.hash(token), user.id(), Instant.now().plusSeconds(600));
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
