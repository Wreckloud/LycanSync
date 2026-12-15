package com.lycansync.api.rtc;

import com.lycansync.api.auth.mapper.DeviceMapper;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.auth.service.AuthSecrets;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.context.TestPropertySource;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 显式启用的三端合成媒体验收。运行条件与命令见 apps/web/tests/voice-session-media.mjs。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@EnabledIfSystemProperty(named = "lycansync.test.voice-browser", matches = "true")
@TestPropertySource(properties = {"lycansync.multi-device.enabled=true", "server.address=127.0.0.1",
        "server.shutdown=immediate"})
class VoiceSessionBrowserIT extends RtcApplicationFixture {

    @Test
    void reconnectAndSwitchWithObserver(@Autowired DeviceMapper devices) throws Exception {
        var second = AuthSecrets.generate();
        authMapper.insertSession(AuthSecrets.hash(second), userId, Instant.now().plusSeconds(600));
        devices.nameDevice(AuthSecrets.hash(second), "手机");
        devices.nameDevice(AuthSecrets.hash(sessionToken), "电脑");
        var friend = new AuthUser(UUID.randomUUID(), "群友", "", false, "", Instant.now());
        authMapper.insertUser(friend, Instant.now());
        var observer = AuthSecrets.generate();
        authMapper.insertSession(AuthSecrets.hash(observer), friend.id(), Instant.now().plusSeconds(600));
        var response = mockMvc.perform(post("/api/groups").header("Authorization", "Bearer " + sessionToken)
                        .contentType("application/json").content("{\"name\":\"同行\"}"))
                .andExpect(status().isCreated()).andReturn().getResponse();
        var group = objectMapper.readTree(response.getContentAsString()).path("id").asText();
        mockMvc.perform(post("/api/groups/{id}/members", group).header("Authorization", "Bearer " + sessionToken)
                        .contentType("application/json").content("{\"userId\":\"" + friend.id() + "\"}"))
                .andExpect(status().isOk());
        mockMvc.perform(post("/api/groups").header("Authorization", "Bearer " + sessionToken)
                        .contentType("application/json").content("{\"name\":\"远足\"}"))
                .andExpect(status().isCreated());

        Path report = Path.of("target/failsafe-reports/voice-browser.log").toAbsolutePath();
        Files.createDirectories(report.getParent());
        var builder = new ProcessBuilder("node", "tests/voice-session-media.mjs")
                .directory(Path.of("../../apps/web").toFile()).redirectErrorStream(true).redirectOutput(report.toFile());
        var env = builder.environment();
        env.put("LYCANSYNC_API_URL", "http://127.0.0.1:" + apiPort);
        env.put("RTC_GATEWAY", gatewayAddress());
        env.put("RTC_FIRST", sessionToken);
        env.put("RTC_SECOND", second);
        env.put("RTC_OBSERVER", observer);
        var process = builder.start();
        try {
            assertThat(process.waitFor(120, TimeUnit.SECONDS)).as("合成媒体超时，日志 %s", report).isTrue();
            assertThat(process.exitValue()).as("合成媒体日志 %s", report).isZero();
        } finally {
            if (process.isAlive()) {
                process.descendants().forEach(ProcessHandle::destroy);
                process.destroy();
            }
        }
    }
}
