package com.lycansync.api.rtc;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.github.dockerjava.api.command.CreateContainerCmd;
import com.github.dockerjava.api.model.ExposedPort;
import com.github.dockerjava.api.model.Ports;
import com.google.protobuf.InvalidProtocolBufferException;
import com.lycansync.api.auth.mapper.AuthMapper;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.rtc.dto.RtcTokenResponse;
import livekit.LivekitRtc;
import org.junit.jupiter.api.BeforeEach;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.ActiveProfiles;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.web.servlet.MockMvc;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.containers.wait.strategy.Wait;
import org.testcontainers.images.builder.Transferable;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;

/**
 * 旧协议和多设备协议共用的隔离数据库、网关与信令监听。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Testcontainers
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = "lycansync.account.public-url=https://synthetic.invalid")
@AutoConfigureMockMvc
@ActiveProfiles("rtc-local")
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
abstract class RtcApplicationFixture {

    static final String API_KEY = "local-test-key";
    static final String API_SECRET = "local-test-secret-at-least-32-characters";
    private static final int MEDIA_TCP = 49271;
    private static final int MEDIA_UDP = 49272;
    private static final boolean VOICE_BROWSER = Boolean.getBoolean("lycansync.test.voice-browser");

    private static void bindBrowserFixture(CreateContainerCmd cmd) {
        if (!VOICE_BROWSER) return;
        // 浏览器验收使用临时会话，不向局域网暴露测试数据库、信令和网关。
        var host = cmd.getHostConfig().withPublishAllPorts(false);
        host.getPortBindings().getBindings().replaceAll((port, bindings) ->
                new Ports.Binding[]{Ports.Binding.bindIp("127.0.0.1")});
    }

    @Container
    static final PostgreSQLContainer<?> POSTGRESQL =
            new PostgreSQLContainer<>("postgres:18.6-bookworm")
                    .withCreateContainerCmdModifier(RtcApplicationFixture::bindBrowserFixture)
                    .withDatabaseName("lycansync")
                    .withUsername("lycansync_test")
                    .withPassword("lycansync_test");

    @Container
    static final GenericContainer<?> LIVEKIT =
            // 隔离验收可显式复用已构建的部署镜像，不把不同版本重打成同一标签。
            new GenericContainer<>(System.getProperty("lycansync.test.livekit-image", "livekit/livekit-server:v1.13.6"))
                    .withExposedPorts(7880)
                    .withCreateContainerCmdModifier(cmd -> {
                        // 纯信令测试不发布媒体端口。合成浏览器的 ICE 端口须与容器端一致。
                        if (!VOICE_BROWSER) return;
                        bindBrowserFixture(cmd);
                        var ports = cmd.getHostConfig().getPortBindings();
                        ports.bind(ExposedPort.tcp(MEDIA_TCP), Ports.Binding.bindIpAndPort("127.0.0.1", MEDIA_TCP));
                        ports.bind(ExposedPort.udp(MEDIA_UDP), Ports.Binding.bindIpAndPort("127.0.0.1", MEDIA_UDP));
                    })
                    .withEnv("LIVEKIT_CONFIG", """
                            port: 7880
                            bind_addresses: ["0.0.0.0"]
                            rtc:
                              tcp_port: %d
                              udp_port: %d
                              use_external_ip: false
                              node_ip: 127.0.0.1
                            keys:
                              %s: %s
                            """.formatted(MEDIA_TCP, MEDIA_UDP, API_KEY, API_SECRET))
                    .waitingFor(Wait.forHttp("/").forStatusCode(200));

    @Autowired
    MockMvc mockMvc;

    @Autowired
    ObjectMapper objectMapper;

    @Autowired
    AuthMapper authMapper;

    String sessionToken;
    UUID userId;

    @LocalServerPort
    int apiPort;

    static GenericContainer<?> gateway;

    @org.junit.jupiter.api.AfterAll
    static void stopGateway() {
        if (gateway != null) gateway.stop();
        gateway = null;
    }

    String gatewayAddress() throws Exception {
        if (gateway == null) {
            org.testcontainers.Testcontainers.exposeHostPorts(apiPort, LIVEKIT.getMappedPort(7880));
            // 复用部署配置的路由与预检，仅在隔离测试内换成明文随机端口，不修改客户端 TLS。
            String config = Files.readString(Path.of("../../deploy/server/Caddyfile.lan"))
                    .replace("https://{$SERVER_DOMAIN}:8443", "http://:8443")
                    .replace("https://{$SERVER_DOMAIN}", "http://:80")
                    .replace("    tls internal", "")
                    .replace("api:18080", "host.testcontainers.internal:" + apiPort)
                    .replace("livekit:7990", "host.testcontainers.internal:" + LIVEKIT.getMappedPort(7880));
            gateway = new GenericContainer<>("caddy:2.10.2-alpine").withExposedPorts(80, 8443)
                    .withCreateContainerCmdModifier(RtcApplicationFixture::bindBrowserFixture)
                    .withEnv("SERVER_DOMAIN", "localhost")
                    .withCopyToContainer(Transferable.of(config), "/etc/caddy/Caddyfile")
                    .waitingFor(Wait.forListeningPorts(80, 8443));
            gateway.start();
        }
        return gateway.getHost() + ":" + gateway.getMappedPort(8443);
    }

    @BeforeEach
    void createAuthenticatedUser() {
        AuthUser user = new AuthUser(UUID.randomUUID(), "小狼", "", false, "", Instant.now());
        userId = user.id();
        authMapper.insertUser(user, Instant.now());
        sessionToken = AuthSecrets.generate();
        authMapper.insertSession(AuthSecrets.hash(sessionToken), user.id(), Instant.now().plusSeconds(600));
    }

    @DynamicPropertySource
    static void configureDependencies(DynamicPropertyRegistry registry) {
        // 使用独立数据库和随机映射端口，测试不会修改开发库或占用本地 LiveKit。
        registry.add("spring.datasource.url", POSTGRESQL::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRESQL::getUsername);
        registry.add("spring.datasource.password", POSTGRESQL::getPassword);
        registry.add("spring.flyway.url", POSTGRESQL::getJdbcUrl);
        registry.add("spring.flyway.user", POSTGRESQL::getUsername);
        registry.add("spring.flyway.password", POSTGRESQL::getPassword);
        registry.add("lycansync.rtc.server-url", () -> "ws://" + liveKitAddress());
        registry.add("lycansync.rtc.api-url", () -> "http://" + liveKitAddress());
        registry.add("lycansync.rtc.api-key", () -> API_KEY);
        registry.add("lycansync.rtc.api-secret", () -> API_SECRET);
    }

    static String liveKitAddress() {
        return LIVEKIT.getHost() + ":" + LIVEKIT.getMappedPort(7880);
    }

    WebSocket connect(String server, RtcTokenResponse credential, JoinResponseListener listener) throws Exception {
        return HttpClient.newHttpClient().newWebSocketBuilder()
                .header("Authorization", "Bearer " + credential.token())
                .buildAsync(URI.create(server + "/rtc?protocol=15&auto_subscribe=0"), listener)
                .get(10, TimeUnit.SECONDS);
    }

    static class JoinResponseListener implements WebSocket.Listener {

        final CompletableFuture<LivekitRtc.JoinResponse> joinResponse = new CompletableFuture<>();
        final CompletableFuture<Void> leftRoom = new CompletableFuture<>();
        final ByteArrayOutputStream fragments = new ByteArrayOutputStream();

        @Override
        public CompletionStage<?> onBinary(WebSocket webSocket, ByteBuffer payload, boolean last) {
            byte[] bytes = new byte[payload.remaining()];
            payload.get(bytes);
            fragments.writeBytes(bytes);
            if (last) {
                try {
                    LivekitRtc.SignalResponse response = LivekitRtc.SignalResponse.parseFrom(fragments.toByteArray());
                    if (response.hasJoin()) {
                        joinResponse.complete(response.getJoin());
                    }
                    if (response.hasLeave()) leftRoom.complete(null);
                } catch (InvalidProtocolBufferException exception) {
                    joinResponse.completeExceptionally(exception);
                }
                fragments.reset();
            }
            webSocket.request(1);
            return null;
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            joinResponse.completeExceptionally(error);
            leftRoom.completeExceptionally(error);
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
            leftRoom.complete(null);
            return null;
        }
    }
}
