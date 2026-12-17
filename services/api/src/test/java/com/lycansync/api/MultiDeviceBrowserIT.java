package com.lycansync.api;

import com.github.dockerjava.api.model.Ports;
import com.lycansync.api.auth.dto.LocalRegistrationRequest;
import com.lycansync.api.auth.service.AuthSecrets;
import com.lycansync.api.auth.service.LocalAuthService;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * 仅显式启用时，在回环地址验证两个独立渲染端和第三个 API 会话的登录、聊天与撤销。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Testcontainers
@EnabledIfSystemProperty(named = "lycansync.test.browsers", matches = "true")
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "server.address=127.0.0.1", "server.shutdown=immediate", "lycansync.account.mode=invite", "lycansync.multi-device.enabled=true",
        "lycansync.account.public-url=https://synthetic.invalid"
})
@DirtiesContext(classMode = DirtiesContext.ClassMode.AFTER_CLASS)
class MultiDeviceBrowserIT {
    @Container
    private static final PostgreSQLContainer<?> POSTGRES = new PostgreSQLContainer<>("postgres:18.6-bookworm")
            .withCreateContainerCmdModifier(cmd -> cmd.getHostConfig().withPublishAllPorts(false)
                    .getPortBindings().getBindings().replaceAll((port, bindings) ->
                            new Ports.Binding[]{Ports.Binding.bindIp("127.0.0.1")}));

    @DynamicPropertySource
    static void database(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
        registry.add("spring.flyway.url", POSTGRES::getJdbcUrl);
        registry.add("spring.flyway.user", POSTGRES::getUsername);
        registry.add("spring.flyway.password", POSTGRES::getPassword);
    }

    @Test
    void runIsolatedBrowsers(@LocalServerPort int port, @Autowired LocalAuthService local) throws Exception {
        var observer = local.register(new LocalRegistrationRequest("Observer", AuthSecrets.generate()));
        var reader = local.register(new LocalRegistrationRequest("Reader", AuthSecrets.generate()));
        var report = Path.of("target/failsafe-reports/browser.log").toAbsolutePath();
        Files.createDirectories(report.getParent());
        var builder = new ProcessBuilder("node", "node_modules/@playwright/test/cli.js", "test",
                "tests/multi-device.spec.ts", "--trace=off", "--output=../../output/multi-device-07")
                .directory(Path.of("../../apps/web").toFile()).redirectErrorStream(true).redirectOutput(report.toFile());
        var env = builder.environment();
        env.put("WEB_PORT", System.getProperty("lycansync.test.web-port", "4497"));
        env.put("LYCANSYNC_API_URL", "http://127.0.0.1:" + port);
        env.put("TEST_READER", reader.sessionToken());
        env.put("TEST_OBSERVER", observer.sessionToken());
        var browser = builder.start();
        try {
            assertThat(browser.waitFor(150, TimeUnit.SECONDS)).isTrue();
            assertThat(browser.exitValue()).as("浏览器验收日志 %s", report).isZero();
        } finally {
            if (browser.isAlive()) {
                browser.descendants().forEach(ProcessHandle::destroy);
                browser.destroy();
            }
        }
    }
}
