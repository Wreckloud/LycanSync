package com.lycansync.api.auth.config;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.mapper.AuthMapper;
import com.lycansync.api.auth.mapper.AuthMapper.SessionUser;
import com.lycansync.api.auth.service.AuthService;
import jakarta.servlet.Filter;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Bean;
import org.springframework.boot.test.context.TestComponent;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Import;
import org.springframework.dao.TransientDataAccessResourceException;
import org.springframework.security.config.annotation.web.configuration.EnableWebSecurity;
import org.springframework.test.context.junit.jupiter.web.SpringJUnitWebConfig;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.WebApplicationContext;
import org.springframework.web.context.request.async.DeferredResult;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.reset;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.asyncDispatch;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.hamcrest.Matchers.containsString;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.request;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * 长轮询返回前仍复核会话，只有超过续期间隔时才发起更新。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@SpringJUnitWebConfig(SessionDispatchTests.WebFixture.class)
class SessionDispatchTests {
    private static final Instant NOW = Instant.parse("2026-12-08T08:00:00Z");
    private static final String AUTHORIZATION = "Bearer " + "Q".repeat(43);

    private static final Instant EXPIRES = NOW.plus(Duration.ofDays(30));
    private static final Instant RENEW_BEFORE = EXPIRES.minus(Duration.ofHours(1));
    private final UUID userId = UUID.randomUUID();

    @Autowired WebApplicationContext context;
    @Autowired AuthMapper mapper;
    private MockMvc mvc;

    @BeforeEach
    void setUp() {
        reset(mapper);
        when(mapper.findSessionUser(anyString(), eq(NOW)))
                .thenReturn(new SessionUser(userId, "测试成员", false, RENEW_BEFORE, null, false));
        mvc = MockMvcBuilders.webAppContextSetup(context)
                .addFilters(context.getBean("springSecurityFilterChain", Filter.class)).build();
    }

    @Test
    void shouldRecheckSessionWithoutRenewingAtExactBoundary() throws Exception {
        mvc.perform(asyncDispatch(startRequest())).andExpect(status().isOk());
        verify(mapper, times(2)).findSessionUser(anyString(), eq(NOW));
        verify(mapper, never()).extendSession(anyString(), eq(NOW), eq(RENEW_BEFORE), eq(EXPIRES));
    }

    @Test
    void shouldRenewOnceAndReadNewExpiryOnDispatch() throws Exception {
        when(mapper.findSessionUser(anyString(), eq(NOW)))
                .thenReturn(new SessionUser(userId, "测试成员", false, RENEW_BEFORE.minusSeconds(1), null, false))
                .thenReturn(new SessionUser(userId, "测试成员", false, EXPIRES, null, false));
        mvc.perform(asyncDispatch(startRequest())).andExpect(status().isOk());
        verify(mapper, times(2)).findSessionUser(anyString(), eq(NOW));
        verify(mapper).extendSession(anyString(), eq(NOW), eq(RENEW_BEFORE), eq(EXPIRES));
    }

    @Test
    void shouldRejectSessionRevokedDuringWait() throws Exception {
        MvcResult request = startRequest();
        when(mapper.findSessionUser(anyString(), eq(NOW))).thenReturn(null);
        mvc.perform(asyncDispatch(request)).andExpect(status().isUnauthorized());
    }

    private MvcResult startRequest() throws Exception {
        return mvc.perform(get("/api/audit/wait").header("Authorization", AUTHORIZATION))
                .andExpect(request().asyncStarted()).andReturn();
    }

    @Test
    void shouldReportDatabaseFailureWhenRenewalIsDue() throws Exception {
        when(mapper.findSessionUser(anyString(), eq(NOW)))
                .thenReturn(new SessionUser(userId, "测试成员", false, RENEW_BEFORE.minusSeconds(1), null, false));
        when(mapper.extendSession(anyString(), eq(NOW), eq(RENEW_BEFORE), eq(EXPIRES)))
                .thenThrow(new TransientDataAccessResourceException("test"));
        mvc.perform(get("/api/audit/wait").header("Authorization", AUTHORIZATION))
                .andExpect(status().isServiceUnavailable())
                .andExpect(content().string(containsString("AUTH_SERVICE_UNAVAILABLE")));
    }

    @TestConfiguration
    @EnableWebMvc
    @EnableWebSecurity
    @Import(AuthConfiguration.class)
    static class WebFixture {
        @Bean AuthMapper authMapper() { return mock(AuthMapper.class); }
        @Bean AuthService authService(AuthMapper mapper) {
            return new AuthService(mapper, Clock.fixed(NOW, ZoneOffset.UTC), event -> { });
        }
        @Bean ObjectMapper objectMapper() { return new ObjectMapper(); }
        @Bean WaitFixture waitFixture() { return new WaitFixture(); }
    }

    @TestComponent
    @RestController
    static class WaitFixture {
        @GetMapping("/api/audit/wait")
        DeferredResult<String> await() {
            DeferredResult<String> result = new DeferredResult<>();
            result.setResult("ok");
            return result;
        }
    }
}
