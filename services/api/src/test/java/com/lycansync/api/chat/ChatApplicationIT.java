package com.lycansync.api.chat;

import com.lycansync.api.group.GroupMembershipFixture;
import org.springframework.context.annotation.Import;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.dto.LocalLoginRequest;
import com.lycansync.api.auth.dto.LocalRegistrationRequest;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.auth.service.LocalAuthService;
import com.lycansync.api.chat.service.ChatFileQuotaService;
import com.lycansync.api.chat.service.ChatFileService;
import com.lycansync.api.chat.service.ChatFileStorageCleanup;
import com.lycansync.api.chat.service.ChatFileStorageCoordinator;
import com.lycansync.api.chat.service.ChatStreamService;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import com.lycansync.api.group.service.ServerUsageService;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.ResultActions;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.Lock;

import javax.sql.DataSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 使用隔离 PostgreSQL 验证群聊文本、图片和文件附件的完整链路。
 *
 * @author Wreckloud
 * @since 2026-09-14
 */
@Testcontainers
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {"server.address=127.0.0.1", "lycansync.multi-device.enabled=true"})
@AutoConfigureMockMvc
// 数据库容器按测试类关闭，避免缓存上下文的定时任务继续访问已销毁的数据库。
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
@Import(GroupMembershipFixture.class)
class ChatApplicationIT {
    @Autowired
    private GroupMembershipFixture membership;


    private static final String PASSWORD = "chat-test-password";
    private static final long MAX_FILE_SIZE = 104_857_600L;
    private static final long MAX_FILE_STORAGE_SIZE = 10_737_418_240L;
    private static final byte[] PNG = java.util.Base64.getDecoder().decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
    private static final Path FILE_STORAGE = Path.of("target", "chat-file-it").toAbsolutePath();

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
        registry.add("lycansync.chat.files.storage-directory", FILE_STORAGE::toString);
        registry.add("lycansync.chat.files.max-file-size", () -> MAX_FILE_SIZE);
        registry.add("lycansync.chat.files.max-storage-size", () -> MAX_FILE_STORAGE_SIZE);
    }

    @LocalServerPort
    private int serverPort;

    @Autowired
    private LocalAuthService localAuth;

    @Autowired
    private AuthService authService;

    @Autowired
    private JdbcClient jdbc;
    @Autowired private ServerUsageService usage;

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private ChatFileStorageCleanup fileStorageCleanup;

    @Autowired
    private ChatFileQuotaService fileQuotaService;

    @Autowired
    private ChatFileStorageCoordinator fileStorageCoordinator;

    @Autowired
    private ChatFileService fileService;

    @Autowired
    private ChatStreamService streams;

    @BeforeEach
    void resetDatabase() throws IOException {
        jdbc.sql("TRUNCATE diagnostic_automatic_upload, diagnostic_report, rtc_voice_time, system_state, auth_qq_identity, group_invitation_use, auth_access_link, user_presence, chat_attachment, chat_file_delivery, chat_file_attachment, chat_file_upload_reservation, "
                + "chat_message_reedit, chat_priority_seen, chat_message, group_member, chat_group, auth_session, auth_local_credential, app_user").update();
        jdbc.sql("UPDATE chat_file_storage_quota SET used_bytes = 0, reserved_bytes = 0, max_file_bytes = NULL, max_storage_bytes = NULL WHERE id = 1").update();
        jdbc.sql("INSERT INTO system_state(id) VALUES (1)").update();
        if (Files.exists(FILE_STORAGE)) {
            try (var paths = Files.walk(FILE_STORAGE)) {
                for (Path path : paths.sorted(java.util.Comparator.reverseOrder()).toList()) Files.deleteIfExists(path);
            }
        }
    }

    @Test
    void streamDeliversCommittedBodiesAndClosesOnRemoval() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("FlowOwner", PASSWORD)).sessionToken();
        String member = localAuth.register(new LocalRegistrationRequest("FlowMember", PASSWORD)).sessionToken();
        String group = createGroup(owner);
        addFriend(group, owner, member);
        String path = "/api/groups/" + group + "/messages";
        String header = "Bearer " + owner;
        var start = objectMapper.readTree(mvc.perform(get(path).param("sync", "true")
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + member)).andExpect(status().isOk())
                .andReturn().getResponse().getContentAsByteArray());
        var frames = new LinkedBlockingQueue<String>();
        var socket = HttpClient.newHttpClient().newWebSocketBuilder()
                .buildAsync(URI.create("ws://127.0.0.1:" + serverPort + "/api/chat/stream"), new WebSocket.Listener() {
                    final StringBuilder text = new StringBuilder();
                    @Override
                    public CompletionStage<?> onText(WebSocket ws, CharSequence content, boolean last) {
                        text.append(content);
                        if (last) {
                            frames.add(text.toString());
                            text.setLength(0);
                            ws.sendText("ack", true);
                        }
                        ws.request(1);
                        return null;
                    }
                    @Override
                    public CompletionStage<?> onClose(WebSocket ws, int code, String reason) {
                        frames.add("closed");
                        return null;
                    }
                }).get(5, TimeUnit.SECONDS);
        try {
            socket.sendText(objectMapper.writeValueAsString(Map.of("token", member, "groupId", group,
                    "membershipId", start.get("membershipId"), "syncCursor", start.get("syncCursor"))), true).join();
            assertThat(objectMapper.readTree(frames.poll(5, TimeUnit.SECONDS)).get("fromSequence")).isEqualTo(start.get("syncCursor"));
            String id = UUID.randomUUID().toString();
            mvc.perform(multipart(path).param("messageId", id).param("content", "原文")
                    .header(HttpHeaders.AUTHORIZATION, header)).andExpect(status().isCreated());
            assertThat(nextChange(frames).get("content").asText()).isEqualTo("原文");
            mvc.perform(multipart(path + "/" + id + "/edit").param("version", "0").param("content", "改后")
                    .header(HttpHeaders.AUTHORIZATION, header)).andExpect(status().isOk());
            assertThat(nextChange(frames).get("content").asText()).isEqualTo("改后");
            mvc.perform(delete(path + "/" + id).header(HttpHeaders.AUTHORIZATION, header)).andExpect(status().isNoContent());
            assertThat(nextChange(frames).get("deleted").asBoolean()).isTrue();
            String newcomer = localAuth.register(new LocalRegistrationRequest("NewPeer", PASSWORD)).sessionToken();
            addFriend(group, owner, newcomer);
            assertThat(nextChange(frames).get("type").asText()).isEqualTo("MEMBER_JOINED");
            // 模拟写入已提交、通知未发出的最后一条消息。此后没有任何人发言。
            UUID tail = UUID.randomUUID();
            jdbc.sql("""
                    WITH position AS (
                        UPDATE chat_group SET next_message_sequence = next_message_sequence + 1 WHERE id = ?
                        RETURNING id, owner_user_id, next_message_sequence - 1 AS sequence
                    )
                    INSERT INTO chat_message (id, group_id, sender_user_id, type, content, created_at, sequence_number)
                    SELECT ?, id, owner_user_id, 'TEXT', '最后一条', now(), sequence FROM position
                    """).param(UUID.fromString(group)).param(tail).update();
            streams.heartbeat();
            assertThat(nextChange(frames).get("id").asText()).isEqualTo(tail.toString());
            UUID peerId = authService.authenticate(member).id();
            mvc.perform(delete("/api/groups/" + group + "/members/" + peerId)
                    .header(HttpHeaders.AUTHORIZATION, header)).andExpect(status().isNoContent());
            String frame;
            do {
                frame = frames.poll(5, TimeUnit.SECONDS);
                assertThat(frame).isNotNull();
                if (!"closed".equals(frame)) assertThat(objectMapper.readTree(frame).get("messages").size()).isZero();
            } while (!"closed".equals(frame));
        } finally {
            socket.abort();
        }
    }

    private JsonNode nextChange(LinkedBlockingQueue<String> frames) throws Exception {
        while (true) {
            String frame = frames.poll(5, TimeUnit.SECONDS);
            assertThat(frame).isNotNull().isNotEqualTo("closed");
            var messages = objectMapper.readTree(frame).get("messages");
            if (!messages.isEmpty()) return messages.get(0);
        }
    }

    @Test
    void syncPagesKeepCreationOrderAcrossEditsAndDeletions() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("SyncOwner", PASSWORD)).sessionToken();
        String url = "/api/groups/" + createGroup(token) + "/messages";
        String header = "Bearer " + token;
        JsonNode page = objectMapper.readTree(mvc.perform(get(url).param("sync", "true")
                .header(HttpHeaders.AUTHORIZATION, header)).andExpect(status().isOk()).andReturn().getResponse().getContentAsByteArray());
        String membership = page.get("membershipId").asText();
        long start = page.get("syncCursor").longValue();
        List<String> ids = new ArrayList<>();
        for (int i = 0; i < 65; i++) {
            String id = UUID.randomUUID().toString();
            ids.add(id);
            mvc.perform(multipart(url).param("messageId", id).param("content", "消息" + i)
                    .header(HttpHeaders.AUTHORIZATION, header)).andExpect(status().isCreated())
                    .andExpect(jsonPath("$.sequenceNumber").value(start + i + 1));
        }
        mvc.perform(multipart(url + "/" + ids.get(0) + "/edit").param("content", "改过")
                .param("version", "0").header(HttpHeaders.AUTHORIZATION, header)).andExpect(status().isOk());
        mvc.perform(delete(url + "/" + ids.get(4)).header(HttpHeaders.AUTHORIZATION, header)).andExpect(status().isNoContent());
        Map<String, JsonNode> received = new java.util.LinkedHashMap<>();
        int count = 0;
        long cursor = start;
        do {
            page = objectMapper.readTree(mvc.perform(get(url).param("sync", "true").param("membershipId", membership)
                    .param("afterSequence", String.valueOf(cursor)).header(HttpHeaders.AUTHORIZATION, header))
                    .andExpect(status().isOk()).andReturn().getResponse().getContentAsByteArray());
            assertThat(page.get("fromSequence").longValue()).isEqualTo(cursor);
            cursor = page.get("syncCursor").longValue();
            if (++count == 1) assertThat(cursor).isEqualTo(start + 30);
            for (var row : page.get("messages")) received.put(row.get("id").asText(), row);
            assertThat(count).isLessThanOrEqualTo(3);
        } while (page.get("moreChanges").asBoolean());
        assertThat(cursor).isEqualTo(start + 67);
        assertThat(received.keySet()).containsExactlyElementsOf(ids);
        assertThat(received.get(ids.get(0)).get("content").asText()).isEqualTo("改过");
        assertThat(received.get(ids.get(4)).get("deleted").asBoolean()).isTrue();
    }

    @Test
    void compactMessagesResolveOnlySendersFromReadableHistory() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("SenderOwner", PASSWORD)).sessionToken();
        String peer = localAuth.register(new LocalRegistrationRequest("SenderPeer", PASSWORD)).sessionToken();
        String other = localAuth.register(new LocalRegistrationRequest("OtherPeer", PASSWORD)).sessionToken();
        String group = createGroup(owner);
        addFriend(group, owner, peer);
        UUID id = authService.authenticate(peer).id();
        String path = "/api/groups/" + group + "/messages";
        String avatar = "data:image/png;base64," + java.util.Base64.getEncoder().encodeToString(PNG);
        jdbc.sql("UPDATE app_user SET avatar = ? WHERE id = ?").param(avatar).param(id).update();
        mvc.perform(multipart(path).param("content", "晚点见").header(HttpHeaders.AUTHORIZATION, "Bearer " + peer))
                .andExpect(status().isCreated());
        mvc.perform(get(path).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(jsonPath("$.messages[-1].senderAvatar").value(avatar));
        mvc.perform(get(path).param("compact", "true").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(jsonPath("$.messages[-1].senderAvatar").isEmpty());
        jdbc.sql("DELETE FROM group_member WHERE user_id = ?").param(id).update();
        String senders = path + "/senders?ids=" + id;
        mvc.perform(get(senders).header(HttpHeaders.AUTHORIZATION, "Bearer " + peer)).andExpect(status().isNotFound());
        var result = mvc.perform(get(senders + "," + authService.authenticate(other).id())
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(jsonPath("$.length()").value(1)).andExpect(jsonPath("$[0].avatar").value(avatar)).andReturn();
        String version = objectMapper.readTree(result.getResponse().getContentAsByteArray()).get(0).get("version").asText();
        mvc.perform(get(senders + "&versions=" + version).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(jsonPath("$[0].avatar").isEmpty());
        jdbc.sql("UPDATE app_user SET avatar = '', nickname = '账号已注销', deleted_at = now() WHERE id = ?").param(id).update();
        mvc.perform(get(senders + "&versions=" + version).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(jsonPath("$[0].version").value("default")).andExpect(jsonPath("$[0].deletedAt").isNotEmpty())
                .andExpect(jsonPath("$[0].avatar").isEmpty());
    }

    @Test
    void stickersAreStandaloneMessagesWithRepliesAndUnreadActivity() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("StickerOwner", PASSWORD)).sessionToken();
        String member = localAuth.register(new LocalRegistrationRequest("StickerMember", PASSWORD)).sessionToken();
        String group = createGroup(owner);
        addFriend(group, owner, member);
        String messages = "/api/groups/" + group + "/messages";
        String id = UUID.randomUUID().toString();
        var before = unreadActivity(member);
        for (int attempt = 0; attempt < 2; attempt++) {
            mvc.perform(multipart(messages).param("stickerId", "laugh").param("messageId", id)
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                    .andExpect(status().isCreated()).andExpect(jsonPath("$.id").value(id))
                    .andExpect(jsonPath("$.type").value("STICKER")).andExpect(jsonPath("$.content").value("laugh"))
                    .andExpect(jsonPath("$.attachment").doesNotExist());
        }
        mvc.perform(asyncDispatch(waitForActivity(member, before))).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].unreadCount").value(1))
                .andExpect(jsonPath("$[0].preview.type").value("STICKER"))
                .andExpect(jsonPath("$[0].preview.content").value("laugh"));
        mvc.perform(multipart(messages).param("stickerId", "rest").param("messageId", id)
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isBadRequest());
        mvc.perform(multipart(messages + "/" + id + "/edit").param("version", "0").param("content", "改为文字")
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isNotFound());
        mvc.perform(multipart(messages).param("stickerId", "laugh").param("attemptId", UUID.randomUUID().toString())
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isBadRequest());
        mvc.perform(multipart(messages).param("stickerId", "missing")
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isBadRequest());
        mvc.perform(multipart(messages).param("stickerId", "laugh").param("content", "文字")
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isBadRequest());
        mvc.perform(multipart(messages).file(new MockMultipartFile("image", "sample.png", "image/png", PNG))
                .param("stickerId", "laugh").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isBadRequest());
        mvc.perform(multipart(messages).param("content", "[大笑]").param("replyToMessageId", id)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.type").value("TEXT"))
                .andExpect(jsonPath("$.replyTo.type").value("STICKER")).andExpect(jsonPath("$.replyTo.preview").value("laugh"));
        mvc.perform(delete(messages + "/" + id).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isNoContent());
        assertThat(unreadActivity(member).path("unreadCount").asLong()).isZero();
    }

    @Test
    void editReplacesAnImageWithoutMovingTheMessageOrBreakingItsReplies() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("EditOwner", PASSWORD)).sessionToken();
        String member = localAuth.register(new LocalRegistrationRequest("EditMember", PASSWORD)).sessionToken();
        String group = createGroup(owner);
        addFriend(group, owner, member);
        String base = "/api/groups/" + group;
        String messages = base + "/messages";
        var source = objectMapper.readTree(mvc.perform(multipart(messages)
                        .file(new MockMultipartFile("image", "old.png", "image/png", PNG)).param("content", "西门")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isCreated())
                .andReturn().getResponse().getContentAsString());
        String id = source.path("id").asText();
        var reply = objectMapper.readTree(mvc.perform(multipart(messages).param("content", "收到")
                        .param("replyToMessageId", id).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString());
        var stored = objectMapper.readTree(mvc.perform(get(messages).param("beforeMessageId", reply.path("id").asText())
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString()).path("messages");
        String edit = messages + "/" + id + "/edit";
        mvc.perform(multipart(edit).param("version", "0").param("content", "其他人")
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + member)).andExpect(status().isNotFound());
        var changed = objectMapper.readTree(mvc.perform(multipart(edit)
                        .file(new MockMultipartFile("image", "new.png", "image/png", PNG)).param("version", "0").param("content", "北门")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$.id").value(id))
                .andExpect(jsonPath("$.editedAt").exists()).andReturn().getResponse().getContentAsString());
        assertThat(changed.path("createdAt")).isEqualTo(stored.get(stored.size() - 1).path("createdAt"));
        String oldImage = source.path("attachment").path("id").asText();
        assertThat(changed.path("attachment").path("id").asText()).isNotEqualTo(oldImage);
        mvc.perform(get(base + "/attachments/" + oldImage + "/thumbnail")
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + member)).andExpect(status().isNotFound());
        mvc.perform(multipart(edit).param("version", "0").param("content", "旧版本")
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isConflict());
        mvc.perform(get(messages).param("afterMessageId", reply.path("id").asText()).param("afterEdit", "0")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + member)).andExpect(status().isOk())
                .andExpect(jsonPath("$.messages").isEmpty()).andExpect(jsonPath("$.editedMessages[0].content").value("北门"))
                .andExpect(jsonPath("$.editCursor").value(changed.path("editSequence").asInt()));
        mvc.perform(get(messages).param("afterMessageId", id).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isOk()).andExpect(jsonPath("$.messages[0].replyTo.id").value(id))
                .andExpect(jsonPath("$.messages[0].replyTo.editedAt").exists())
                .andExpect(jsonPath("$.messages[0].replyTo.editSequence").value(changed.path("editSequence").asInt()));
    }

    @Test
    void replacingAFilePreservesTheCurrentAttachmentOnConflictAndReleasesStorageOnRemoval() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("FileEditor", PASSWORD)).sessionToken();
        String group = createGroup(owner);
        String base = "/api/groups/" + group;
        String auth = "Bearer " + owner;
        var source = objectMapper.readTree(sendFile(group, owner, UUID.randomUUID(), "old.bin", "旧文件", new byte[]{1, 2})
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString());
        String id = source.path("id").asText();
        String oldId = source.path("attachment").path("id").asText();
        byte[] replacement = {3, 4, 5};
        var saved = objectMapper.readTree(mvc.perform(post(base + "/files").param("editVersion", "0")
                        .header(HttpHeaders.AUTHORIZATION, auth).header("X-File-Message", id)
                        .header("X-Upload-Id", UUID.randomUUID()).header("X-File-Name", encodeFileName("new.bin"))
                        .header("X-File-Size", replacement.length).contentType(MediaType.APPLICATION_OCTET_STREAM)
                        .content(replacement))
                .andExpect(status().isOk()).andExpect(jsonPath("$.id").value(id))
                .andExpect(jsonPath("$.attachment.fileName").value("new.bin"))
                .andReturn().getResponse().getContentAsString());
        String newId = saved.path("attachment").path("id").asText();
        assertThat(FILE_STORAGE.resolve(oldId + ".bin")).doesNotExist();
        mvc.perform(post(base + "/files").param("editVersion", "0")
                        .header(HttpHeaders.AUTHORIZATION, auth).header("X-File-Message", id)
                        .header("X-Upload-Id", UUID.randomUUID()).header("X-File-Name", encodeFileName("stale.bin"))
                        .header("X-File-Size", 1).contentType(MediaType.APPLICATION_OCTET_STREAM).content(new byte[]{6}))
                .andExpect(status().isConflict());
        mvc.perform(get(base + "/files/" + newId).header(HttpHeaders.AUTHORIZATION, auth))
                .andExpect(status().isOk()).andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.content().bytes(replacement));
        assertThat(jdbc.sql("SELECT used_bytes + reserved_bytes FROM chat_file_storage_quota WHERE id = 1")
                .query(Long.class).single()).isEqualTo(replacement.length);
        mvc.perform(multipart(base + "/messages/" + id + "/edit").param("version", saved.path("editSequence").asText())
                        .param("content", "只留文字").param("removeAttachment", "true").header(HttpHeaders.AUTHORIZATION, auth))
                .andExpect(status().isOk()).andExpect(jsonPath("$.type").value("TEXT"))
                .andExpect(jsonPath("$.attachment").doesNotExist());
        assertThat(FILE_STORAGE.resolve(newId + ".bin")).doesNotExist();
        assertThat(jdbc.sql("SELECT used_bytes + reserved_bytes FROM chat_file_storage_quota WHERE id = 1")
                .query(Long.class).single()).isZero();
    }

    @Test
    void reeditKeepsAFilePrivateAndResendsItWithAFreshAttachmentIdWithoutUploadingAgain() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("ReeditOwner", PASSWORD)).sessionToken();
        String member = localAuth.register(new LocalRegistrationRequest("ReeditMember", PASSWORD)).sessionToken();
        String group = createGroup(owner);
        addFriend(group, owner, member);
        String base = "/api/groups/" + group;
        byte[] original = { 31, 42, 73, 54 };
        var source = objectMapper.readTree(sendFile(group, owner, UUID.randomUUID(), "archive.bin", "旧配文", original)
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString());
        String sourceId = source.path("id").asText();
        String attachmentId = source.path("attachment").path("id").asText();
        String reedit = base + "/messages/" + sourceId + "/reedit/";
        UUID key = UUID.randomUUID();
        String keyBody = objectMapper.writeValueAsString(java.util.Map.of("key", key));
        mvc.perform(post(reedit + "delete").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .contentType(MediaType.APPLICATION_JSON).content(keyBody))
                .andExpect(status().isOk()).andExpect(jsonPath("$.expiresAt").exists());
        mvc.perform(delete(base + "/messages/" + sourceId).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isNoContent());
        mvc.perform(get(base + "/files/" + attachmentId).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isNotFound());
        mvc.perform(get(base + "/messages").header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isOk()).andExpect(jsonPath("$.messages[1].content").value(""))
                .andExpect(jsonPath("$.messages[1].attachment").doesNotExist());
        mvc.perform(post(reedit + "claim").header(HttpHeaders.AUTHORIZATION, "Bearer " + member)
                        .contentType(MediaType.APPLICATION_JSON).content(keyBody)).andExpect(status().isNotFound());
        String otherSession = AuthSecrets.generate();
        jdbc.sql("UPDATE auth_session SET token_hash = ? WHERE token_hash = ?")
                .params(AuthSecrets.hash(otherSession), AuthSecrets.hash(owner)).update();
        mvc.perform(post(reedit + "claim").header(HttpHeaders.AUTHORIZATION, "Bearer " + otherSession)
                        .contentType(MediaType.APPLICATION_JSON).content(keyBody)).andExpect(status().isNotFound());
        jdbc.sql("UPDATE auth_session SET token_hash = ? WHERE token_hash = ?")
                .params(AuthSecrets.hash(owner), AuthSecrets.hash(otherSession)).update();
        mvc.perform(post(reedit + "claim").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .contentType(MediaType.APPLICATION_JSON).content(keyBody))
                .andExpect(status().isOk()).andExpect(jsonPath("$.attachment.fileName").value("archive.bin"));
        String resendId = UUID.randomUUID().toString();
        String sendBody = objectMapper.writeValueAsString(java.util.Map.of("key", key, "messageId", resendId));
        var restored = objectMapper.readTree(mvc.perform(post(reedit + "send").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .contentType(MediaType.APPLICATION_JSON).content(sendBody))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.id").value(resendId))
                .andReturn().getResponse().getContentAsString());
        String newAttachmentId = restored.path("attachment").path("id").asText();
        assertThat(newAttachmentId).isNotEqualTo(attachmentId);
        assertThat(FILE_STORAGE.resolve(attachmentId + ".bin")).exists();
        assertThat(FILE_STORAGE.resolve(newAttachmentId + ".bin")).doesNotExist();
        mvc.perform(post(reedit + "send").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .contentType(MediaType.APPLICATION_JSON).content(sendBody))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.attachment.id").value(newAttachmentId));
        byte[] downloaded = mvc.perform(get(base + "/files/" + newAttachmentId).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsByteArray();
        assertThat(downloaded).isEqualTo(original);
        mvc.perform(delete(base + "/messages/" + resendId).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isNoContent());
        assertThat(FILE_STORAGE.resolve(attachmentId + ".bin")).doesNotExist();
        assertThat(jdbc.sql("SELECT used_bytes FROM chat_file_storage_quota WHERE id = 1").query(Long.class).single()).isZero();
    }

    @Test
    void expiredReeditRemovesImageAndReturnsNoPreviouslyDeletedQuote() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("ReeditImage", PASSWORD)).sessionToken();
        String base = "/api/groups/" + createGroup(owner);
        var quote = objectMapper.readTree(mvc.perform(multipart(base + "/messages").param("content", "开一局")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isCreated())
                .andReturn().getResponse().getContentAsString());
        String quoteId = quote.path("id").asText();
        var source = objectMapper.readTree(mvc.perform(multipart(base + "/messages")
                        .file(new MockMultipartFile("image", "sample.png", "image/png", PNG)).param("replyToMessageId", quoteId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isCreated())
                .andReturn().getResponse().getContentAsString());
        String sourceId = source.path("id").asText();
        String reedit = base + "/messages/" + sourceId + "/reedit/";
        String body = objectMapper.writeValueAsString(java.util.Map.of("key", UUID.randomUUID(), "replyToMessageId", quoteId));
        mvc.perform(post(reedit + "delete").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .contentType(MediaType.APPLICATION_JSON).content(body)).andExpect(status().isOk());
        mvc.perform(get(base + "/attachments/" + source.path("attachment").path("id").asText() + "/thumbnail")
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isNotFound());
        mvc.perform(post(reedit + "claim").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .contentType(MediaType.APPLICATION_JSON).content(body)).andExpect(status().isOk())
                .andExpect(jsonPath("$.replyTo.id").value(quoteId));
        mvc.perform(post(reedit + "thumbnail").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .contentType(MediaType.APPLICATION_JSON).content(body)).andExpect(status().isOk());
        mvc.perform(delete(base + "/messages/" + quoteId).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isNoContent());
        mvc.perform(post(reedit + "claim").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .contentType(MediaType.APPLICATION_JSON).content(body)).andExpect(status().isOk())
                .andExpect(jsonPath("$.replyTo").doesNotExist());
        jdbc.sql("UPDATE chat_message_reedit SET expires_at = now() - interval '1 minute'").update();
        fileStorageCleanup.cleanExpiredReedits();
        assertThat(jdbc.sql("SELECT count(*) FROM chat_attachment").query(Long.class).single()).isZero();
        mvc.perform(post(reedit + "claim").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .contentType(MediaType.APPLICATION_JSON).content(body)).andExpect(status().isNotFound());
    }

    @Test
    void groupChangesInsertQuietNoticesInTimelineWithoutDuplicatingAdmission() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("NoticeOwner", PASSWORD)).sessionToken();
        String member = localAuth.register(new LocalRegistrationRequest("NoticeMember", PASSWORD)).sessionToken();
        UUID memberId = authService.authenticate(member).id();
        String base = "/api/groups/" + createGroup(owner);
        String messages = base + "/messages";
        mvc.perform(get(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$.messages.length()").value(0));
        var first = objectMapper.readTree(mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .param("content", "先发一条普通消息")).andExpect(status().isCreated()).andReturn().getResponse().getContentAsString());
        String initialId = first.path("id").asText();
        var waiting = mvc.perform(get(messages).param("afterMessageId", initialId).param("wait", "true")
                        .param("clientId", UUID.randomUUID().toString()).param("requestId", "1")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.request().asyncStarted()).andReturn();
        String noticeGroupId = base.substring(base.lastIndexOf('/') + 1);
        addFriend(noticeGroupId, owner, member);
        var joined = objectMapper.readTree(mvc.perform(asyncDispatch(waiting)).andExpect(status().isOk())
                .andExpect(jsonPath("$.messages[0].content").value("NoticeMember加入了群聊"))
                .andReturn().getResponse().getContentAsString()).path("messages").get(0).path("id").asText();
        addFriend(noticeGroupId, owner, member);
        mvc.perform(delete(base + "/members/" + memberId).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isNoContent());
        addFriend(noticeGroupId, owner, member);
        mvc.perform(delete(base + "/members/" + memberId).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isNoContent());
        addFriend(noticeGroupId, owner, member);
        for (String name : List.of("周末开黑", " 周末开黑 ")) {
            mvc.perform(put(base).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner).contentType(MediaType.APPLICATION_JSON)
                    .content("{\"name\":\"" + name + "\",\"description\":\"更新简介\"}")).andExpect(status().isOk());
        }
        mvc.perform(post(base + "/owner").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"userId\":\"" + memberId + "\"}"))
                .andExpect(status().isOk());
        mvc.perform(delete(messages + "/" + joined).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isNotFound());
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + member)
                .param("content", "误回复系统记录").param("replyToMessageId", joined)).andExpect(status().isBadRequest());
        for (String viewer : List.of(owner, member)) {
            mvc.perform(get(messages).param("afterMessageId", initialId).header(HttpHeaders.AUTHORIZATION, "Bearer " + viewer))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.messages[*].type", org.hamcrest.Matchers.contains(
                            "MEMBER_JOINED", "MEMBER_JOINED", "MEMBER_JOINED", "GROUP_EDITED", "OWNER_CHANGED")))
                    .andExpect(jsonPath("$.messages[*].content", org.hamcrest.Matchers.contains(
                            "NoticeMember加入了群聊", "NoticeMember加入了群聊", "NoticeMember加入了群聊",
                            "NoticeOwner将群名改为“周末开黑”，修改了群描述", "NoticeMember成为了群主")));
        }
    }

    @Test
    void shouldKeepImagePositionThroughCancellationRetryAndLostReceipt() throws Exception {
        String sender = localAuth.register(new LocalRegistrationRequest("Sender", PASSWORD)).sessionToken();
        String member = localAuth.register(new LocalRegistrationRequest("Member", PASSWORD)).sessionToken();
        String group = createGroup(sender);
        addFriend(group, sender, member);
        String messages = "/api/groups/" + group + "/messages";
        String transfers = "/api/groups/" + group + "/files/transfers";
        String auth = "Bearer " + sender;
        UUID id = UUID.randomUUID();
        UUID first = UUID.randomUUID();
        UUID retry = UUID.randomUUID();
        var image = new MockMultipartFile("image", "photo.png", "image/png", PNG);
        mvc.perform(get("/api/chat/upload-limits").header(HttpHeaders.AUTHORIZATION, auth))
                .andExpect(jsonPath("$.imageTransferSupported").value(true));
        for (UUID attempt : List.of(first, retry)) {
            String declaration = objectMapper.writeValueAsString(Map.of("encodedName", encodeFileName("photo.png"),
                    "image", true, "byteSize", PNG.length, "attemptId", attempt));
            mvc.perform(post(transfers + "/" + id).header(HttpHeaders.AUTHORIZATION, auth)
                            .contentType(MediaType.APPLICATION_JSON).content(declaration))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.type").value("IMAGE"))
                    .andExpect(jsonPath("$.attachment.transferStatus").value("PENDING"));
            if (attempt.equals(first)) {
                mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, auth).param("content", "后发文字"))
                        .andExpect(status().isCreated());
                mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, auth)
                                .param("replyToMessageId", id.toString()).param("content", "不可引用未完成图片"))
                        .andExpect(status().isBadRequest());
                mvc.perform(delete(transfers + "/" + id + "/" + first).header(HttpHeaders.AUTHORIZATION, auth))
                        .andExpect(status().isNoContent());
            }
        }
        mvc.perform(multipart(messages).file(image).header(HttpHeaders.AUTHORIZATION, auth)
                        .param("messageId", id.toString()).param("attemptId", first.toString()))
                .andExpect(status().isConflict());
        for (int i = 0; i < 2; i++) {
            mvc.perform(multipart(messages).file(image).header(HttpHeaders.AUTHORIZATION, auth)
                            .param("messageId", id.toString()).param("attemptId", retry.toString()))
                    .andExpect(status().isCreated()).andExpect(jsonPath("$.id").value(id.toString()))
                    .andExpect(jsonPath("$.attachment.contentType").value("image/png"));
        }
        mvc.perform(get(transfers).param("ids", id.toString()).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(jsonPath("$[0].attachment.transferStatus").doesNotExist())
                .andExpect(jsonPath("$[0].attachment.width").value(1));
        mvc.perform(get(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(jsonPath("$.messages.length()").value(3))
                .andExpect(jsonPath("$.messages[1].id").value(id.toString()))
                .andExpect(jsonPath("$.messages[2].content").value("后发文字"));
    }

    @Test
    void shouldKeepFilePositionAndEnforceCurrentLimitsBeforeUpload() throws Exception {
        String sender = localAuth.register(new LocalRegistrationRequest("Sender", PASSWORD)).sessionToken();
        String member = localAuth.register(new LocalRegistrationRequest("Member", PASSWORD)).sessionToken();
        String group = createGroup(sender);
        addFriend(group, sender, member);
        UUID id = UUID.randomUUID();
        UUID attempt = UUID.randomUUID();
        String transfers = "/api/groups/" + group + "/files/transfers";
        String name = encodeFileName("sample.bin");
        String declaration = objectMapper.writeValueAsString(java.util.Map.of("encodedName", name, "byteSize", 3,
                "attemptId", attempt, "content", ""));
        mvc.perform(post(transfers + "/" + id).header(HttpHeaders.AUTHORIZATION, "Bearer " + sender)
                .contentType(MediaType.APPLICATION_JSON).content(declaration))
                .andExpect(status().isOk()).andExpect(jsonPath("$.attachment.transferStatus").value("PENDING"));
        mvc.perform(multipart("/api/groups/{group}/messages", group).header(HttpHeaders.AUTHORIZATION, "Bearer " + sender)
                .param("content", "稍后发言")).andExpect(status().isCreated());
        var before = unreadActivity(member);
        assertThat(before.path("unreadCount").asLong()).isOne();
        confirmRead(member, before, before.path("unreadMessageIds").get(0).asText()).andExpect(status().isNoContent());
        var read = unreadActivity(member);
        assertThat(read.path("unreadCount").asLong()).isZero();
        var waiting = waitForActivity(member, read);
        mvc.perform(get("/api/groups/{group}/messages", group).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(jsonPath("$.messages[1].id").value(id.toString()))
                .andExpect(jsonPath("$.messages[2].content").value("稍后发言"));
        mvc.perform(post("/api/groups/{group}/files", group).header(HttpHeaders.AUTHORIZATION, "Bearer " + sender)
                .header("X-File-Message", id).header("X-Upload-Id", attempt).header("X-File-Name", name)
                .header("X-File-Size", 3).contentType(MediaType.APPLICATION_OCTET_STREAM).content(new byte[] { 1, 2, 3 }))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.id").value(id.toString()));
        mvc.perform(asyncDispatch(waiting)).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].unreadCount").value(1))
                .andExpect(jsonPath("$[0].unreadMessageIds[0]").value(id.toString()));
        mvc.perform(get(transfers).param("ids", id.toString()).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(jsonPath("$[0].attachment.transferStatus").doesNotExist())
                .andExpect(jsonPath("$[0].attachment.fileName").value("sample.bin"));
        String limitsUrl = "/api/chat/upload-limits";
        String limits = "{\"maxFileBytes\":2,\"maxStorageBytes\":100}";
        mvc.perform(put(limitsUrl).header(HttpHeaders.AUTHORIZATION, "Bearer " + member)
                .contentType(MediaType.APPLICATION_JSON).content(limits)).andExpect(status().isForbidden());
        mvc.perform(put(limitsUrl).header(HttpHeaders.AUTHORIZATION, "Bearer " + sender)
                .contentType(MediaType.APPLICATION_JSON).content(limits)).andExpect(status().isOk());
        mvc.perform(get(limitsUrl).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(jsonPath("$.maxFileBytes").value(2));
        mvc.perform(post(transfers + "/" + UUID.randomUUID()).header(HttpHeaders.AUTHORIZATION, "Bearer " + sender)
                .contentType(MediaType.APPLICATION_JSON).content(declaration))
                .andExpect(status().isPayloadTooLarge());
        assertThat(jdbc.sql("SELECT count(*) FROM chat_message").query(Long.class).single()).isEqualTo(3);
    }

    @Test
    void shouldSendAndReadTextAndImageWithoutInliningBinaryData() throws Exception {
        String ownerToken = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String friendToken = localAuth.register(new LocalRegistrationRequest("Friend", PASSWORD)).sessionToken();
        String groupId = createGroup(ownerToken);
        addFriend(groupId, ownerToken, friendToken);

        String textResponse = mvc.perform(multipart("/api/groups/{groupId}/messages", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .param("content", "今晚八点见"))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.type").value("TEXT"))
                .andExpect(jsonPath("$.content").value("今晚八点见"))
                .andExpect(jsonPath("$.attachment").doesNotExist())
                .andReturn().getResponse().getContentAsString();
        String textId = objectMapper.readTree(textResponse).get("id").asText();

        String imageResponse = mvc.perform(multipart("/api/groups/{groupId}/messages", groupId)
                        .file(new MockMultipartFile("image", "screen.png", "image/png", PNG))
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken)
                        .param("content", "截图"))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.type").value("IMAGE"))
                .andExpect(jsonPath("$.attachment.contentType").value("image/png"))
                .andExpect(jsonPath("$.attachment.byteSize").value(PNG.length))
                .andReturn().getResponse().getContentAsString();
        String attachmentId = objectMapper.readTree(imageResponse).path("attachment").path("id").asText();

        mvc.perform(get("/api/groups/{groupId}/messages", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.messages.length()").value(3))
                .andExpect(jsonPath("$.messages[1].id").value(textId))
                .andExpect(jsonPath("$.messages[2].attachment.id").value(attachmentId));
        byte[] attachment = mvc.perform(get("/api/groups/{groupId}/attachments/{attachmentId}", groupId, attachmentId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isOk())
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.content()
                        .contentType(MediaType.IMAGE_PNG))
                .andReturn().getResponse().getContentAsByteArray();
        assertThat(attachment).isEqualTo(PNG);
    }

    @Test
    void deletionKeepsPositionAndHidesImageAndReplyPreviewFromBothMembers() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("DeleteOwner", PASSWORD)).sessionToken();
        String member = localAuth.register(new LocalRegistrationRequest("DeleteMember", PASSWORD)).sessionToken();
        String group = createGroup(owner);
        addFriend(group, owner, member);
        String base = "/api/groups/" + group;
        var image = objectMapper.readTree(mvc.perform(multipart(base + "/messages")
                        .file(new MockMultipartFile("image", "sample.png", "image/png", PNG))
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner).param("content", "将被删除"))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString());
        String id = image.path("id").asText();
        String attachment = base + "/attachments/" + image.path("attachment").path("id").asText();
        var reply = objectMapper.readTree(mvc.perform(multipart(base + "/messages")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + member)
                        .param("content", "收到").param("replyToMessageId", id))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString());
        String cursor = reply.path("id").asText();
        mvc.perform(get(attachment + "/thumbnail").header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isOk());
        UUID memberId = authService.authenticate(member).id();
        jdbc.sql("UPDATE app_user SET restriction_reason = '只读', downloads_blocked = true WHERE id = ?").param(memberId).update();
        mvc.perform(get(attachment).header(HttpHeaders.AUTHORIZATION, "Bearer " + member)).andExpect(status().isForbidden());
        mvc.perform(get(attachment + "/thumbnail").header(HttpHeaders.AUTHORIZATION, "Bearer " + member)).andExpect(status().isForbidden());
        jdbc.sql("UPDATE app_user SET restriction_reason = NULL, downloads_blocked = false WHERE id = ?").param(memberId).update();
        mvc.perform(delete(base + "/messages/" + id).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isNotFound());

        for (int retry = 0; retry < 2; retry++) {
            mvc.perform(delete(base + "/messages/" + id).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                    .andExpect(status().isNoContent());
        }
        for (String token : List.of(owner, member)) {
            mvc.perform(get(base + "/messages").param("afterMessageId", cursor).param("afterDeletion", "0")
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.messages.length()").value(0))
                    .andExpect(jsonPath("$.deletedMessageIds[0]").value(id))
                    .andExpect(jsonPath("$.deletedMessageIds.length()").value(1));
            mvc.perform(get(base + "/messages").header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                    .andExpect(status().isOk()).andExpect(jsonPath("$.messages[1].id").value(id))
                    .andExpect(jsonPath("$.messages[1].deleted").value(true))
                    .andExpect(jsonPath("$.messages[1].content").value(""))
                    .andExpect(jsonPath("$.messages[1].attachment").doesNotExist())
                    .andExpect(jsonPath("$.messages[2].replyTo.available").value(false));
            mvc.perform(get(attachment).header(HttpHeaders.AUTHORIZATION, "Bearer " + token)).andExpect(status().isNotFound());
            mvc.perform(get(attachment + "/thumbnail").header(HttpHeaders.AUTHORIZATION, "Bearer " + token)).andExpect(status().isNotFound());
        }
        mvc.perform(multipart(base + "/messages").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                        .param("content", "再回复").param("replyToMessageId", id))
                .andExpect(status().isBadRequest());
        mvc.perform(delete(base + "/messages/" + cursor).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isNoContent());
        mvc.perform(get(base + "/messages").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isOk()).andExpect(jsonPath("$.messages[2].id").value(cursor))
                .andExpect(jsonPath("$.messages[2].deleted").value(true))
                .andExpect(jsonPath("$.messages[2].content").value(""));
    }

    @Test
    void deletingAFileRevokesItsDownloadAndPreventsLegacyUploadRetry() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("DeleteFileOwner", PASSWORD)).sessionToken();
        String member = localAuth.register(new LocalRegistrationRequest("DeleteFileReader", PASSWORD)).sessionToken();
        String group = createGroup(owner);
        addFriend(group, owner, member);
        String base = "/api/groups/" + group;
        UUID uploadId = UUID.randomUUID();
        var upload = post(base + "/files").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .header("X-Upload-Id", uploadId).header("X-File-Name", encodeFileName("demo.webm"))
                .header("X-File-Size", 3).contentType(MediaType.APPLICATION_OCTET_STREAM).content(new byte[] { 1, 2, 3 });
        var message = objectMapper.readTree(mvc.perform(upload).andExpect(status().isCreated())
                .andReturn().getResponse().getContentAsString());
        String fileId = message.path("attachment").path("id").asText();
        Path path = FILE_STORAGE.resolve(fileId + ".bin");
        assertThat(path).exists();
        mvc.perform(delete(base + "/messages/" + message.path("id").asText()).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isNoContent());
        mvc.perform(get(base + "/files/" + fileId).header(HttpHeaders.AUTHORIZATION, "Bearer " + member))
                .andExpect(status().isNotFound());
        mvc.perform(upload).andExpect(status().isConflict());
        assertThat(path).doesNotExist();
        assertThat(jdbc.sql("SELECT used_bytes FROM chat_file_storage_quota WHERE id = 1").query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT count(*) FROM chat_message").query(Long.class).single()).isEqualTo(2);
    }

    @Test
    void shouldReturnCommittedImageWhenRequestIsRetried() throws Exception {
        String ownerToken = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String friendToken = localAuth.register(new LocalRegistrationRequest("Friend", PASSWORD)).sessionToken();
        String groupId = createGroup(ownerToken);
        addFriend(groupId, ownerToken, friendToken);
        UUID messageId = UUID.randomUUID();

        String first = mvc.perform(multipart("/api/groups/{groupId}/messages", groupId)
                        .file(new MockMultipartFile("image", "screen.png", "image/png", PNG))
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .param("content", "截图")
                        .param("messageId", messageId.toString()))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.id").value(messageId.toString()))
                .andReturn().getResponse().getContentAsString();
        String attachmentId = objectMapper.readTree(first).path("attachment").path("id").asText();

        mvc.perform(multipart("/api/groups/{groupId}/messages", groupId)
                        .file(new MockMultipartFile("image", "screen.png", "image/png", PNG))
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken)
                        .param("content", "截图")
                        .param("messageId", messageId.toString()))
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.id").value(messageId.toString()))
                .andExpect(jsonPath("$.attachment.id").value(attachmentId));
        mvc.perform(multipart("/api/groups/{groupId}/messages", groupId)
                        .file(new MockMultipartFile("image", "screen.png", "image/png", PNG))
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken)
                        .param("messageId", messageId.toString()))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));

        assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE group_id = :groupId")
                .param("groupId", UUID.fromString(groupId)).query(Long.class).single()).isEqualTo(2L);
        assertThat(jdbc.sql("SELECT count(*) FROM chat_attachment WHERE message_id = :messageId")
                .param("messageId", messageId).query(Long.class).single()).isEqualTo(1L);
        assertThat(jdbc.sql("SELECT next_message_sequence FROM chat_group WHERE id = :groupId")
                .param("groupId", UUID.fromString(groupId)).query(Long.class).single()).isEqualTo(3L);
    }

    @Test
    void shouldRejectAnImageRetryWhenMembershipWasRevokedBeforeLock() throws Exception {
        String ownerToken = localAuth.register(new LocalRegistrationRequest("RetryOwner", PASSWORD)).sessionToken();
        var sender = localAuth.register(new LocalRegistrationRequest("RetrySender", PASSWORD));
        String groupId = createGroup(ownerToken);
        addFriend(groupId, ownerToken, sender.sessionToken());
        UUID messageId = UUID.randomUUID();
        mvc.perform(multipart("/api/groups/{groupId}/messages", groupId)
                        .file(new MockMultipartFile("image", "screen.png", "image/png", PNG))
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + sender.sessionToken())
                        .param("messageId", messageId.toString())).andExpect(status().isCreated());
        CountDownLatch readingImage = new CountDownLatch(1);
        CountDownLatch finishReading = new CountDownLatch(1);
        MockMultipartFile delayedImage = new MockMultipartFile("image", "screen.png", "image/png", PNG) {
            @Override
            public long getSize() {
                readingImage.countDown();
                try { await(finishReading); }
                catch (InterruptedException exception) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("Interrupted synthetic image size check", exception);
                }
                return super.getSize();
            }

            @Override
            public byte[] getBytes() {
                throw new AssertionError("已发送的图片不应再读取正文");
            }
        };
        ExecutorService executor = Executors.newSingleThreadExecutor();
        try {
            Future<Integer> retry = executor.submit(() -> mvc.perform(multipart("/api/groups/{groupId}/messages", groupId)
                            .file(delayedImage).header(HttpHeaders.AUTHORIZATION, "Bearer " + sender.sessionToken())
                            .param("messageId", messageId.toString()))
                    .andReturn().getResponse().getStatus());
            assertThat(readingImage.await(10, TimeUnit.SECONDS)).isTrue();
            mvc.perform(delete("/api/groups/{groupId}/members/{userId}", groupId, sender.user().id())
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                    .andExpect(status().isNoContent());
            finishReading.countDown();
            assertThat(retry.get(10, TimeUnit.SECONDS)).isEqualTo(404);
            assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE id = :id")
                    .param("id", messageId).query(Long.class).single()).isOne();
            assertThat(jdbc.sql("SELECT count(*) FROM chat_attachment WHERE message_id = :id")
                    .param("id", messageId).query(Long.class).single()).isOne();
        } finally {
            finishReading.countDown();
            executor.shutdownNow();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void shouldCommitOnlyOneImageWhenSameRequestArrivesConcurrently() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);
        UUID messageId = UUID.randomUUID();
        CountDownLatch start = new CountDownLatch(1);
        ExecutorService executor = Executors.newFixedThreadPool(2);
        try {
            List<Future<String>> responses = new ArrayList<>();
            for (int index = 0; index < 2; index++) {
                responses.add(executor.submit(() -> {
                    assertThat(start.await(10, TimeUnit.SECONDS)).isTrue();
                    return mvc.perform(multipart("/api/groups/{groupId}/messages", groupId)
                                    .file(new MockMultipartFile("image", "screen.png", "image/png", PNG))
                                    .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                                    .param("messageId", messageId.toString()))
                            .andExpect(status().isCreated())
                            .andReturn().getResponse().getContentAsString();
                }));
            }
            start.countDown();
            String first = responses.get(0).get(10, TimeUnit.SECONDS);
            String second = responses.get(1).get(10, TimeUnit.SECONDS);
            assertThat(objectMapper.readTree(first).path("id").asText()).isEqualTo(messageId.toString());
            assertThat(objectMapper.readTree(second).path("attachment").path("id").asText())
                    .isEqualTo(objectMapper.readTree(first).path("attachment").path("id").asText());
            assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE group_id = :groupId")
                    .param("groupId", UUID.fromString(groupId)).query(Long.class).single()).isEqualTo(1L);
            assertThat(jdbc.sql("SELECT next_message_sequence FROM chat_group WHERE id = :groupId")
                    .param("groupId", UUID.fromString(groupId)).query(Long.class).single()).isEqualTo(2L);
        } finally {
            start.countDown();
            executor.shutdownNow();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void shouldRejectAnEmptyMessageWithoutCreatingData() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);
        mvc.perform(multipart("/api/groups/{groupId}/messages", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .param("content", "   "))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_REQUEST"));
        assertThat(jdbc.sql("SELECT count(*) FROM chat_message").query(Long.class).single()).isZero();
    }

    @Test
    void shouldSerializeConcurrentSendsAndKeepPollingCursorComplete() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        UUID groupId = UUID.fromString(createGroup(token));
        UUID senderId = jdbc.sql("SELECT owner_user_id FROM chat_group WHERE id = :groupId")
                .param("groupId", groupId).query(UUID.class).single();
        UUID firstMessageId = UUID.randomUUID();
        UUID secondMessageId = UUID.randomUUID();
        CountDownLatch firstInserted = new CountDownLatch(1);
        CountDownLatch allowFirstCommit = new CountDownLatch(1);
        CountDownLatch secondAttempting = new CountDownLatch(1);
        CountDownLatch secondInserted = new CountDownLatch(1);
        CountDownLatch allowSecondCommit = new CountDownLatch(1);
        AtomicInteger secondBackendPid = new AtomicInteger();
        ExecutorService executor = Executors.newFixedThreadPool(2);
        DataSource dataSource = new DriverManagerDataSource(POSTGRES.getJdbcUrl(), POSTGRES.getUsername(), POSTGRES.getPassword());
        try {
            Future<?> first = executor.submit(() -> {
                try (Connection connection = dataSource.getConnection()) {
                    connection.setAutoCommit(false);
                    insertSequencedMessage(connection, groupId, senderId, firstMessageId,
                            "2026-09-01T00:00:00Z");
                    firstInserted.countDown();
                    await(allowFirstCommit);
                    connection.commit();
                } catch (Exception exception) {
                    throw new RuntimeException(exception);
                }
            });
            assertThat(firstInserted.await(10, TimeUnit.SECONDS)).isTrue();

            Future<?> second = executor.submit(() -> {
                try (Connection connection = dataSource.getConnection()) {
                    connection.setAutoCommit(false);
                    try (PreparedStatement statement = connection.prepareStatement("SELECT pg_backend_pid()")) {
                        try (ResultSet result = statement.executeQuery()) {
                            result.next();
                            secondBackendPid.set(result.getInt(1));
                        }
                    }
                    secondAttempting.countDown();
                    insertSequencedMessage(connection, groupId, senderId, secondMessageId,
                            "2026-09-02T00:00:00Z");
                    secondInserted.countDown();
                    await(allowSecondCommit);
                    connection.commit();
                } catch (Exception exception) {
                    throw new RuntimeException(exception);
                }
            });
            assertThat(secondAttempting.await(10, TimeUnit.SECONDS)).isTrue();
            awaitDatabaseLock(secondBackendPid.get());
            assertThat(secondInserted.getCount()).isEqualTo(1);

            allowFirstCommit.countDown();
            first.get(10, TimeUnit.SECONDS);
            assertThat(secondInserted.await(10, TimeUnit.SECONDS)).isTrue();
            mvc.perform(get("/api/groups/{groupId}/messages", groupId)
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.messages.length()").value(1))
                    .andExpect(jsonPath("$.messages[0].id").value(firstMessageId.toString()));

            allowSecondCommit.countDown();
            second.get(10, TimeUnit.SECONDS);
            mvc.perform(get("/api/groups/{groupId}/messages", groupId)
                            .param("afterMessageId", firstMessageId.toString())
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.messages.length()").value(1))
                    .andExpect(jsonPath("$.messages[0].id").value(secondMessageId.toString()))
                    .andExpect(jsonPath("$.hasMore").value(false));
        } finally {
            allowFirstCommit.countDown();
            allowSecondCommit.countDown();
            executor.shutdownNow();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void shouldKeepSequenceAndMessageWhenAttachmentWriteFails() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);
        jdbc.sql("CREATE FUNCTION chat_test_reject_attachment() RETURNS trigger LANGUAGE plpgsql AS $$ "
                + "BEGIN RAISE EXCEPTION 'forced attachment failure'; END $$").update();
        jdbc.sql("CREATE TRIGGER chat_test_reject_attachment BEFORE INSERT ON chat_attachment "
                + "FOR EACH ROW EXECUTE FUNCTION chat_test_reject_attachment()").update();
        try {
            mvc.perform(multipart("/api/groups/{groupId}/messages", groupId)
                            .file(new MockMultipartFile("image", "screen.png", "image/png", PNG))
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                    .andExpect(status().is5xxServerError());
            assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE group_id = :groupId")
                    .param("groupId", UUID.fromString(groupId)).query(Long.class).single()).isZero();
            assertThat(jdbc.sql("SELECT next_message_sequence FROM chat_group WHERE id = :groupId")
                    .param("groupId", UUID.fromString(groupId)).query(Long.class).single()).isEqualTo(1L);
        } finally {
            jdbc.sql("DROP TRIGGER chat_test_reject_attachment ON chat_attachment").update();
            jdbc.sql("DROP FUNCTION chat_test_reject_attachment()").update();
        }
    }

    @Test
    void shouldProjectSameGroupRepliesAndProtectTheTargetOnRetry() throws Exception {
        String authorization = "Bearer " + localAuth.register(new LocalRegistrationRequest("ReplyOwner", PASSWORD)).sessionToken();
        String group = createGroup(authorization.substring(7));
        String otherGroup = createGroup(authorization.substring(7));
        String messages = "/api/groups/" + group + "/messages";
        UUID original = UUID.randomUUID();
        UUID foreign = UUID.randomUUID();
        UUID reply = UUID.randomUUID();
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, authorization)
                .param("messageId", original.toString()).param("content", "原消息\n第二行")).andExpect(status().isCreated());
        mvc.perform(multipart("/api/groups/{group}/messages", otherGroup).header(HttpHeaders.AUTHORIZATION, authorization)
                .param("messageId", foreign.toString()).param("content", "别群原文")).andExpect(status().isCreated());
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, authorization)
                .param("content", "跨群引用").param("replyToMessageId", foreign.toString())).andExpect(status().isBadRequest());
        for (int attempt = 0; attempt < 2; attempt++) {
            mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, authorization)
                    .param("messageId", reply.toString()).param("replyToMessageId", original.toString()).param("content", "收到"))
                    .andExpect(status().isCreated()).andExpect(jsonPath("$.replyTo.id").value(original.toString()))
                    .andExpect(jsonPath("$.replyTo.preview").value("原消息 第二行"));
        }
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, authorization)
                .param("messageId", reply.toString()).param("content", "收到")).andExpect(status().isBadRequest());
        mvc.perform(get(messages).header(HttpHeaders.AUTHORIZATION, authorization))
                .andExpect(status().isOk()).andExpect(jsonPath("$.replySupported").value(true))
                .andExpect(jsonPath("$.messages.length()").value(2))
                .andExpect(jsonPath("$.messages[1].replyTo.senderNickname").value("ReplyOwner"));
        jdbc.sql("DELETE FROM chat_message WHERE id = :id").param("id", original).update();
        mvc.perform(get(messages).header(HttpHeaders.AUTHORIZATION, authorization))
                .andExpect(status().isOk()).andExpect(jsonPath("$.messages[0].replyTo.id").value(original.toString()))
                .andExpect(jsonPath("$.messages[0].replyTo.available").value(false))
                .andExpect(jsonPath("$.messages[0].replyTo.preview").doesNotExist());
    }

    @Test
    void shouldShowDeclaredImageSizeUntilVerifiedImageArrives() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);
        String authorization = "Bearer " + token;
        UUID id = UUID.randomUUID();
        UUID attempt = UUID.randomUUID();
        String transfers = "/api/groups/" + groupId + "/files/transfers";
        String messages = "/api/groups/" + groupId + "/messages";
        for (int width : new int[]{0, Integer.MAX_VALUE, 96}) {
            mvc.perform(post(transfers + "/" + id).header(HttpHeaders.AUTHORIZATION, authorization)
                    .contentType(MediaType.APPLICATION_JSON)
                    .content(objectMapper.writeValueAsBytes(java.util.Map.of("attemptId", attempt, "image", true,
                            "encodedName", encodeFileName("图片.png"), "byteSize", PNG.length,
                            "imageSize", java.util.Map.of("width", width, "height", 96)))))
                    .andExpect(width == 96 ? status().isOk() : status().isBadRequest());
        }
        mvc.perform(get(messages).header(HttpHeaders.AUTHORIZATION, authorization))
                .andExpect(status().isOk()).andExpect(jsonPath("$.messages[0].attachment.width").value(96))
                .andExpect(jsonPath("$.messages[0].attachment.height").value(96));
        mvc.perform(get(transfers).header(HttpHeaders.AUTHORIZATION, authorization).param("ids", id.toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$[0].attachment.transferStatus").value("PENDING"))
                .andExpect(jsonPath("$[0].attachment.width").value(96));
        // 登记宽高只用于占位，最终以实际上传的 1×1 PNG 为准。
        mvc.perform(multipart(messages).file(new MockMultipartFile("image", "image.png", "image/png", PNG))
                .header(HttpHeaders.AUTHORIZATION, authorization).param("messageId", id.toString()).param("attemptId", attempt.toString()))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.attachment.width").value(1));
        mvc.perform(get(transfers).header(HttpHeaders.AUTHORIZATION, authorization).param("ids", id.toString()))
                .andExpect(status().isOk()).andExpect(jsonPath("$[0].attachment.transferStatus").doesNotExist())
                .andExpect(jsonPath("$[0].attachment.width").value(1)).andExpect(jsonPath("$[0].attachment.height").value(1));
    }

    @Test
    void shouldUploadDeclaredFileAndResolveDeliveryByMessageId() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);
        UUID messageId = UUID.randomUUID();
        UUID attemptId = UUID.randomUUID();
        byte[] bytes = { 0, 1, 2, -1 };
        var cover = new java.io.ByteArrayOutputStream();
        javax.imageio.ImageIO.write(new java.awt.image.BufferedImage(8, 4, java.awt.image.BufferedImage.TYPE_INT_RGB), "jpeg", cover);
        String authorization = "Bearer " + token;
        String name = encodeFileName("屏幕录制.mkv");
        UUID original = UUID.randomUUID();
        mvc.perform(multipart("/api/groups/{groupId}/messages", groupId).header(HttpHeaders.AUTHORIZATION, authorization)
                .param("messageId", original.toString()).param("content", "录像在这里")).andExpect(status().isCreated());
        mvc.perform(post("/api/groups/{groupId}/files/transfers/{messageId}", groupId, messageId)
                        .header(HttpHeaders.AUTHORIZATION, authorization).contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsBytes(java.util.Map.of("attemptId", attemptId,
                                "encodedName", name, "byteSize", bytes.length, "content", "", "thumbnail", cover.toByteArray(),
                                "replyToMessageId", original))))
                .andExpect(status().is2xxSuccessful()).andExpect(jsonPath("$.attachment.transferStatus").value("PENDING"))
                .andExpect(jsonPath("$.replyTo.id").value(original.toString()));
        mvc.perform(multipart("/api/groups/{groupId}/messages", groupId).header(HttpHeaders.AUTHORIZATION, authorization)
                .param("replyToMessageId", messageId.toString()).param("content", "还没上传完"))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/api/groups/{groupId}/files/{id}/thumbnail", groupId, messageId)
                        .header(HttpHeaders.AUTHORIZATION, authorization).param("pending", "true"))
                .andExpect(status().isOk()).andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.content().bytes(cover.toByteArray()));
        String uploaded = mvc.perform(post("/api/groups/{groupId}/files", groupId)
                        .header(HttpHeaders.AUTHORIZATION, authorization).header("X-Upload-Id", attemptId)
                        .header("X-File-Message", messageId).header("X-File-Name", name)
                        .header("X-File-Size", bytes.length).contentType(MediaType.APPLICATION_OCTET_STREAM).content(bytes))
                .andExpect(status().isCreated()).andExpect(jsonPath("$.id").value(messageId.toString()))
                .andExpect(jsonPath("$.replyTo.id").value(original.toString()))
                .andReturn().getResponse().getContentAsString();
        String attachmentId = objectMapper.readTree(uploaded).path("attachment").path("id").asText();
        mvc.perform(get("/api/groups/{groupId}/files/transfers", groupId)
                        .header(HttpHeaders.AUTHORIZATION, authorization).param("ids", messageId + "," + UUID.randomUUID()))
                .andExpect(status().isOk()).andExpect(jsonPath("$[0].attachment.id").value(attachmentId))
                .andExpect(jsonPath("$[0].replyTo.id").value(original.toString()));
        mvc.perform(get("/api/groups/{groupId}/files/{id}", groupId, attachmentId)
                        .header(HttpHeaders.AUTHORIZATION, authorization))
                .andExpect(status().isOk()).andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.content().bytes(bytes));
    }

    @Test
    void shouldPersistOriginalFileBytesAndReturnExistingMessageWhenRetried() throws Exception {
        usage.flush();
        jdbc.sql("TRUNCATE server_active_account, server_usage_daily").update();
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);
        UUID uploadId = UUID.randomUUID();
        byte[] original = new byte[] { 0, 1, 2, 13, 10, -1, 42 };
        String response = sendFile(groupId, token, uploadId, "报告.bin", "说明", original)
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.type").value("FILE"))
                .andExpect(jsonPath("$.content").value("说明"))
                .andExpect(jsonPath("$.attachment.contentType").value("application/octet-stream"))
                .andExpect(jsonPath("$.attachment.fileName").value("报告.bin"))
                .andExpect(jsonPath("$.attachment.byteSize").value(original.length))
                .andReturn().getResponse().getContentAsString();
        String messageId = objectMapper.readTree(response).path("id").asText();
        String attachmentId = objectMapper.readTree(response).path("attachment").path("id").asText();

        mvc.perform(get("/api/groups/{groupId}/messages", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.messages[0].type").value("FILE"))
                .andExpect(jsonPath("$.messages[0].attachment.fileName").value("报告.bin"));
        byte[] downloaded = mvc.perform(get("/api/groups/{groupId}/files/{attachmentId}", groupId, attachmentId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isOk())
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.content()
                        .contentType(MediaType.APPLICATION_OCTET_STREAM))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.header()
                        .string(HttpHeaders.CONTENT_DISPOSITION, org.hamcrest.Matchers.containsString("attachment")))
                .andReturn().getResponse().getContentAsByteArray();
        assertThat(downloaded).containsExactly(original);
        assertThat(Files.readAllBytes(FILE_STORAGE.resolve(attachmentId + ".bin"))).containsExactly(original);

        mvc.perform(get("/api/groups/{groupId}/files/requests/{uploadId}", groupId, uploadId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isOk()).andExpect(jsonPath("$.id").value(messageId));
        String retried = sendFile(groupId, token, uploadId, "报告.bin", "说明", original)
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        assertThat(objectMapper.readTree(retried).path("id").asText()).isEqualTo(messageId);
        mvc.perform(get("/api/groups/{groupId}/files/{attachmentId}", groupId, attachmentId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token).header(HttpHeaders.RANGE, "bytes=1-3"))
                .andExpect(status().isPartialContent());
        usage.flush();
        assertThat(jdbc.sql("SELECT uploaded_bytes FROM server_usage_daily").query(Long.class).single()).isEqualTo(7);
        assertThat(jdbc.sql("SELECT downloaded_bytes FROM server_usage_daily").query(Long.class).single()).isEqualTo(10);
        assertThat(jdbc.sql("SELECT active_accounts FROM server_usage_daily").query(Integer.class).single()).isEqualTo(1);
        assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE type = 'FILE'")
                .query(Long.class).single()).isEqualTo(1L);
    }

    @Test
    void shouldRejectOversizedAndUnauthorizedFileRequests() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);
        mvc.perform(post("/api/groups/{groupId}/files", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .header("X-Upload-Id", UUID.randomUUID())
                        .header("X-File-Name", encodeFileName("boundary.bin"))
                        .header("X-File-Size", String.valueOf(MAX_FILE_SIZE))
                        .contentType(MediaType.APPLICATION_OCTET_STREAM).content(new byte[0]))
                .andExpect(status().isBadRequest());
        assertThat(jdbc.sql("SELECT used_bytes + reserved_bytes FROM chat_file_storage_quota WHERE id = 1")
                .query(Long.class).single()).isZero();
        mvc.perform(post("/api/groups/{groupId}/files", groupId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .header("X-Upload-Id", UUID.randomUUID())
                        .header("X-File-Name", encodeFileName("large.bin"))
                        .header("X-File-Size", String.valueOf(MAX_FILE_SIZE + 1))
                        .contentType(MediaType.APPLICATION_OCTET_STREAM).content(new byte[0]))
                .andExpect(status().isPayloadTooLarge());
        assertThat(jdbc.sql("SELECT count(*) FROM chat_message").query(Long.class).single()).isZero();

        UUID uploadId = UUID.randomUUID();
        String response = sendFile(groupId, token, uploadId, "private.bin", "", new byte[] { 7 })
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        String attachmentId = objectMapper.readTree(response).path("attachment").path("id").asText();
        mvc.perform(get("/api/groups/{groupId}/files/{attachmentId}", groupId, attachmentId))
                .andExpect(status().isUnauthorized());
        String otherGroupId = createGroup(token);
        mvc.perform(get("/api/groups/{groupId}/files/{attachmentId}", otherGroupId, attachmentId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                .andExpect(status().isNotFound());
    }

    @Test
    void shouldNotExceedSharedStorageQuotaWhenTwoUploadsRace() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);
        long maxStorageBytes = MAX_FILE_STORAGE_SIZE;
        jdbc.sql("UPDATE chat_file_storage_quota SET used_bytes = :usedBytes WHERE id = 1")
                .param("usedBytes", maxStorageBytes - 1).update();
        CountDownLatch start = new CountDownLatch(1);
        ExecutorService executor = Executors.newFixedThreadPool(2);
        try {
            List<Future<Integer>> uploads = new ArrayList<>();
            for (int index = 0; index < 2; index++) {
                UUID uploadId = UUID.randomUUID();
                uploads.add(executor.submit(() -> {
                    await(start);
                    return sendFile(groupId, token, uploadId, "one.bin", "", new byte[] { 1 })
                            .andReturn().getResponse().getStatus();
                }));
            }
            start.countDown();
            assertThat(uploads.stream().map(future -> awaitResult(future)).toList())
                    .containsExactlyInAnyOrder(201, 507);
            assertThat(jdbc.sql("SELECT used_bytes FROM chat_file_storage_quota WHERE id = 1")
                    .query(Long.class).single()).isEqualTo(maxStorageBytes);
            assertThat(jdbc.sql("SELECT reserved_bytes FROM chat_file_storage_quota WHERE id = 1")
                    .query(Long.class).single()).isZero();
            assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE type = 'FILE'")
                    .query(Long.class).single()).isEqualTo(1L);
        } finally {
            executor.shutdownNow();
            assertThat(executor.awaitTermination(10, TimeUnit.SECONDS)).isTrue();
        }
    }

    @Test
    void shouldRollbackFileMessageQuotaSequenceAndDiskFileWhenMetadataWriteFails() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);
        jdbc.sql("CREATE FUNCTION chat_test_reject_file_attachment() RETURNS trigger LANGUAGE plpgsql AS $$ "
                + "BEGIN RAISE EXCEPTION 'forced file metadata failure'; END $$").update();
        jdbc.sql("CREATE TRIGGER chat_test_reject_file_attachment BEFORE INSERT ON chat_file_attachment "
                + "FOR EACH ROW EXECUTE FUNCTION chat_test_reject_file_attachment()").update();
        try {
            sendFile(groupId, token, UUID.randomUUID(), "failed.bin", "", new byte[] { 3, 4 })
                    .andExpect(status().is5xxServerError());
            assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE group_id = :groupId AND type = 'FILE'")
                    .param("groupId", UUID.fromString(groupId)).query(Long.class).single()).isZero();
            assertThat(jdbc.sql("SELECT next_message_sequence FROM chat_group WHERE id = :groupId")
                    .param("groupId", UUID.fromString(groupId)).query(Long.class).single()).isEqualTo(1L);
            assertThat(jdbc.sql("SELECT used_bytes + reserved_bytes FROM chat_file_storage_quota WHERE id = 1")
                    .query(Long.class).single()).isZero();
            assertThat(jdbc.sql("SELECT count(*) FROM chat_file_upload_reservation")
                    .query(Long.class).single()).isZero();
            try (var files = Files.list(FILE_STORAGE)) {
                assertThat(files.filter(path -> path.toString().endsWith(".bin")).toList()).isEmpty();
            }
        } finally {
            jdbc.sql("DROP TRIGGER chat_test_reject_file_attachment ON chat_file_attachment").update();
            jdbc.sql("DROP FUNCTION chat_test_reject_file_attachment()").update();
        }
    }

    @Test
    void shouldRollbackFileMessageQuotaSequenceAndDiskFileWhenMessageTextIsInvalid() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);

        sendFile(groupId, token, UUID.randomUUID(), "invalid-content.bin",
                "invalid" + Character.toString(1) + "text", new byte[] { 5, 6 })
                .andExpect(status().isBadRequest());

        assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE group_id = :groupId AND type = 'FILE'")
                .param("groupId", UUID.fromString(groupId)).query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT next_message_sequence FROM chat_group WHERE id = :groupId")
                .param("groupId", UUID.fromString(groupId)).query(Long.class).single()).isEqualTo(1L);
        assertThat(jdbc.sql("SELECT used_bytes + reserved_bytes FROM chat_file_storage_quota WHERE id = 1")
                .query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT count(*) FROM chat_file_upload_reservation")
                .query(Long.class).single()).isZero();
        try (var files = Files.list(FILE_STORAGE)) {
            assertThat(files.filter(path -> path.toString().endsWith(".bin")).toList()).isEmpty();
        }
    }

    @Test
    void shouldRecoverRecentPreviousProcessUploadsAndPreserveCommittedFiles() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        String groupId = createGroup(token);
        UUID reservationId = UUID.randomUUID();
        UUID orphanFileId = UUID.randomUUID();
        UUID previousProcessId = UUID.randomUUID();
        Path temporaryFile = FILE_STORAGE.resolve(".tmp").resolve(reservationId + ".part");
        Path orphanFile = FILE_STORAGE.resolve(orphanFileId + ".bin");
        Path unrelatedFile = FILE_STORAGE.resolve("keep-this.txt");
        String committedResponse = sendFile(groupId, token, UUID.randomUUID(), "committed.bin", "",
                new byte[] { 8, 9, 10 }).andExpect(status().isCreated()).andReturn()
                .getResponse().getContentAsString();
        UUID committedFileId = UUID.fromString(objectMapper.readTree(committedResponse)
                .path("attachment").path("id").asText());
        Path committedFile = FILE_STORAGE.resolve(committedFileId + ".bin");
        Files.createDirectories(temporaryFile.getParent());
        Files.write(temporaryFile, new byte[] { 1, 2 });
        Files.write(orphanFile, new byte[] { 3, 4 });
        Files.write(unrelatedFile, new byte[] { 4, 5 });
        List<Path> additionalOrphans = new ArrayList<>();
        for (int index = 0; index < 299; index++) {
            additionalOrphans.add(Files.write(FILE_STORAGE.resolve(UUID.randomUUID() + ".bin"), new byte[]{6}));
        }
        Instant crashedAt = Instant.now().minus(Duration.ofMinutes(5));
        Files.setLastModifiedTime(temporaryFile, FileTime.from(crashedAt));
        Files.setLastModifiedTime(orphanFile, FileTime.from(crashedAt));
        jdbc.sql("INSERT INTO chat_file_upload_reservation "
                        + "(id, group_id, byte_size, created_at, process_instance_id) "
                        + "VALUES (:id, :groupId, 2, :createdAt, :processInstanceId)")
                .param("id", reservationId).param("groupId", UUID.fromString(groupId))
                .param("createdAt", Timestamp.from(crashedAt)).param("processInstanceId", previousProcessId).update();
        jdbc.sql("UPDATE chat_file_storage_quota SET reserved_bytes = 2 WHERE id = 1").update();

        fileStorageCleanup.removeOrphanedFiles();

        assertThat(Files.exists(temporaryFile)).isFalse();
        assertThat(Files.exists(orphanFile)).isFalse();
        assertThat(additionalOrphans).allSatisfy(path -> assertThat(path).doesNotExist());
        assertThat(Files.exists(committedFile)).isTrue();
        assertThat(Files.exists(unrelatedFile)).isTrue();
        assertThat(jdbc.sql("SELECT count(*) FROM chat_file_upload_reservation")
                .query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT reserved_bytes FROM chat_file_storage_quota WHERE id = 1")
                .query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT used_bytes FROM chat_file_storage_quota WHERE id = 1")
                .query(Long.class).single()).isEqualTo(3L);
    }

    @Test
    void startupCleanupWaitsForUploadToCommitAfterItsFileHasMoved() throws Exception {
        String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
        UUID groupId = UUID.fromString(createGroup(token));
        UUID senderId = jdbc.sql("SELECT owner_user_id FROM chat_group WHERE id = :groupId")
                .param("groupId", groupId).query(UUID.class).single();
        UUID uploadId = UUID.randomUUID();
        UUID attachmentId = UUID.randomUUID();
        UUID messageId = UUID.randomUUID();
        Path temporaryFile = FILE_STORAGE.resolve(".tmp").resolve(uploadId + ".part");
        Path storedFile = FILE_STORAGE.resolve(attachmentId + ".bin");
        Files.createDirectories(temporaryFile.getParent());

        Lock uploadLock = fileStorageCoordinator.uploadLock();
        uploadLock.lock();
        ExecutorService executor = Executors.newSingleThreadExecutor();
        Future<?> cleanupTask;
        try {
            Files.write(temporaryFile, new byte[] { 1, 2 });
            jdbc.sql("INSERT INTO chat_file_upload_reservation "
                            + "(id, group_id, byte_size, created_at, process_instance_id) "
                            + "VALUES (:id, :groupId, 2, :createdAt, :processInstanceId)")
                    .param("id", uploadId).param("groupId", groupId)
                    .param("createdAt", Timestamp.from(Instant.now()))
                    .param("processInstanceId", fileStorageCoordinator.processInstanceId()).update();
            jdbc.sql("UPDATE chat_file_storage_quota SET reserved_bytes = 2 WHERE id = 1").update();

            CountDownLatch cleanupStarted = new CountDownLatch(1);
            cleanupTask = executor.submit(() -> {
                cleanupStarted.countDown();
                fileStorageCleanup.removeOrphanedFiles();
            });
            assertThat(cleanupStarted.await(5, TimeUnit.SECONDS)).isTrue();
            assertThatThrownBy(() -> cleanupTask.get(100, TimeUnit.MILLISECONDS))
                    .isInstanceOf(TimeoutException.class);

            Files.move(temporaryFile, storedFile);
            Long sequenceNumber = jdbc.sql("UPDATE chat_group SET next_message_sequence = "
                            + "next_message_sequence + 1 WHERE id = :groupId "
                            + "RETURNING next_message_sequence - 1")
                    .param("groupId", groupId).query(Long.class).single();
            jdbc.sql("INSERT INTO chat_message (id, group_id, sender_user_id, type, content, created_at, "
                            + "sequence_number) VALUES (:id, :groupId, :senderId, 'FILE', '', :createdAt, :sequence)")
                    .param("id", messageId).param("groupId", groupId).param("senderId", senderId)
                    .param("createdAt", Timestamp.from(Instant.now())).param("sequence", sequenceNumber).update();
            jdbc.sql("INSERT INTO chat_file_attachment (id, message_id, upload_id, file_name, byte_size) "
                            + "VALUES (:id, :messageId, :uploadId, 'in-flight.bin', 2)")
                    .param("id", attachmentId).param("messageId", messageId).param("uploadId", uploadId).update();
            fileQuotaService.complete(uploadId, 2);
        } finally {
            uploadLock.unlock();
            executor.shutdown();
            assertThat(executor.awaitTermination(5, TimeUnit.SECONDS)).isTrue();
        }
        cleanupTask.get(5, TimeUnit.SECONDS);

        assertThat(Files.exists(storedFile)).isTrue();
        assertThat(jdbc.sql("SELECT count(*) FROM chat_file_attachment WHERE id = :id")
                .param("id", attachmentId).query(Long.class).single()).isEqualTo(1L);
        assertThat(jdbc.sql("SELECT reserved_bytes FROM chat_file_storage_quota WHERE id = 1")
                .query(Long.class).single()).isZero();
    }

    @Test
    void shouldBackfillOldMessagesInCreatedAtAndIdOrderAndPreservePageBoundaries() throws Exception {
        String schema = "chat_migration_" + UUID.randomUUID().toString().replace("-", "");
        Flyway.configure().dataSource(POSTGRES.getJdbcUrl(), POSTGRES.getUsername(), POSTGRES.getPassword())
                .schemas(schema).defaultSchema(schema).target("4").load().migrate();
        String jdbcUrl = POSTGRES.getJdbcUrl();
        String schemaJdbcUrl = jdbcUrl + (jdbcUrl.contains("?") ? "&" : "?") + "currentSchema=" + schema;
        DataSource migrationDataSource = new DriverManagerDataSource(
                schemaJdbcUrl, POSTGRES.getUsername(), POSTGRES.getPassword());
        JdbcTemplate migrationJdbc = new JdbcTemplate(migrationDataSource);
        try {
            assertThat(migrationJdbc.queryForObject("SELECT current_schema()", String.class)).isEqualTo(schema);
            assertThat(migrationJdbc.queryForObject("SELECT version FROM flyway_schema_history "
                    + "WHERE success ORDER BY installed_rank DESC LIMIT 1", String.class)).isEqualTo("4");
            UUID senderId = UUID.randomUUID();
            UUID firstGroupId = UUID.randomUUID();
            UUID secondGroupId = UUID.randomUUID();
            migrationJdbc.update("INSERT INTO app_user (id, nickname, avatar, administrator, created_at) "
                    + "VALUES (?, 'Migration', '', FALSE, TIMESTAMPTZ '2026-01-01T00:00:00Z')", senderId);
            insertMigrationGroup(migrationJdbc, firstGroupId, senderId);
            insertMigrationGroup(migrationJdbc, secondGroupId, senderId);
            UUID first = UUID.fromString("00000000-0000-0000-0000-000000000001");
            UUID second = UUID.fromString("00000000-0000-0000-0000-000000000002");
            UUID third = UUID.fromString("00000000-0000-0000-0000-000000000003");
            insertOldMessage(migrationJdbc, first, firstGroupId, senderId, "2026-01-01T00:00:00Z");
            insertOldMessage(migrationJdbc, second, firstGroupId, senderId, "2026-01-01T00:00:00Z");
            insertOldMessage(migrationJdbc, third, firstGroupId, senderId, "2026-01-02T00:00:00Z");
            insertOldMessage(migrationJdbc, UUID.randomUUID(), secondGroupId, senderId, "2026-01-01T00:00:00Z");

            Flyway.configure().dataSource(POSTGRES.getJdbcUrl(), POSTGRES.getUsername(), POSTGRES.getPassword())
                    .schemas(schema).defaultSchema(schema).load().migrate();
            assertThat(migrationJdbc.queryForList("SELECT sequence_number FROM chat_message WHERE group_id = ? "
                    + "ORDER BY created_at, id", Long.class, firstGroupId)).containsExactly(1L, 2L, 3L);
            assertThat(migrationJdbc.queryForObject("SELECT next_message_sequence FROM chat_group WHERE id = ?",
                    Long.class, firstGroupId)).isEqualTo(4L);
            assertThat(migrationJdbc.queryForObject("SELECT next_message_sequence FROM chat_group WHERE id = ?",
                    Long.class, secondGroupId)).isEqualTo(2L);
            assertThat(org.assertj.core.api.Assertions.catchThrowable(() -> migrationJdbc.update(
                    "UPDATE chat_message SET sequence_number = NULL WHERE id = ?", first)))
                    .isInstanceOf(DataIntegrityViolationException.class);
            assertThat(migrationJdbc.queryForObject("SELECT read_sequence FROM group_member WHERE group_id = ?",
                    Long.class, firstGroupId)).isEqualTo(3);
            assertThat(migrationJdbc.queryForObject("SELECT notification_mode FROM group_member WHERE group_id = ?",
                    String.class, firstGroupId)).isEqualTo("ALL");
            assertThat(org.assertj.core.api.Assertions.catchThrowable(() -> migrationJdbc.update(
                    "INSERT INTO chat_message (id, group_id, sender_user_id, type, content, created_at, sequence_number) "
                            + "SELECT ?, group_id, sender_user_id, type, content, created_at, sequence_number "
                            + "FROM chat_message WHERE id = ?", UUID.randomUUID(), first)))
                    .isInstanceOf(DataIntegrityViolationException.class);

            String token = localAuth.register(new LocalRegistrationRequest("Owner", PASSWORD)).sessionToken();
            String groupId = createGroup(token);
            UUID liveGroupId = UUID.fromString(groupId);
            UUID liveSenderId = jdbc.sql("SELECT owner_user_id FROM chat_group WHERE id = :groupId")
                    .param("groupId", liveGroupId).query(UUID.class).single();
            List<UUID> ids = insertPagedMessages(liveGroupId, liveSenderId);
            mvc.perform(get("/api/groups/{groupId}/messages", groupId)
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.messages.length()").value(30))
                    .andExpect(jsonPath("$.messages[0].id").value(ids.get(2).toString()))
                    .andExpect(jsonPath("$.messages[29].id").value(ids.get(31).toString()))
                    .andExpect(jsonPath("$.hasMore").value(true));
            mvc.perform(get("/api/groups/{groupId}/messages", groupId)
                            .param("afterMessageId", ids.get(29).toString())
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.messages.length()").value(2))
                    .andExpect(jsonPath("$.messages[0].id").value(ids.get(30).toString()))
                    .andExpect(jsonPath("$.messages[1].id").value(ids.get(31).toString()))
                    .andExpect(jsonPath("$.hasMore").value(false));
            mvc.perform(get("/api/groups/{groupId}/messages", groupId)
                            .param("beforeMessageId", ids.get(3).toString())
                            .header(HttpHeaders.AUTHORIZATION, "Bearer " + token))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.messages.length()").value(3))
                    .andExpect(jsonPath("$.messages[0].id").value(ids.get(0).toString()))
                    .andExpect(jsonPath("$.messages[2].id").value(ids.get(2).toString()))
                    .andExpect(jsonPath("$.hasMore").value(false));
        } finally {
            migrationJdbc.execute("DROP SCHEMA " + schema + " CASCADE");
        }
    }

    private void insertSequencedMessage(Connection connection, UUID groupId, UUID senderId, UUID messageId,
                                        String createdAt) throws SQLException {
        long sequenceNumber;
        try (PreparedStatement statement = connection.prepareStatement("UPDATE chat_group "
                + "SET next_message_sequence = next_message_sequence + 1 WHERE id = ? "
                + "RETURNING next_message_sequence - 1")) {
            statement.setObject(1, groupId);
            try (ResultSet result = statement.executeQuery()) {
                result.next();
                sequenceNumber = result.getLong(1);
            }
        }
        try (PreparedStatement statement = connection.prepareStatement("INSERT INTO chat_message "
                + "(id, group_id, sender_user_id, type, content, created_at, sequence_number) "
                + "VALUES (?, ?, ?, 'TEXT', 'concurrent', ?::timestamptz, ?)")) {
            statement.setObject(1, messageId);
            statement.setObject(2, groupId);
            statement.setObject(3, senderId);
            statement.setString(4, createdAt);
            statement.setLong(5, sequenceNumber);
            statement.executeUpdate();
        }
    }

    private org.springframework.test.web.servlet.ResultActions sendFile(String groupId, String token, UUID uploadId,
                                                                        String fileName, String content, byte[] bytes)
            throws Exception {
        String encodedContent = java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString(content.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        return mvc.perform(post("/api/groups/{groupId}/files", groupId)
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                .header("X-Upload-Id", uploadId)
                .header("X-File-Name", encodeFileName(fileName))
                .header("X-File-Size", String.valueOf(bytes.length))
                .header("X-Message-Content", encodedContent)
                .contentType(MediaType.APPLICATION_OCTET_STREAM)
                .content(bytes));
    }

    private String encodeFileName(String fileName) {
        return java.util.Base64.getUrlEncoder().withoutPadding()
                .encodeToString(fileName.getBytes(java.nio.charset.StandardCharsets.UTF_8));
    }

    private int awaitResult(Future<Integer> future) {
        try {
            return future.get(10, TimeUnit.SECONDS);
        } catch (Exception exception) {
            throw new RuntimeException(exception);
        }
    }

    private void insertMigrationGroup(JdbcTemplate template, UUID groupId, UUID ownerId) {
        template.update("INSERT INTO chat_group (id, name, description, created_at, updated_at, owner_user_id) "
                + "VALUES (?, 'Migration', '', TIMESTAMPTZ '2026-01-01T00:00:00Z', "
                + "TIMESTAMPTZ '2026-01-01T00:00:00Z', ?)", groupId, ownerId);
    }

    private void insertOldMessage(JdbcTemplate template, UUID messageId, UUID groupId, UUID senderId,
                                  String createdAt) {
        template.update("INSERT INTO chat_message (id, group_id, sender_user_id, type, content, created_at) "
                + "VALUES (?, ?, ?, 'TEXT', 'old', ?::timestamptz)", messageId, groupId, senderId, createdAt);
    }

    private List<UUID> insertPagedMessages(UUID groupId, UUID senderId) {
        List<UUID> ids = new ArrayList<>();
        for (int sequenceNumber = 1; sequenceNumber <= 32; sequenceNumber++) {
            UUID messageId = UUID.randomUUID();
            ids.add(messageId);
            jdbc.sql("INSERT INTO chat_message (id, group_id, sender_user_id, type, content, created_at, sequence_number) "
                            + "VALUES (:id, :groupId, :senderId, 'TEXT', 'page', TIMESTAMPTZ '2026-01-01T00:00:00Z', :sequenceNumber)")
                    .param("id", messageId).param("groupId", groupId).param("senderId", senderId)
                    .param("sequenceNumber", sequenceNumber).update();
        }
        jdbc.sql("UPDATE chat_group SET next_message_sequence = 33 WHERE id = :groupId")
                .param("groupId", groupId).update();
        return ids;
    }

    private void await(CountDownLatch latch) throws InterruptedException {
        if (!latch.await(10, TimeUnit.SECONDS)) throw new IllegalStateException("Timed out waiting for transaction gate");
    }

    private void awaitDatabaseLock(int backendPid) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (System.nanoTime() < deadline) {
            Integer blockers = jdbc.sql("SELECT cardinality(pg_blocking_pids(:backendPid))")
                    .param("backendPid", backendPid).query(Integer.class).single();
            if (blockers > 0) return;
            Thread.sleep(25);
        }
        throw new IllegalStateException("Concurrent message write did not block on the group row");
    }

    @Test
    void shouldRevokePrivateAttachmentsAndReclaimFilesAfterDissolve() throws Exception {
        String ownerToken = localAuth.register(new LocalRegistrationRequest("FileOwner", PASSWORD)).sessionToken();
        String friendToken = localAuth.register(new LocalRegistrationRequest("FileFriend", PASSWORD)).sessionToken();
        String groupId = createGroup(ownerToken);
        byte[] bytes = "私密文件".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        String response = sendFile(groupId, ownerToken, UUID.randomUUID(), "private.txt", "", bytes)
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        String attachmentId = objectMapper.readTree(response).path("attachment").path("id").asText();
        mvc.perform(get("/api/groups/{id}/files/{attachment}", groupId, attachmentId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken)).andExpect(status().isNotFound());
        addFriend(groupId, ownerToken, friendToken);
        mvc.perform(get("/api/groups/{id}/files/{attachment}", groupId, attachmentId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken)).andExpect(status().isOk());
        mvc.perform(delete("/api/groups/{id}/members/{memberId}", groupId, authService.authenticate(friendToken).id())
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken)).andExpect(status().isNoContent());
        mvc.perform(get("/api/groups/{id}/files/{attachment}", groupId, attachmentId)
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + friendToken)).andExpect(status().isNotFound());
        mvc.perform(delete("/api/groups/{id}", groupId).header(HttpHeaders.AUTHORIZATION, "Bearer " + ownerToken))
                .andExpect(status().isNoContent());
        assertThat(Files.exists(FILE_STORAGE.resolve(attachmentId + ".bin"))).isFalse();
        assertThat(jdbc.sql("SELECT used_bytes FROM chat_file_storage_quota WHERE id = 1").query(Long.class).single()).isZero();
    }

    @Test
    void accountActivityReportsOnlyNewPeerMessagesInGroupsTheAccountCanRead() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("ChatNoticeOwner", PASSWORD)).sessionToken();
        String member = localAuth.register(new LocalRegistrationRequest("ChatNoticeMember", PASSWORD)).sessionToken();
        String groupId = createGroup(owner);
        String privateGroupId = createGroup(owner);
        addFriend(groupId, owner, member);
        String messages = "/api/groups/" + groupId + "/messages";
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .param("content", "打开客户端之前的消息")).andExpect(status().isCreated());
        UUID clientId = UUID.randomUUID();
        var initial = mvc.perform(post("/api/chat/activity").contentType(MediaType.APPLICATION_JSON)
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + member)
                .content(objectMapper.writeValueAsString(Map.of("clientId", clientId, "requestId", 1)))).andReturn();
        var baseline = objectMapper.readTree(mvc.perform(asyncDispatch(initial)).andExpect(status().isOk())
                .andExpect(jsonPath("$.length()").value(1)).andExpect(jsonPath("$[0].groupId").value(groupId))
                .andExpect(jsonPath("$[0].membershipId").doesNotExist())
                .andExpect(jsonPath("$[0].notifications.mode").value("PRIORITY"))
                .andExpect(jsonPath("$[0].newMessages").value(0)).andExpect(jsonPath("$[0].preview").doesNotExist())
                .andReturn().getResponse().getContentAsString());
        long cursor = baseline.get(0).path("cursor").asLong();
        var waiting = mvc.perform(post("/api/chat/activity").contentType(MediaType.APPLICATION_JSON)
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + member)
                .content(objectMapper.writeValueAsString(Map.of("clientId", clientId, "requestId", 2,
                        "includePreview", true, "cursors", Map.of(groupId, cursor)))))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers.request().asyncStarted()).andReturn();
        var sent = objectMapper.readTree(mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .param("content", "打开客户端之后的消息")).andExpect(status().isCreated()).andReturn().getResponse().getContentAsString());
        mvc.perform(asyncDispatch(waiting)).andExpect(status().isOk()).andExpect(jsonPath("$[0].newMessages").value(1))
                .andExpect(jsonPath("$[0].preview.messageId").value(sent.path("id").asText()))
                .andExpect(jsonPath("$[0].preview.type").value("TEXT"))
                .andExpect(jsonPath("$[0].preview.content").value("打开客户端之后的消息"));
        mvc.perform(delete(messages + "/" + sent.path("id").asText()).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isNoContent());
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + member)
                .param("content", "自己发的消息")).andExpect(status().isCreated());
        mvc.perform(multipart("/api/groups/" + privateGroupId + "/messages").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .param("content", "其他群的消息")).andExpect(status().isCreated());
        var caughtUp = mvc.perform(post("/api/chat/activity").contentType(MediaType.APPLICATION_JSON)
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + member)
                .content(objectMapper.writeValueAsString(Map.of("clientId", clientId, "requestId", 3,
                        "cursors", Map.of(groupId, cursor, privateGroupId, 0))))).andReturn();
        mvc.perform(asyncDispatch(caughtUp)).andExpect(status().isOk()).andExpect(jsonPath("$.length()").value(1))
                .andExpect(jsonPath("$[0].groupId").value(groupId)).andExpect(jsonPath("$[0].newMessages").value(0));
    }

    @Test
    void sessionRevokedWhileUploadingCannotPublishOrRetainStorage() throws Exception {
        String device = localAuth.register(new LocalRegistrationRequest("Uploader", PASSWORD)).sessionToken();
        String group = createGroup(device);
        var sender = authService.authenticate(device);
        var stream = new ByteArrayInputStream(new byte[]{1, 2, 3}) {
            @Override
            public int read(byte[] target) throws IOException {
                int count = super.read(target);
                if (count == -1) authService.logout(device);
                return count;
            }
        };
        assertThatThrownBy(() -> fileService.upload(UUID.fromString(group), sender, UUID.randomUUID(),
                encodeFileName("photo.bin"), "", 3, stream)).isInstanceOf(AuthException.class);
        assertThat(jdbc.sql("SELECT count(*) FROM chat_message").query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT reserved_bytes + used_bytes FROM chat_file_storage_quota WHERE id = 1")
                .query(Long.class).single()).isZero();
        try (var files = Files.walk(FILE_STORAGE)) {
            assertThat(files.filter(Files::isRegularFile)).isEmpty();
        }
    }

    @Test
    void mentionsRequireCurrentMembersAndOwnerAndSeenDoesNotSkipEarlierMessages() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("MentionHost", PASSWORD)).sessionToken();
        String reader = localAuth.register(new LocalRegistrationRequest("MentionReader", PASSWORD)).sessionToken();
        String mobile = localAuth.login(new LocalLoginRequest("MentionReader", PASSWORD)).sessionToken();
        String other = localAuth.register(new LocalRegistrationRequest("MentionPeer", PASSWORD)).sessionToken();
        String group = createGroup(owner);
        addFriend(group, owner, reader);
        var user = authService.authenticate(reader);
        String messages = "/api/groups/" + group + "/messages";
        String name = "@" + user.nickname();
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + reader)
                .param("content", "@所有人").param("mentionAll", "true")).andExpect(status().isForbidden());
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .param("content", "@" + authService.authenticate(other).nickname())
                .param("mentionUserIds", authService.authenticate(other).id().toString())).andExpect(status().isBadRequest());
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .param("content", "没有提及").param("mentionUserIds", user.id().toString())).andExpect(status().isBadRequest());
        addFriend(group, owner, other);
        String first = UUID.randomUUID().toString(), id = UUID.randomUUID().toString();
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .param("messageId", first).param("content", name + " 只是文本")).andExpect(status().isCreated());
        assertThat(unreadActivity(reader).has("priorityMessageId")).isFalse();
        for (int i = 0; i < 2; i++) {
            mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                    .param("messageId", id).param("content", name + " 来吗？").param("mentionUserIds", user.id().toString()))
                    .andExpect(status().isCreated());
        }
        var snapshot = unreadActivity(reader);
        assertThat(snapshot.path("priorityMessageId").asText()).isEqualTo(id);
        assertThat(snapshot.path("unreadCount").asInt()).isEqualTo(2);
        assertThat(unreadActivity(other).has("priorityMessageId")).isFalse();
        var waiting = waitForActivity(mobile, snapshot);
        var receipt = objectMapper.writeValueAsString(Map.of("groupId", group,
                "membershipId", snapshot.path("membershipId").asText(), "messageId", id));
        for (int i = 0; i < 2; i++) {
            mvc.perform(post("/api/chat/activity/priority-seen").contentType(MediaType.APPLICATION_JSON)
                    .header(HttpHeaders.AUTHORIZATION, "Bearer " + reader).content(receipt)).andExpect(status().isNoContent());
        }
        mvc.perform(asyncDispatch(waiting)).andExpect(status().isOk()).andExpect(jsonPath("$[0].priorityMessageId").doesNotExist())
                .andExpect(jsonPath("$[0].unreadCount").value(2)).andExpect(jsonPath("$[0].unreadMessageIds[0]").value(first));
        assertThat(unreadActivity(mobile).path("cursor").asLong()).isEqualTo(snapshot.path("cursor").asLong() + 1);
        assertThat(jdbc.sql("SELECT count(*) FROM chat_priority_seen").query(Long.class).single()).isOne();
        confirmRead(mobile, snapshot, id).andExpect(status().isNoContent());
        assertThat(jdbc.sql("SELECT count(*) FROM chat_priority_seen").query(Long.class).single()).isZero();
        assertThat(unreadActivity(reader).path("unreadCount").asInt()).isZero();
        String all = UUID.randomUUID().toString();
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .param("content", "@所有人 集合").param("messageId", all).param("mentionAll", "true")).andExpect(status().isCreated());
        assertThat(unreadActivity(reader).path("priorityMessageId").asText()).isEqualTo(all);
        assertThat(unreadActivity(other).path("priorityMessageId").asText()).isEqualTo(all);
        var edited = waitForActivity(reader, unreadActivity(reader));
        mvc.perform(multipart(messages + "/" + all + "/edit").header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .param("content", "集合").param("version", "0")).andExpect(status().isOk());
        mvc.perform(asyncDispatch(edited)).andExpect(status().isOk()).andExpect(jsonPath("$[0].priorityMessageId").doesNotExist());
    }

    @Test
    void offlineReplyAndMentionShareOneReminderAndRevocationBlocksLateReceipts() throws Exception {
        String host = localAuth.register(new LocalRegistrationRequest("MixedHost", PASSWORD)).sessionToken();
        String desktop = localAuth.register(new LocalRegistrationRequest("MixedReader", PASSWORD)).sessionToken();
        String phone = localAuth.login(new LocalLoginRequest("MixedReader", PASSWORD)).sessionToken();
        String group = createGroup(host);
        addFriend(group, host, desktop);
        String messages = "/api/groups/" + group + "/messages";
        var recipient = authService.authenticate(desktop);
        String original = UUID.randomUUID().toString(), reply = UUID.randomUUID().toString();
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + desktop)
                .param("messageId", original).param("content", "有人吗")).andExpect(status().isCreated());
        var offline = unreadActivity(phone);
        for (int i = 0; i < 32; i++) {
            mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + host)
                    .param("content", "离线消息" + i)).andExpect(status().isCreated());
        }
        for (int i = 0; i < 2; i++) {
            mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + host)
                    .param("messageId", reply).param("replyToMessageId", original)
                    .param("content", "@" + recipient.nickname() + " 在").param("mentionUserIds", recipient.id().toString()))
                    .andExpect(status().isCreated());
        }
        var recovered = objectMapper.readTree(mvc.perform(asyncDispatch(waitForActivity(phone, offline)))
                .andExpect(status().isOk()).andExpect(jsonPath("$[0].preview.messageId").value(reply))
                .andReturn().getResponse().getContentAsString()).get(0);
        assertThat(recovered.path("unreadCount").asInt()).isEqualTo(33);
        assertThat(recovered.path("unreadMessageIds").size()).isEqualTo(30);
        assertThat(recovered.path("priorityMessageId").asText()).isEqualTo(reply);
        assertThat(jdbc.sql("SELECT count(*) FROM chat_message WHERE id = :id")
                .param("id", UUID.fromString(reply)).query(Long.class).single()).isOne();

        var receipt = objectMapper.writeValueAsString(Map.of("groupId", group,
                "membershipId", recovered.path("membershipId").asText(), "messageId", reply));
        authService.logout(phone);
        setNotifications(phone, recovered, "MUTED").andExpect(status().isUnauthorized());
        mvc.perform(post("/api/chat/activity/priority-seen").contentType(MediaType.APPLICATION_JSON)
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + phone).content(receipt)).andExpect(status().isUnauthorized());
        assertThat(unreadActivity(desktop).path("priorityMessageId").asText()).isEqualTo(reply);
        mvc.perform(delete("/api/groups/{group}/members/{user}", group, recipient.id())
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + host)).andExpect(status().isNoContent());
        addFriend(group, host, desktop);
        mvc.perform(post("/api/chat/activity/priority-seen").contentType(MediaType.APPLICATION_JSON)
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + desktop).content(receipt)).andExpect(status().isConflict());
        var rejoined = unreadActivity(desktop);
        assertThat(rejoined.has("priorityMessageId")).isFalse();
        assertThat(rejoined.path("unreadCount").asInt()).isZero();
    }

    @Test
    void notificationSettingsFollowMembershipAndPrioritizeRepliesWithoutAdvancingReadPosition() throws Exception {
        String owner = localAuth.register(new LocalRegistrationRequest("NoticeHost", PASSWORD)).sessionToken();
        String desktop = localAuth.register(new LocalRegistrationRequest("NoticeReader", PASSWORD)).sessionToken();
        String mobile = localAuth.login(new LocalLoginRequest("NoticeReader", PASSWORD)).sessionToken();
        String group = createGroup(owner);
        addFriend(group, owner, desktop);
        String messages = "/api/groups/" + group + "/messages";
        var initial = unreadActivity(desktop);
        assertThat(initial.at("/notifications/mode").asText()).isEqualTo("PRIORITY");
        var waiting = waitForActivity(mobile, initial);
        setNotifications(desktop, initial, "MUTED").andExpect(status().isNoContent());
        mvc.perform(asyncDispatch(waiting)).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].notifications.mode").value("MUTED"))
                .andExpect(jsonPath("$[0].cursor").value(initial.get("cursor").asInt()));
        assertThat(unreadActivity(owner).at("/notifications/mode").asText()).isEqualTo("PRIORITY");
        setNotifications(owner, initial, "ALL").andExpect(status().isConflict());
        setNotifications(mobile, initial, "ALL").andExpect(status().isNoContent());
        assertThat(unreadActivity(desktop).at("/notifications/mode").asText()).isEqualTo("ALL");

        String original = UUID.randomUUID().toString();
        String reply = UUID.randomUUID().toString();
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + desktop)
                .param("messageId", original).param("content", "几点？")).andExpect(status().isCreated());
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .param("messageId", reply).param("replyToMessageId", original).param("content", "八点")).andExpect(status().isCreated());
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)
                .param("content", "后续普通消息")).andExpect(status().isCreated());
        mvc.perform(asyncDispatch(waitForActivity(mobile, initial))).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].unreadCount").value(2))
                .andExpect(jsonPath("$[0].priorityMessageId").value(reply))
                .andExpect(jsonPath("$[0].preview.messageId").value(reply));
        mvc.perform(delete(messages + "/" + reply).header(HttpHeaders.AUTHORIZATION, "Bearer " + owner))
                .andExpect(status().isNoContent());
        var afterDelete = unreadActivity(desktop);
        assertThat(afterDelete.has("priorityMessageId")).isFalse();
        assertThat(afterDelete.path("unreadCount").asLong()).isOne();
        mvc.perform(delete("/api/groups/{group}/members/{user}", group, authService.authenticate(mobile).id())
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + owner)).andExpect(status().isNoContent());
        addFriend(group, owner, mobile);
        setNotifications(desktop, initial, "MUTED").andExpect(status().isConflict());
        assertThat(unreadActivity(mobile).at("/notifications/mode").asText()).isEqualTo("PRIORITY");
    }

    private ResultActions setNotifications(String token, JsonNode snapshot, String mode) throws Exception {
        return mvc.perform(post("/api/chat/activity/notifications").contentType(MediaType.APPLICATION_JSON)
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                .content(objectMapper.writeValueAsString(Map.of("groupId", snapshot.path("groupId").asText(),
                        "membershipId", snapshot.at("/notifications/membershipId").asText(), "mode", mode))));
    }

    @Test
    void twoSessionsShareReadProgressAndStaleMembershipCannotConfirmAfterRejoining() throws Exception {
        String sender = localAuth.register(new LocalRegistrationRequest("Sender", PASSWORD)).sessionToken();
        String desktop = localAuth.register(new LocalRegistrationRequest("Reader", PASSWORD)).sessionToken();
        String mobile = localAuth.login(new LocalLoginRequest("Reader", PASSWORD)).sessionToken();
        String group = createGroup(sender);
        String messages = "/api/groups/" + group + "/messages";
        mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + sender)
                .param("content", "入群前的记录")).andExpect(status().isCreated());
        addFriend(group, sender, desktop);
        var beforeMessages = unreadActivity(mobile);
        List<String> ids = new ArrayList<>();
        for (int i = 0; i < 65; i++) {
            String id = UUID.randomUUID().toString();
            ids.add(id);
            mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + sender)
                    .param("messageId", id).param("content", "消息 " + i)).andExpect(status().isCreated());
        }
        var initial = unreadActivity(mobile);
        assertThat(initial.has("newMessages")).isFalse();
        assertThat(initial.has("preview")).isFalse();
        mvc.perform(asyncDispatch(waitForActivity(mobile, beforeMessages))).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].preview.messageId").value(ids.get(64)))
                .andExpect(jsonPath("$[0].preview.content").value("消息 64"));
        assertThat(initial.path("unreadCount").asLong()).isEqualTo(65);
        assertThat(initial.path("unreadMessageIds").size()).isEqualTo(30);
        assertThat(initial.path("unreadMessageIds").get(0).asText()).isEqualTo(ids.get(0));
        var deleted = waitForActivity(mobile, initial);
        mvc.perform(delete(messages + "/" + ids.get(3)).header(HttpHeaders.AUTHORIZATION, "Bearer " + sender))
                .andExpect(status().isNoContent());
        mvc.perform(asyncDispatch(deleted)).andExpect(status().isOk()).andExpect(jsonPath("$[0].unreadCount").value(64));

        var waiting = waitForActivity(mobile, unreadActivity(mobile));
        confirmRead(desktop, initial, ids.get(29)).andExpect(status().isNoContent());
        mvc.perform(asyncDispatch(waiting)).andExpect(status().isOk())
                .andExpect(jsonPath("$[0].unreadCount").value(35))
                .andExpect(jsonPath("$[0].unreadMessageIds[0]").value(ids.get(30)));
        confirmRead(mobile, initial, ids.get(5)).andExpect(status().isNoContent());
        confirmRead(mobile, initial, ids.get(3)).andExpect(status().isConflict());
        confirmRead(sender, initial, ids.get(64)).andExpect(status().isConflict());
        var ownId = UUID.randomUUID().toString();
        for (int i = 0; i < 2; i++) {
            mvc.perform(multipart(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + mobile)
                    .param("messageId", ownId).param("content", "丢失回执后重试")).andExpect(status().isCreated());
        }
        assertThat(unreadActivity(desktop).path("unreadCount").asLong()).isEqualTo(35);
        assertThat(unreadActivity(sender).path("unreadCount").asLong()).isOne();

        mvc.perform(delete("/api/groups/{group}/members/{user}", group, authService.authenticate(mobile).id())
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + sender)).andExpect(status().isNoContent());
        addFriend(group, sender, mobile);
        confirmRead(mobile, initial, ids.get(64)).andExpect(status().isConflict());
        var rejoined = unreadActivity(desktop);
        assertThat(rejoined.path("membershipId")).isNotEqualTo(initial.path("membershipId"));
        assertThat(rejoined.path("unreadCount").asLong()).isZero();
        var revoked = waitForActivity(mobile, rejoined);
        var page = objectMapper.readTree(mvc.perform(get(messages).header(HttpHeaders.AUTHORIZATION, "Bearer " + mobile))
                .andReturn().getResponse().getContentAsString()).path("messages");
        var detail = mvc.perform(get(messages).param("wait", "true")
                .param("clientId", UUID.randomUUID().toString()).param("requestId", "1")
                .param("afterMessageId", page.get(page.size() - 1).path("id").asText())
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + mobile)).andReturn();
        authService.logout(mobile);
        mvc.perform(asyncDispatch(revoked)).andExpect(status().isUnauthorized());
        mvc.perform(asyncDispatch(detail)).andExpect(status().isUnauthorized());
        assertThat(unreadActivity(desktop).path("unreadCount").asLong()).isZero();
    }

    private MvcResult waitForActivity(String token, JsonNode previous) throws Exception {
        Map<String, Object> request = new java.util.HashMap<>(Map.of("clientId", UUID.randomUUID(), "requestId", 1, "snapshot", true));
        if (previous != null) {
            request.put("includePreview", true);
            request.put("cursors", Map.of(previous.path("groupId").asText(), previous.path("cursor").asLong()));
        }
        return mvc.perform(post("/api/chat/activity").contentType(MediaType.APPLICATION_JSON)
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + token).content(objectMapper.writeValueAsString(request))).andReturn();
    }

    private JsonNode unreadActivity(String token) throws Exception {
        return objectMapper.readTree(mvc.perform(asyncDispatch(waitForActivity(token, null))).andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString()).get(0);
    }

    private ResultActions confirmRead(String token, JsonNode snapshot, String messageId) throws Exception {
        return mvc.perform(post("/api/chat/activity/read").contentType(MediaType.APPLICATION_JSON)
                .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                .content(objectMapper.writeValueAsString(Map.of("groupId", snapshot.path("groupId").asText(),
                        "membershipId", snapshot.path("membershipId").asText(), "messageId", messageId))));
    }

    private void addFriend(String groupId, String ownerToken, String friendToken) throws Exception {
        UUID friendId = authService.authenticate(friendToken).id();
        membership.join(groupId, friendId);
    }

    private String createGroup(String token) throws Exception {
        String response = mvc.perform(post("/api/groups")
                        .header(HttpHeaders.AUTHORIZATION, "Bearer " + token)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"name\":\"测试群组\"}"))
                .andExpect(status().isCreated()).andReturn().getResponse().getContentAsString();
        return objectMapper.readTree(response).get("id").asText();
    }
}
