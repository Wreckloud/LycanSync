package com.lycansync.api.auth.service;

import com.lycansync.api.auth.config.AccountAccessProperties;
import com.lycansync.api.auth.mapper.AuthMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.ApplicationRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.WebApplicationType;
import org.springframework.boot.actuate.autoconfigure.availability.AvailabilityHealthContributorAutoConfiguration;
import org.springframework.boot.actuate.autoconfigure.health.HealthEndpointAutoConfiguration;
import org.springframework.boot.actuate.health.Health;
import org.springframework.boot.actuate.health.HealthEndpoint;
import org.springframework.boot.actuate.health.HealthIndicator;
import org.springframework.boot.actuate.health.Status;
import org.springframework.boot.autoconfigure.ImportAutoConfiguration;
import org.springframework.boot.autoconfigure.availability.ApplicationAvailabilityAutoConfiguration;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import java.nio.file.Files;
import java.nio.file.Path;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * 正式部署入口与测试数据库隔离。
 * @author Wreckloud
 * @since 2026-10-10
 */
class AccountBootstrapTests {
    @TempDir Path directory;
    private final AccountAccessProperties settings = new AccountAccessProperties();
    private final AccessLinkService links = mock(AccessLinkService.class);
    private final AuthMapper users = mock(AuthMapper.class);

    @TestConfiguration(proxyBeanMethods = false)
    @ImportAutoConfiguration({ApplicationAvailabilityAutoConfiguration.class,
            AvailabilityHealthContributorAutoConfiguration.class, HealthEndpointAutoConfiguration.class})
    static class BootstrapHealth {
        @Bean
        HealthIndicator reachableDependency() {
            return () -> Health.up().build();
        }
    }

    @Test
    void shouldWaitForActivationBeforeReportingHealthy() throws Exception {
        Path file = directory.resolve("admin.txt");
        Files.writeString(file, "previous");
        settings.setPublicUrl("https://example.com");
        settings.setBootstrapFile(file.toString());
        String currentLink = "https://example.com/join#token=" + "a".repeat(43);
        when(links.activation()).thenReturn(new AccessLinkService.GeneratedLink(null, currentLink));
        var application = new SpringApplication(BootstrapHealth.class);
        application.setWebApplicationType(WebApplicationType.NONE);
        application.addInitializers(context -> context.getBeanFactory().registerSingleton("bootstrap",
                (ApplicationRunner) args -> {
                    assertThat(context.getBean(HealthEndpoint.class).health().getStatus()).isEqualTo(Status.OUT_OF_SERVICE);
                    new AccountBootstrap(settings, links, users).run(args);
                }));
        try (var context = application.run("--spring.main.banner-mode=off")) {
            assertThat(Files.readString(file).strip()).isEqualTo(currentLink);
            assertThat(context.getBean(HealthEndpoint.class).health().getStatus()).isEqualTo(Status.UP);
        }
    }

    @Test
    void shouldRejectRemovedPasswordLoginMode() {
        settings.setMode("test");
        assertThatThrownBy(() -> new AccountBootstrap(settings, links, users).run(null))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("只支持 invite");
        verifyNoInteractions(links, users);
    }

    @Test
    void shouldRejectTestDatabaseInFormalMode() {
        when(users.countLocalCredentials()).thenReturn(1L);
        assertThatThrownBy(() -> new AccountBootstrap(settings, links, users).run(null))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("独立数据库");
        verifyNoInteractions(links);
    }

    @Test
    void shouldNormalizeRootAddressAndWritePrivateActivationFile() throws Exception {
        settings.setPublicUrl("https://example.com/");
        settings.setBootstrapFile(directory.resolve("admin.txt").toString());
        when(links.activation()).thenReturn(new AccessLinkService.GeneratedLink(null, "https://example.com/join#token=" + "a".repeat(43)));
        new AccountBootstrap(settings, links, users).run(null);
        assertThat(settings.getPublicUrl()).isEqualTo("https://example.com");
        assertThat(Files.readString(directory.resolve("admin.txt"))).startsWith("https://example.com/join#token=");
        if (Files.getFileStore(directory).supportsFileAttributeView("posix")) {
            assertThat(Files.getPosixFilePermissions(directory.resolve("admin.txt")))
                    .isEqualTo(java.nio.file.attribute.PosixFilePermissions.fromString("rw-------"));
        }
    }

    @Test
    void shouldRejectNonHttpsOrPathBasedEntrypoint() {
        for (String url : new String[] {"http://example.com", "https://example.com/api", "https://user@example.com", "https://example.com#token=abc"}) {
            settings.setPublicUrl(url);
            assertThatThrownBy(() -> new AccountBootstrap(settings, links, users).run(null)).isInstanceOf(IllegalStateException.class);
        }
        verifyNoInteractions(links);
    }
}
