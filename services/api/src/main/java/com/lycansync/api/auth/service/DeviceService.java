package com.lycansync.api.auth.service;

import com.lycansync.api.auth.config.AccountAccessProperties;
import com.lycansync.api.auth.dto.LoginResponse;
import com.lycansync.api.auth.event.SessionsRevokedEvent;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.mapper.AccessLinkMapper;
import com.lycansync.api.auth.mapper.AuthMapper;
import com.lycansync.api.auth.mapper.DeviceMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.common.error.ApiErrorCode;
import lombok.RequiredArgsConstructor;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.HttpStatus;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.security.SecureRandom;
import java.time.Clock;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

/**
 * 本人查看、撤销设备，或核对新设备发起的短时配对。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
@Service
@RequiredArgsConstructor
public class DeviceService {
    private static final SecureRandom RANDOM = new SecureRandom();
    private final DeviceMapper devices;
    private final AuthMapper users;
    private final AuthService sessions;
    private final AccessLinkMapper links;
    private final AccountLifecycleService accounts;
    private final AccountAccessProperties settings;
    private final ApplicationEventPublisher events;
    private final Clock clock;

    @Value("${lycansync.multi-device.enabled:false}")
    private boolean enabled;

    public record Request(String serverName, String code, String checkCode, String proof, Instant expiresAt) { }
    public record Preview(String serverName, String nickname, boolean owner, DeviceMapper.Pairing pairing) { }

    public List<DeviceMapper.Device> list(AuthenticatedUser user) {
        requireEnabled();
        var result = devices.devices(user.id(), user.sessionHash(), clock.instant());
        if (result.isEmpty() || !result.get(0).current()) throw expired();
        return result;
    }

    @Transactional
    public void revoke(AuthenticatedUser user, UUID id) {
        requireCurrent(user);
        if (id == null) devices.cancelApprovals(user.id());
        int removed = devices.revoke(user.id(), user.sessionHash(), id);
        if (removed == 0 && id != null) throw invalid("设备已退出或无法移除，请重新打开登录设备。");
        if (removed > 0) events.publishEvent(new SessionsRevokedEvent(user.id()));
    }

    public Request start(String deviceName) {
        requireEnabled();
        if (deviceName.isBlank() || deviceName.codePoints().anyMatch(Character::isISOControl)) {
            throw invalid("请填写有效的设备名称。");
        }
        String proof = AuthSecrets.generate();
        String code = String.format(Locale.ROOT, "%08d", RANDOM.nextInt(100_000_000));
        String checkCode = String.format(Locale.ROOT, "%04d", RANDOM.nextInt(10_000));
        var pair = new DeviceMapper.Pairing(UUID.randomUUID(), deviceName.strip(), checkCode, clock.instant().plusSeconds(180));
        if (devices.insert(pair, code, AuthSecrets.hash(proof)) == 0) throw invalid("未生成配对码，请重试。");
        return new Request(settings.getServerName(), code, checkCode, proof, pair.expiresAt());
    }

    public Preview preview(AuthenticatedUser user, String code) {
        requireEnabled();
        var pair = devices.preview(code, clock.instant());
        if (pair == null) throw invalid("配对码无效、已使用或已过期，请在新设备重新申请。");
        return new Preview(settings.getServerName(), user.nickname(), user.administrator(), pair);
    }

    @Transactional
    public void approve(AuthenticatedUser user, UUID id, String password) {
        requireEnabled();
        // 与转让、找回使用相同的锁顺序，防止核对期间账号升级为服主。
        if (!Boolean.TRUE.equals(links.lockInitialization())) throw invalid("服务器尚未激活。");
        var current = requireCurrent(user);
        if (current.administrator() != user.administrator()) throw invalid("账号身份已变化，请重新核对。");
        if (current.administrator()) accounts.verifyTransferPassword(user, password);
        if (devices.approve(id, user.sessionHash(), current.administrator(), clock.instant()) != 1) {
            throw invalid("申请已取消、已确认或已过期，请在新设备重新申请。");
        }
    }

    @Transactional
    public LoginResponse exchange(String proof) {
        requireEnabled();
        String hash = AuthSecrets.hash(proof);
        // 与退出其他设备一致，先锁账号再锁配对。等待期间审批或原会话可能已撤销。
        String account = devices.approvalAccount(hash);
        if (account == null || users.lockAccount(UUID.fromString(account)) == null) {
            throw invalid("尚未确认或配对已失效，请在原设备检查。");
        }
        var pair = devices.lockApproval(hash, clock.instant());
        if (pair == null) throw invalid("配对已过期或原设备已退出，请重新配对。");
        var user = users.findUserProfile(pair.userId());
        if (user.administrator() != pair.owner()) throw invalid("账号身份已变化，请重新配对。");
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(
                HexFormat.of().parseHex(AuthSecrets.hash("pair:" + proof)));
        if (pair.consumed()) {
            // 首次回执丢失时，仅允许原申请端取回仍有效的同一次签发。
            if (users.findSessionUser(AuthSecrets.hash(token), clock.instant()) == null) throw invalid("设备已退出，请重新配对。");
        } else {
            sessions.issueSession(user, token);
            devices.nameDevice(AuthSecrets.hash(token), pair.deviceName());
            devices.consume(hash);
        }
        return new LoginResponse(token, user);
    }

    public void cancel(String proof) {
        requireEnabled();
        if (devices.cancel(AuthSecrets.hash(proof)) == 0) throw invalid("配对已结束，请在登录设备中核对结果。");
    }

    @Scheduled(fixedDelay = 180000, initialDelay = 180000)
    public void cleanExpired() {
        devices.deleteExpired(clock.instant());
    }

    private AuthMapper.SessionUser requireCurrent(AuthenticatedUser user) {
        requireEnabled();
        if (users.lockAccount(user.id()) == null) throw expired();
        var current = users.findSessionUser(user.sessionHash(), clock.instant());
        if (current == null || !current.id().equals(user.id())) throw expired();
        return current;
    }

    private void requireEnabled() {
        if (!enabled) throw invalid("服务器尚未开放多设备登录。");
    }

    private AuthException expired() {
        return new AuthException(HttpStatus.UNAUTHORIZED, ApiErrorCode.INVALID_SESSION, "登录已失效，请重新登录。");
    }

    private AuthException invalid(String message) {
        return new AuthException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST, message);
    }
}
