package com.lycansync.api.auth;

import com.lycansync.api.auth.dto.LocalLoginRequest;
import com.lycansync.api.auth.dto.LocalRegistrationRequest;
import com.lycansync.api.auth.dto.ProfileUpdateRequest;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.auth.service.LocalAuthService;
import com.lycansync.api.auth.service.ProfileService;
import com.lycansync.api.common.error.ApiErrorCode;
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
import java.util.concurrent.Executors;
import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.zip.GZIPOutputStream;
import com.fasterxml.jackson.databind.ObjectMapper;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 使用隔离 PostgreSQL 验证本地账号、首位管理员和会话边界。
 *
 * @author Wreckloud
 * @since 2026-09-09
 */
@Testcontainers
@SpringBootTest
@AutoConfigureMockMvc
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class AuthApplicationIT {

    private static final String ADMIN_PASSWORD = "administrator-password";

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

    @Autowired
    private AuthService service;

    @Autowired
    private LocalAuthService localAuth;

    @Autowired
    private ProfileService profiles;

    @Autowired
    private JdbcClient jdbc;

    @Autowired
    private MockMvc mvc;

    @BeforeEach
    void resetDatabase() {
        jdbc.sql("TRUNCATE diagnostic_automatic_upload, diagnostic_report, rtc_voice_time, system_state, auth_qq_identity, auth_access_link, user_presence, chat_attachment, chat_file_delivery, chat_file_attachment, chat_file_upload_reservation, chat_message_reedit, chat_priority_seen, chat_message, group_member, chat_group, auth_session, auth_local_credential, app_user").update();
        jdbc.sql("INSERT INTO system_state(id) VALUES (1)").update();
    }

    private String registerAdmin() {
        return localAuth.register(new LocalRegistrationRequest("Admin", ADMIN_PASSWORD)).sessionToken();
    }

    @Test
    void membersSubmitReportsAndOnlyOwnerCanReceiveThem() throws Exception {
        String owner = "Bearer " + registerAdmin();
        String member = "Bearer " + localAuth.register(new LocalRegistrationRequest("Friend", "friend-password")).sessionToken();
        String path = "/api/diagnostics/reports";
        byte[] json = "{\"kind\":\"lycansync-diagnostics\",\"notes\":\"卡顿\",\"samples\":[]}".getBytes(StandardCharsets.UTF_8);
        var bytes = new ByteArrayOutputStream();
        try (var gzip = new GZIPOutputStream(bytes)) { gzip.write(json); }
        mvc.perform(post(path).contentType("application/gzip").content(bytes.toByteArray())).andExpect(status().isUnauthorized());
        mvc.perform(post(path).header("Authorization", member).contentType("application/gzip").content("bad"))
                .andExpect(status().isBadRequest());
        for (int i = 0; i < 4; i++) {
            mvc.perform(post(path).header("Authorization", member).contentType("application/gzip").content(bytes.toByteArray()))
                    .andExpect(status().isNoContent());
        }
        mvc.perform(get(path).header("Authorization", member)).andExpect(status().isForbidden());
        var listing = mvc.perform(get(path).header("Authorization", owner)).andExpect(status().isOk())
                .andExpect(jsonPath("$.length()").value(3)).andExpect(jsonPath("$[0].nickname").value("Friend"))
                .andExpect(jsonPath("$[0].userId").value(service.authenticate(member.substring(7)).id().toString()))
                .andExpect(jsonPath("$[0].byteSize").value(json.length)).andReturn().getResponse();
        String file = path + "/" + new ObjectMapper().readTree(listing.getContentAsByteArray()).get(0).get("id").asText();
        mvc.perform(get(file).header("Authorization", member)).andExpect(status().isForbidden());
        var download = mvc.perform(get(file).header("Authorization", owner)).andExpect(status().isOk()).andReturn().getResponse();
        assertThat(download.getHeader("Content-Encoding")).isEqualTo("gzip");
        assertThat(download.getContentAsByteArray()).isEqualTo(bytes.toByteArray());
    }

    @Test
    void automaticSummaryIsBoundedAndNeverEvictsDetailedReports() throws Exception {
        String owner = "Bearer " + registerAdmin();
        String member = "Bearer " + localAuth.register(new LocalRegistrationRequest("Friend", "friend-password")).sessionToken();
        String path = "/api/diagnostics/reports";
        String summary = """
                {"kind":"lycansync-diagnostics","schemaVersion":15,"samples":[],
                 "automaticSummary":{"capturedAt":"2026-12-02T02:00:00.000Z","clientVersion":"0.8.2","sampleCount":2,
                 "peakLossPercent":null,"peakJitterMs":2,"disconnectReason":null}}
                """;
        byte[] payload = gzip(summary);
        mvc.perform(post(path + "/automatic").header("Authorization", member).contentType("application/gzip")
                .content(gzip(summary.replace("\"peakJitterMs\":2", "\"notes\":\"private\""))))
                .andExpect(status().isBadRequest());
        for (int index = 0; index < 2; index++) {
            mvc.perform(post(path + "/automatic").header("Authorization", member).contentType("application/gzip").content(payload))
                    .andExpect(status().isNoContent());
        }
        assertThat(jdbc.sql("SELECT count(*) FROM diagnostic_report WHERE automatic").query(Long.class).single()).isEqualTo(1);
        for (int index = 0; index < 3; index++) {
            mvc.perform(post(path).header("Authorization", member).contentType("application/gzip")
                    .content(gzip("{\"kind\":\"lycansync-diagnostics\",\"samples\":[]}"))).andExpect(status().isNoContent());
        }
        jdbc.sql("UPDATE diagnostic_automatic_upload SET uploaded_at = CURRENT_TIMESTAMP - INTERVAL '25 hours'").update();
        mvc.perform(post(path + "/automatic").header("Authorization", member).contentType("application/gzip").content(payload))
                .andExpect(status().isNoContent());
        assertThat(jdbc.sql("SELECT count(*) FROM diagnostic_report WHERE automatic").query(Long.class).single()).isZero();
        mvc.perform(get(path).header("Authorization", owner)).andExpect(jsonPath("$.length()").value(3));
        jdbc.sql("UPDATE diagnostic_report SET uploaded_at = CURRENT_TIMESTAMP - INTERVAL '8 days'").update();
        mvc.perform(get(path).header("Authorization", owner)).andExpect(jsonPath("$.length()").value(0));
    }

    @Test
    void shareFailureHasIndependentQuotaAndReplacesOldestManualReport() throws Exception {
        String owner = "Bearer " + registerAdmin();
        String path = "/api/diagnostics/reports";
        String id = "b95c81a6-0b5c-45af-9079-7bf39db9f311";
        String failure = """
                {"kind":"lycansync-diagnostics","schemaVersion":15,"samples":[],
                 "shareFailure":{"id":"%s","clientVersion":"0.9.10","events":[
                 {"time":"2026-12-17T06:13:01.000Z","source":"window","stage":"capture","code":"nativeVideoFirstFrameTimeout",
                  "firstFrameMs":null,"receivedFrames":0,"submittedFrames":0,"writeFailures":0,"afterRestart":false}]}}
                """.formatted(id);
        String upload = path + "/share-failure";
        byte[] second = gzip(failure.replace(id, "cd1941c3-a892-4813-b619-ae64dba2019c"));
        for (int attempt = 0; attempt < 2; attempt++) {
            mvc.perform(post(upload).header("Authorization", owner).contentType("application/gzip").content(gzip(failure)))
                    .andExpect(status().isNoContent());
        }
        mvc.perform(post(upload).header("Authorization", owner).contentType("application/gzip").content(second))
                .andExpect(status().isTooManyRequests());
        assertThat(jdbc.sql("SELECT count(*) FROM diagnostic_automatic_upload").query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT count(*) FROM diagnostic_report WHERE share_failure_id IS NOT NULL").query(Long.class).single()).isOne();
        jdbc.sql("UPDATE diagnostic_report SET uploaded_at = CURRENT_TIMESTAMP - INTERVAL '16 minutes'").update();
        mvc.perform(post(upload).header("Authorization", owner).contentType("application/gzip").content(second))
                .andExpect(status().isNoContent());
        for (int i = 0; i < 3; i++) {
            mvc.perform(post(path).header("Authorization", owner).contentType("application/gzip")
                    .content(gzip("{\"kind\":\"lycansync-diagnostics\",\"samples\":[]}"))).andExpect(status().isNoContent());
        }
        assertThat(jdbc.sql("SELECT count(*) FROM diagnostic_report WHERE NOT automatic").query(Long.class).single()).isEqualTo(3);
        UUID oldest = jdbc.sql("SELECT id FROM diagnostic_report ORDER BY uploaded_at, id LIMIT 1")
                .query(UUID.class).single();
        mvc.perform(post(upload).header("Authorization", owner).contentType("application/gzip").content(second))
                .andExpect(status().isNoContent());
        assertThat(jdbc.sql("SELECT count(*) FROM diagnostic_report WHERE id = :oldest")
                .param("oldest", oldest).query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT count(*) FROM diagnostic_report WHERE NOT automatic").query(Long.class).single()).isEqualTo(2);
        assertThat(jdbc.sql("SELECT count(*) FROM diagnostic_report WHERE share_failure_id IS NOT NULL").query(Long.class).single()).isOne();
    }

    private byte[] gzip(String json) throws Exception {
        var bytes = new ByteArrayOutputStream();
        try (var stream = new GZIPOutputStream(bytes)) { stream.write(json.getBytes(StandardCharsets.UTF_8)); }
        return bytes.toByteArray();
    }

    @Test
    void shouldMakeFirstRegisteredUserAdministrator() throws Exception {
        mvc.perform(get("/api/system/initialization")).andExpect(status().isOk())
                .andExpect(jsonPath("$.initialized").value(false));
        assertThat(service.authenticate(registerAdmin()).administrator()).isTrue();
        mvc.perform(get("/api/system/initialization")).andExpect(status().isOk())
                .andExpect(jsonPath("$.initialized").value(true));
    }

    @Test
    void shouldDescribePublicLocalEndpointsWithoutBearerRequirement() throws Exception {
        mvc.perform(get("/v3/api-docs"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.security[0].bearerAuth").isArray())
                .andExpect(jsonPath("$['paths']['/api/auth/local/register']['post']['security']").isEmpty())
                .andExpect(jsonPath("$['paths']['/api/auth/local/login']['post']['security']").isEmpty())
                .andExpect(jsonPath("$['paths']['/api/system/initialization']['get']['security']").isEmpty());
    }

    @Test
    void shouldHidePasswordAndRevokeSessionOnLogout() throws Exception {
        String token = registerAdmin();
        jdbc.sql("UPDATE app_user SET avatar = 'stored-avatar'").update();
        mvc.perform(get("/api/auth/me").header("Authorization", "Bearer " + token))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.avatar").value("stored-avatar"))
                .andExpect(jsonPath("$.passwordHash").doesNotExist());
        mvc.perform(get("/api/auth/session").header("Authorization", "Bearer " + token))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.nickname").value("Admin"))
                .andExpect(jsonPath("$.avatar").doesNotExist());
        mvc.perform(post("/api/auth/logout").header("Authorization", "Bearer " + token))
                .andExpect(status().isNoContent());
        assertThatThrownBy(() -> service.authenticate(token)).isInstanceOf(AuthException.class);
    }

    @Test
    void shouldReplacePreviousSessionAndMatchUsernameIgnoringCase() {
        String firstToken = registerAdmin();
        String secondToken = localAuth.login(new LocalLoginRequest("ADMIN", ADMIN_PASSWORD)).sessionToken();

        assertThatThrownBy(() -> service.authenticate(firstToken)).isInstanceOf(AuthException.class);
        assertThat(service.authenticate(secondToken).administrator()).isTrue();
        assertThat(jdbc.sql("SELECT count(*) FROM auth_session").query(Long.class).single()).isOne();
    }

    @Test
    void legacySecondLoginInvalidatesOnlyTheFirstDevice() throws Exception {
        String observer = registerAdmin();
        String first = localAuth.register(new LocalRegistrationRequest("Reader", ADMIN_PASSWORD)).sessionToken();
        var reader = service.authenticate(first);
        for (String name : java.util.List.of("甲群", "乙群", "无权群")) {
            var response = mvc.perform(post("/api/groups").header("Authorization", "Bearer " + observer)
                            .contentType(MediaType.APPLICATION_JSON).content("{\"name\":\"" + name + "\"}"))
                    .andExpect(status().isCreated()).andReturn().getResponse();
            String groupId = new ObjectMapper().readTree(response.getContentAsString()).path("id").asText();
            if (!"无权群".equals(name)) {
                mvc.perform(post("/api/groups/{id}/members", groupId).header("Authorization", "Bearer " + observer)
                                .contentType(MediaType.APPLICATION_JSON).content("{\"userId\":\"" + reader.id() + "\"}"))
                        .andExpect(status().isOk());
            }
        }
        String second = localAuth.login(new LocalLoginRequest("Reader", ADMIN_PASSWORD)).sessionToken();
        mvc.perform(get("/api/auth/session").header("Authorization", "Bearer " + first)).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/groups").header("Authorization", "Bearer " + second))
                .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(2));
        mvc.perform(get("/api/groups").header("Authorization", "Bearer " + observer))
                .andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(3));
    }

    @Test
    void shouldRejectAnonymousBusinessRequests() throws Exception {
        mvc.perform(get("/api/auth/me")).andExpect(status().isUnauthorized());
        mvc.perform(post("/api/rtc/token").contentType(MediaType.APPLICATION_JSON)
                        .content("{\"groupId\":\"01b08c29-d1e5-4bca-987f-64946541e93b\"}"))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void shouldAllowLaterUsersToRegisterAsRegularMembers() {
        registerAdmin();
        AuthUser friend = localAuth.register(new LocalRegistrationRequest("Friend", "friend-password")).user();
        assertThat(friend.administrator()).isFalse();
        assertThat(jdbc.sql("SELECT count(*) FROM app_user").query(Long.class).single()).isEqualTo(2);
    }

    @Test
    void shouldKeepCustomProfileOnLaterLogin() {
        AuthenticatedUser admin = service.authenticate(registerAdmin());
        profiles.update(admin, new ProfileUpdateRequest("自定义昵称", "", null));
        assertThat(localAuth.login(new LocalLoginRequest("admin", ADMIN_PASSWORD)).user().nickname())
                .isEqualTo("自定义昵称");
    }

    @Test
    void shouldPersistSignatureWithoutChangingRegistrationDate() throws Exception {
        var registration = localAuth.register(new LocalRegistrationRequest("Admin", ADMIN_PASSWORD));
        AuthenticatedUser admin = service.authenticate(registration.sessionToken());
        assertThat(registration.user().signature()).isEmpty();
        assertThat(registration.user().createdAt()).isNotNull();
        var createdAt = profiles.findProfile(admin).createdAt();
        assertThat(createdAt.getEpochSecond()).isEqualTo(registration.user().createdAt().getEpochSecond());

        AuthUser saved = profiles.update(admin, new ProfileUpdateRequest("自定义昵称", "", " 一起开黑 "));
        assertThat(saved.signature()).isEqualTo("一起开黑");
        assertThat(saved.createdAt()).isEqualTo(createdAt);
        mvc.perform(get("/api/auth/me").header("Authorization", "Bearer " + registration.sessionToken()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.signature").value("一起开黑"))
                .andExpect(jsonPath("$.createdAt").value(createdAt.toString()));

        AuthUser loggedIn = localAuth.login(new LocalLoginRequest("admin", ADMIN_PASSWORD)).user();
        assertThat(loggedIn.signature()).isEqualTo(saved.signature());
        assertThat(loggedIn.createdAt()).isEqualTo(createdAt);
        assertThat(profiles.update(admin, new ProfileUpdateRequest("新昵称", "", null)).signature()).isEqualTo("一起开黑");
        assertThat(profiles.update(admin, new ProfileUpdateRequest("新昵称", "", "")).signature()).isEmpty();
        assertThat(profiles.findProfile(admin).createdAt()).isEqualTo(createdAt);
    }

    @Test
    void shouldUseSameErrorForUnknownUserAndWrongPassword() {
        registerAdmin();
        assertThatThrownBy(() -> localAuth.login(new LocalLoginRequest("unknown", ADMIN_PASSWORD)))
                .isInstanceOfSatisfying(AuthException.class, exception -> {
                    assertThat(exception.getCode()).isEqualTo(ApiErrorCode.INVALID_CREDENTIALS);
                    assertThat(exception).hasMessage("用户名或密码错误");
                });
        assertThatThrownBy(() -> localAuth.login(new LocalLoginRequest("admin", "incorrect-password")))
                .isInstanceOfSatisfying(AuthException.class, exception -> {
                    assertThat(exception.getCode()).isEqualTo(ApiErrorCode.INVALID_CREDENTIALS);
                    assertThat(exception).hasMessage("用户名或密码错误");
                });
    }

    @Test
    void shouldAcceptSixCharacterPasswordAndRejectShorterPassword() throws Exception {
        AuthUser user = localAuth.register(new LocalRegistrationRequest("SixPassword", "abc123")).user();
        assertThat(localAuth.login(new LocalLoginRequest("sixpassword", "abc123")).user().id()).isEqualTo(user.id());
        assertThatThrownBy(() -> localAuth.register(new LocalRegistrationRequest("TooShort", "abc12")))
                .isInstanceOf(AuthException.class)
                .hasMessage("密码需为 6 至 64 个字符，且编码后不能超过 72 字节");
        mvc.perform(post("/api/auth/local/register").contentType(MediaType.APPLICATION_JSON)
                        .content("{\"username\":\"TooShort\",\"password\":\"abc12\"}"))
                .andExpect(status().isBadRequest());
    }

    @Test
    void shouldExpireSession() {
        String token = registerAdmin();
        jdbc.sql("UPDATE auth_session SET expires_at = now() - interval '1 minute'").update();
        assertThatThrownBy(() -> service.authenticate(token)).isInstanceOf(AuthException.class);
    }

    @Test
    void shouldChooseOnlyOneAdministratorDuringConcurrentRegistration() throws Exception {
        var pool = Executors.newFixedThreadPool(2);
        try {
            var first = pool.submit(() -> localAuth.register(
                    new LocalRegistrationRequest("AdminOne", ADMIN_PASSWORD)).user());
            var second = pool.submit(() -> localAuth.register(
                    new LocalRegistrationRequest("AdminTwo", ADMIN_PASSWORD)).user());
            assertThat(first.get().administrator() ^ second.get().administrator()).isTrue();
            assertThat(jdbc.sql("SELECT count(*) FROM app_user").query(Long.class).single()).isEqualTo(2);
            assertThat(jdbc.sql("SELECT count(*) FROM app_user WHERE administrator").query(Long.class).single())
                    .isEqualTo(1);
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    void shouldRejectInvalidCredentialAndProfileValues() {
        assertThatThrownBy(() -> localAuth.register(new LocalRegistrationRequest(
                "bad name", ADMIN_PASSWORD))).isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> localAuth.register(new LocalRegistrationRequest(
                "Admin", "密密密密密密密密密密密密密密密密密密密密密密密密密密密密密密")))
                .isInstanceOf(AuthException.class);

        AuthenticatedUser admin = service.authenticate(registerAdmin());
        assertThatThrownBy(() -> profiles.update(admin, new ProfileUpdateRequest(" ", "", null)))
                .isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> profiles.update(admin, new ProfileUpdateRequest("昵称", "https://localhost/private", null)))
                .isInstanceOf(AuthException.class);
        assertThatThrownBy(() -> profiles.update(admin,
                new ProfileUpdateRequest("昵称", "data:image/png;base64,YWJj", null))).isInstanceOf(AuthException.class);
    }

}
