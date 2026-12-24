package com.lycansync.api.auth.config;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.common.error.ApiErrorCode;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.dao.DataAccessException;
import org.springframework.http.HttpStatus;
import org.springframework.http.HttpStatusCode;
import org.springframework.http.ProblemDetail;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.authentication.AnonymousAuthenticationFilter;
import org.springframework.security.web.authentication.preauth.PreAuthenticatedAuthenticationToken;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * 无 Cookie 的 Bearer 会话边界与公开邀请入口。
 *
 * @author Wreckloud
 * @since 2026-09-06
 */
@Configuration(proxyBeanMethods = false)
@EnableScheduling
public class AuthConfiguration {

    @Value("${lycansync.account.trust-proxy:false}")
    private boolean trustProxy;

    @Bean
    SecurityFilterChain authSecurity(HttpSecurity http, AuthService service, ObjectMapper json) throws Exception {
        // 不接受浏览器自动附带的身份，所有业务请求显式携带 Bearer，故不依赖 Cookie CSRF 防护。
        http.csrf(csrf -> csrf.disable())
                .sessionManagement(session -> session.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .requestCache(cache -> cache.disable())
                .formLogin(form -> form.disable()).httpBasic(basic -> basic.disable())
                .authorizeHttpRequests(requests -> requests
                        .requestMatchers("/api/auth/devices/start", "/api/auth/devices/cancel", "/api/auth/devices/exchange").permitAll()
                        .requestMatchers("/api/auth/options", "/api/auth/access/preview", "/api/auth/access/redeem",
                                "/join", "/join.js", "/api/system/initialization", "/actuator/health", "/actuator/info",
                                "/v3/api-docs/**", "/swagger-ui/**", "/swagger-ui.html", "/error",
                                "/internal/rtc/access", "/internal/rtc/events").permitAll()
                        .requestMatchers("/", "/account", "/privacy", "/terms", "/qq/result", "/site.css", "/site.js", "/qq-login.png", "/site-icon.png",
                                "/api/auth/qq/start", "/api/auth/qq/authorize", "/api/auth/qq/callback", "/api/auth/qq/result",
                                "/api/auth/qq/exchange", "/api/auth/qq/android").permitAll()
                        // 浏览器升级请求无法附加 Bearer。只允许建立连接，首帧验证会话后才能订阅本群。
                        .requestMatchers(org.springframework.http.HttpMethod.GET, "/api/chat/stream").permitAll()
                        .requestMatchers("/api/**").authenticated()
                        .anyRequest().denyAll())
                .exceptionHandling(errors -> errors
                        .authenticationEntryPoint((request, response, exception) -> writeProblem(
                                json, response, 401, ApiErrorCode.AUTHENTICATION_REQUIRED, "请先登录"))
                        .accessDeniedHandler((request, response, exception) -> writeProblem(
                                json, response, 403, ApiErrorCode.ACCESS_DENIED, "没有访问权限")))
                .addFilterBefore(new OncePerRequestFilter() {
                    private final Map<String, long[]> attempts = new HashMap<>();

                    @Override
                    protected boolean shouldNotFilterAsyncDispatch() {
                        return false;
                    }

                    private synchronized boolean allowAttempt(String source, int limit) {
                        long now = System.nanoTime();
                        attempts.entrySet().removeIf(entry -> now - entry.getValue()[0] > 60_000_000_000L);
                        long[] counter = attempts.get(source);
                        if (counter == null) {
                            if (attempts.size() >= 4096) return false;
                            counter = new long[] {now, 0};
                            attempts.put(source, counter);
                        }
                        return ++counter[1] <= limit;
                    }

                    @Override
                    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                                    FilterChain chain) throws ServletException, IOException {
                        String path = request.getRequestURI();
                        // 此入口验证 LiveKit JWT，不是业务登录会话；网关在公网阻断 /internal 路径。
                        if ("/internal/rtc/access".equals(path) || "/internal/rtc/events".equals(path)) {
                            chain.doFilter(request, response);
                            return;
                        }
                        boolean loginAttempt = "/api/auth/access/preview".equals(path)
                                || "/api/auth/access/redeem".equals(path)
                                || path.startsWith("/api/auth/qq/")
                                || path.startsWith("/api/auth/devices/");
                        String source = trustProxy ? request.getHeader("X-Lycan-Client-IP") : null;
                        if (source == null || source.isBlank() || source.length() > 64) source = request.getRemoteAddr();
                        boolean pairing = path.equals("/api/auth/devices/start") || path.equals("/api/auth/devices/preview")
                                || path.equals("/api/auth/devices/approve");
                        String limitKey = pairing ? "pairing:" : "auth:";
                        if (loginAttempt && !allowAttempt(limitKey + source, pairing ? 12 : 60)) {
                            writeProblem(
                                    json, response, 429, ApiErrorCode.AUTH_RATE_LIMITED, "登录请求过于频繁，请一分钟后重试");
                            return;
                        }
                        String header = request.getHeader("Authorization");
                        if (header != null) {
                            try {
                                if (!header.startsWith("Bearer ")) throw new AuthException(
                                        HttpStatus.UNAUTHORIZED, ApiErrorCode.INVALID_AUTHORIZATION, "认证格式无效");
                                boolean measureRtcAuthentication = "/api/rtc/token".equals(path)
                                        && "POST".equals(request.getMethod());
                                long startedAt = measureRtcAuthentication ? System.nanoTime() : 0L;
                                AuthenticatedUser user = service.authenticate(header.substring("Bearer ".length()));
                                // 凭证控制器的计时从认证之后开始，单独记录已验证会话的校验耗时。
                                if (measureRtcAuthentication) {
                                    response.addHeader("Server-Timing", "auth;dur="
                                            + (System.nanoTime() - startedAt) / 1_000_000);
                                }
                                SecurityContextHolder.getContext().setAuthentication(
                                        new PreAuthenticatedAuthenticationToken(user, null, List.of()));
                            } catch (AuthException exception) {
                                writeProblem(json, response, exception.getStatus().value(),
                                        exception.getCode(), exception.getMessage());
                                return;
                            } catch (DataAccessException exception) {
                                writeProblem(
                                        json, response, 503, ApiErrorCode.AUTH_SERVICE_UNAVAILABLE, "认证服务暂时不可用");
                                return;
                            }
                        }
                        chain.doFilter(request, response);
                    }
                }, AnonymousAuthenticationFilter.class);
        return http.build();
    }

    private static void writeProblem(ObjectMapper json, HttpServletResponse response,
                                     int status, ApiErrorCode code, String message)
            throws IOException {
        response.setStatus(status);
        response.setContentType("application/problem+json");
        response.setCharacterEncoding("UTF-8");
        response.setHeader("Cache-Control", "no-store");
        ProblemDetail problem = ProblemDetail.forStatusAndDetail(HttpStatusCode.valueOf(status), message);
        problem.setProperty("code", code.name());
        json.writeValue(response.getOutputStream(), problem);
    }
}
