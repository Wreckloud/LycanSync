package com.lycansync.api.auth.service;

import com.lycansync.api.auth.event.SessionsRevokedEvent;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.mapper.AuthMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.common.error.ApiErrorCode;
import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.http.HttpStatus;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;

/**
 * 通用登录会话业务。
 *
 * @author Wreckloud
 * @since 2026-09-06
 */
@Service
@RequiredArgsConstructor
public class AuthService {

    private static final Duration SESSION_TTL = Duration.ofDays(30);
    private static final Duration RENEWAL_INTERVAL = Duration.ofHours(1);
    private final AuthMapper mapper;
    private final Clock systemClock;
    private final ApplicationEventPublisher events;

    @Value("${lycansync.multi-device.enabled:false}")
    private boolean multiDevice;

    public AuthenticatedUser authenticate(String token) {
        if (token == null || !token.matches("[A-Za-z0-9_-]{43}")) {
            throw new AuthException(HttpStatus.UNAUTHORIZED, ApiErrorCode.INVALID_SESSION, "请先登录");
        }
        String hash = AuthSecrets.hash(token);
        Instant now = Instant.now(systemClock);
        var user = mapper.findSessionUser(hash, now);
        if (user == null) {
            throw new AuthException(
                    HttpStatus.UNAUTHORIZED, ApiErrorCode.INVALID_SESSION, "登录已过期，请重新登录");
        }
        Instant expires = now.plus(SESSION_TTL);
        Instant renewBefore = expires.minus(RENEWAL_INTERVAL);
        // 长轮询返回时仍重新认证。只有超过续期间隔才请求更新，SQL 再排除并发续期。
        if (user.expiresAt().isBefore(renewBefore)) {
            mapper.extendSession(hash, now, renewBefore, expires);
        }
        return new AuthenticatedUser(user.id(), user.nickname(), user.administrator(), hash, user.restrictionReason(), user.downloadsBlocked());
    }

    @Transactional
    public void logout(String token) {
        String hash = AuthSecrets.hash(token);
        var user = mapper.findSessionUser(hash, Instant.now(systemClock));
        if (user != null && mapper.lockAccount(user.id()) != null && mapper.deleteSession(hash) > 0) {
            events.publishEvent(new SessionsRevokedEvent(user.id()));
        }
    }

    @Transactional
    public String issueSession(AuthUser user, String token) {
        return createSession(user, token, !multiDevice);
    }

    @Transactional
    public String recoverSession(AuthUser user, String token) {
        return createSession(user, token, true);
    }

    private String createSession(AuthUser user, String token, boolean replaceAll) {
        if (user == null || user.deletedAt() != null || mapper.lockAccount(user.id()) == null) {
            throw new AuthException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "账号已注销或被本服封禁");
        }
        boolean revoked = replaceAll && mapper.deleteUserSessions(user.id()) > 0;
        mapper.insertSession(AuthSecrets.hash(token), user.id(), Instant.now(systemClock).plus(SESSION_TTL));
        if (revoked) events.publishEvent(new SessionsRevokedEvent(user.id()));
        return token;
    }

    @Scheduled(fixedDelay = 3600000, initialDelay = 3600000)
    public void cleanExpiredCredentials() {
        Instant now = Instant.now(systemClock);
        mapper.deleteExpiredSessions(now);
    }
}
