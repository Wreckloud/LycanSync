package com.lycansync.api.auth.service;

import com.lycansync.api.auth.model.QqConfiguration;
import com.lycansync.api.auth.dto.QqLoginResponse;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.mapper.AccessLinkMapper;
import com.lycansync.api.auth.mapper.AuthMapper;
import com.lycansync.api.auth.mapper.QqIdentityMapper;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.model.AuthUser;
import com.lycansync.api.common.error.ApiErrorCode;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import java.security.MessageDigest;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;

/**
 * 浏览器授权任务经确认后登录或绑定，手机 QQ 仅登录已有绑定。
 *
 * @author Wreckloud
 * @since 2026-11-03
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class QqLoginService {
    private static final int MAX_PENDING = 128;
    private final QqConfigurationService settings;
    private final QqIdentityClient client;
    private final QqIdentityMapper identities;
    private final AuthMapper users;
    private final AccessLinkMapper access;
    private final AuthService sessions;
    private final TransactionTemplate transactions;
    private final Clock systemClock;
    private final AccessLinkService invitations;
    private final Map<String, Pending> pending = new LinkedHashMap<>();

    public record Start(String request, String authorizationUrl) { }
    public record Authorization(String url, String browserProof) { }
    public record Result(boolean ready, boolean desktop, String purpose, String nickname, String avatar, String error) { }
    public record Binding(boolean bound, String nickname, String revision) { }

    private static final class Pending {
        final QqConfiguration configuration;
        final long revision;
        final String challenge;
        final boolean desktop;
        final AuthenticatedUser bindingUser;
        final Instant expires;
        final String invitationHash;
        String browserHash;
        volatile String status = "PENDING";
        String error = "";
        QqIdentityClient.Identity identity;
        UUID resultUser;
        boolean newAccount;
        Instant completed;

        Pending(QqConfiguration configuration, long revision, String challenge, boolean desktop, AuthenticatedUser bindingUser,
                Instant expires, String invitationHash) {
            this.configuration = configuration;
            this.revision = revision;
            this.challenge = challenge;
            this.desktop = desktop;
            this.bindingUser = bindingUser;
            this.expires = expires;
            this.invitationHash = invitationHash;
        }
    }

    public QqLoginResponse androidLogin(String accessToken, AuthenticatedUser currentUser) {
        if (currentUser != null) throw invalid("请先退出当前账号，再登录其他账号");
        QqConfiguration website = requireEnabled();
        String appId = settings.androidAppId(website);
        if (appId.isEmpty()) throw new AuthException(HttpStatus.SERVICE_UNAVAILABLE,
                ApiErrorCode.AUTH_SERVICE_UNAVAILABLE, "此服务器尚未开启手机 QQ 授权，请使用网页登录");
        String unionId = client.androidUnionId(accessToken, appId);
        // 腾讯请求不占用事务。与解绑共用锁，授权期间已解除的绑定不能再换取会话。
        return transactions.execute(status -> {
            requireInitialized();
            requireCurrentConfiguration(website);
            String userId = identities.findLinkedUserId(website.appId(), unionId);
            if (userId == null) throw new AuthException(HttpStatus.CONFLICT, ApiErrorCode.QQ_WEBSITE_LOGIN_REQUIRED,
                    "还没有匹配到已绑定的账号，请先用同一个 QQ 完成一次网页登录");
            AuthUser user = users.findUserProfile(UUID.fromString(userId));
            if (user == null) throw invalid("关联账号已不存在，请联系服主");
            return new QqLoginResponse(sessions.issueSession(user, AuthSecrets.generate()), user, false);
        });
    }

    public Start start(String challenge, boolean desktop, boolean binding, AuthenticatedUser user) {
        return start(challenge, desktop, binding, user, null);
    }

    public Start start(String challenge, boolean desktop, boolean binding, AuthenticatedUser user, String inviteToken) {
        long revision = settings.revision();
        QqConfiguration configuration = requireEnabled();
        if (challenge == null || !challenge.matches("[a-f0-9]{64}")) throw invalid("登录请求无效");
        if (binding && (user == null || user.sessionHash() == null)) throw invalid("请先登录原账号再绑定 QQ");
        if (!binding && user != null) throw invalid("请先退出当前账号，再登录其他账号");
        if (binding && inviteToken != null) throw invalid("绑定 QQ 不使用邀请链接");
        if (!binding) return startPending(configuration, revision, challenge, desktop, null,
                inviteToken == null ? null : invitations.registrationInviteHash(inviteToken));
        return transactions.execute(status -> {
            requireInitialized();
            requireCurrentSession(user);
            if (identities.findBinding(user.id()) != null) throw invalid("请先解除现有 QQ 绑定");
            return startPending(configuration, revision, challenge, desktop, user, null);
        });
    }

    private synchronized Start startPending(QqConfiguration configuration, long revision, String challenge, boolean desktop,
                                            AuthenticatedUser user, String invitationHash) {
        Instant current = now();
        pending.values().removeIf(flow -> !flow.expires.isAfter(current));
        // 浏览器仍需读取取消原因。只有满员时才让最早的失败记录腾出位置。
        if (pending.size() >= MAX_PENDING) {
            var flows = pending.values().iterator();
            while (flows.hasNext()) {
                if ("FAILED".equals(flows.next().status)) {
                    flows.remove();
                    break;
                }
            }
        }
        if (pending.size() >= MAX_PENDING) throw new AuthException(HttpStatus.TOO_MANY_REQUESTS,
                ApiErrorCode.AUTH_RATE_LIMITED, "登录请求较多，请稍后再试");
        String request = AuthSecrets.generate();
        pending.put(AuthSecrets.hash(request), new Pending(configuration, revision, challenge, desktop, user,
                current.plus(Duration.ofMinutes(10)), invitationHash));
        return new Start(request, configuration.publicUrl() + "/api/auth/qq/authorize?request=" + request);
    }

    public Authorization authorize(String request, String browserProof) {
        Pending flow = find(request);
        synchronized (flow) {
            if (!"PENDING".equals(flow.status)) throw invalid("此次授权已处理，请重新发起登录");
            if (flow.browserHash == null) {
                browserProof = AuthSecrets.generate();
                flow.browserHash = AuthSecrets.hash(browserProof);
            } else if (!matches(browserProof, flow.browserHash)) throw invalid("请在发起授权的浏览器中继续");
            String url = "https://graph.qq.com/oauth2.0/authorize?response_type=code&scope=get_user_info&client_id="
                    + QqIdentityClient.encode(flow.configuration.appId()) + "&redirect_uri="
                    + QqIdentityClient.encode(flow.configuration.callbackUrl()) + "&state=" + request;
            return new Authorization(url, browserProof);
        }
    }

    public void callback(String request, String proof, String code, String error) {
        Pending flow = find(request);
        synchronized (flow) {
            requireBrowser(flow, proof);
            if (!"PENDING".equals(flow.status)) throw invalid("此次授权已处理，请重新发起登录");
            if (error != null || code == null || !code.matches("[A-Za-z0-9_-]{4,1024}")) {
                flow.status = "FAILED";
                flow.error = "QQ 授权已取消或未完成，请重新登录";
                return;
            }
            flow.status = "EXCHANGING";
        }
        // 仅记录真实的身份交换。取消、后续邀请和绑定结果与 QQ 接入状态无关。
        try {
            QqIdentityClient.Identity identity = client.exchange(code, flow.configuration);
            settings.recordAuthorization(flow.revision, true, now());
            synchronized (flow) { flow.identity = identity; flow.status = "READY"; }
        } catch (AuthException exception) {
            // 本机没有空闲验证名额时尚未向 QQ 发起请求。
            if (exception.getCode() != ApiErrorCode.AUTH_RATE_LIMITED) {
                settings.recordAuthorization(flow.revision, false, now());
            }
            synchronized (flow) { flow.status = "FAILED"; flow.error = exception.getMessage(); }
        } catch (RuntimeException exception) {
            settings.recordAuthorization(flow.revision, false, now());
            log.error("QQ 身份验证异常，类型 {}", exception.getClass().getSimpleName());
            synchronized (flow) { flow.status = "FAILED"; flow.error = "无法完成 QQ 身份验证，请重新授权"; }
        }
    }

    public Result result(String request, String proof) {
        Pending flow = find(request);
        synchronized (flow) {
            requireBrowser(flow, proof);
            return new Result("READY".equals(flow.status), flow.desktop, flow.bindingUser == null ? "LOGIN" : "BIND",
                    flow.identity == null ? "" : flow.identity.nickname(), flow.identity == null ? "" : flow.identity.avatar(), flow.error);
        }
    }

    public QqLoginResponse exchange(String request, String verifier) {
        Pending flow = verified(request, verifier);
        synchronized (flow) {
            if (flow.bindingUser != null) throw invalid("绑定请求不能用于登录");
            String token = java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(
                    java.util.HexFormat.of().parseHex(AuthSecrets.hash(request + ":" + verifier)));
            if (flow.completed != null) {
                var active = users.findSessionUser(AuthSecrets.hash(token), now());
                if (flow.completed.plusSeconds(120).isBefore(now()) || active == null || !active.id().equals(flow.resultUser)) {
                    throw invalid("此次登录已经结束，请重新授权");
                }
                return new QqLoginResponse(token, users.findUserProfile(flow.resultUser), flow.newAccount);
            }
            requireReady(flow);
            QqLoginResponse response = transactions.execute(status -> {
                requireInitialized();
                requireCurrentConfiguration(flow.configuration);
                UUID userId = confirmWebsiteIdentity(flow);
                AuthUser user;
                if (userId == null) {
                    var invitation = invitations.requireRegistrationInvite(flow.invitationHash);
                    String nickname = flow.identity.nickname();
                    int end = 0;
                    int width = 0;
                    // 只裁短新账号的应用昵称；QQ 绑定资料仍保留完整原名。
                    while (end < nickname.length()) {
                        int codePoint = nickname.codePointAt(end);
                        width += codePoint <= 0x7f ? 1 : 2;
                        if (width > 16) break;
                        end += Character.charCount(codePoint);
                    }
                    nickname = nickname.substring(0, end).stripTrailing();
                    Instant registeredAt = now();
                    user = new AuthUser(UUID.randomUUID(), nickname, flow.identity.avatar(), false, "", registeredAt);
                    users.insertUser(user, registeredAt);
                    if (identities.insert(flow.configuration.appId(), flow.identity.openId(), flow.identity.unionId(),
                            user.id(), flow.identity.nickname(), now()) != 1) {
                        throw invalid("QQ 已关联其他账号，请重新登录");
                    }
                    invitations.completeInvitation(invitation, user, flow.challenge, registeredAt);
                } else {
                    user = users.findUserProfile(userId);
                    if (user == null) throw invalid("关联账号已不存在，请联系服主");
                }
                return new QqLoginResponse(sessions.issueSession(user, token), user, userId == null);
            });
            flow.resultUser = response.user().id();
            flow.newAccount = response.newAccount();
            flow.completed = now();
            flow.status = "COMPLETED";
            return response;
        }
    }

    public Binding confirmBinding(String request, String verifier, AuthenticatedUser user) {
        Pending flow = verified(request, verifier);
        synchronized (flow) {
            if (user == null || flow.bindingUser == null || !user.id().equals(flow.bindingUser.id())
                    || !java.util.Objects.equals(user.sessionHash(), flow.bindingUser.sessionHash())) {
                throw invalid("原账号会话已改变，请从设置重新绑定");
            }
            if (flow.completed != null) return binding(user);
            requireReady(flow);
            transactions.executeWithoutResult(status -> {
                requireInitialized();
                requireCurrentSession(user);
                if (find(request) != flow) throw invalid("绑定已失效，请从设置重新发起");
                if (confirmWebsiteIdentity(flow) != null) return;
                if (identities.findBinding(user.id()) != null) throw invalid("当前账号已有关联，不能覆盖绑定");
                if (identities.insert(flow.configuration.appId(), flow.identity.openId(), flow.identity.unionId(),
                        user.id(), flow.identity.nickname(), now()) != 1) {
                    throw invalid("QQ 或当前账号已有关联，请重新检查");
                }
            });
            flow.completed = now();
            flow.status = "COMPLETED";
            return binding(user);
        }
    }

    // 登录和绑定都在初始化行锁内确认。网站身份始终按原应用匹配，不能凭 UnionID 改绑。
    private UUID confirmWebsiteIdentity(Pending flow) {
        String appId = flow.configuration.appId();
        String openId = flow.identity.openId();
        String unionId = flow.identity.unionId();
        var linked = identities.findWebsiteIdentity(appId, openId);
        UUID userId = linked == null ? null : linked.userId();
        if (flow.bindingUser != null && userId != null && !userId.equals(flow.bindingUser.id())) {
            throw invalid("QQ 已关联其他账号，不能覆盖绑定");
        }
        if (unionId == null || (linked != null && unionId.equals(linked.unionId()))) return userId;
        if ((linked != null && linked.unionId() != null) || identities.findUserIdByUnionId(unionId) != null) {
            throw invalid("QQ 身份与已有绑定不一致，请联系服主");
        }
        if (linked != null && identities.fillUnionId(appId, openId, userId, unionId) != 1) {
            throw invalid("QQ 绑定已变化，请重新授权");
        }
        return userId;
    }

    public Binding binding(AuthenticatedUser user) {
        var binding = identities.findBinding(user.id());
        return binding == null ? new Binding(false, "", null) : new Binding(true, binding.nickname(), binding.id());
    }

    public Binding unlinkBinding(AuthenticatedUser user, UUID expectedBinding) {
        return transactions.execute(status -> {
            requireInitialized();
            requireCurrentSession(user);
            var binding = identities.findBinding(user.id());
            if (binding == null) return new Binding(false, "", null);
            if (!binding.id().equals(expectedBinding.toString())) {
                throw new AuthException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST, "QQ 绑定已变化，请重新确认");
            }
            if (identities.deleteByUserId(user.id()) != 1) throw new IllegalStateException("QQ 绑定未删除");
            // 与绑定开始、确认共用事务锁，已取到旧任务的确认请求也会在锁内再次核对。
            synchronized (this) {
                pending.values().removeIf(flow -> flow.bindingUser != null && flow.bindingUser.id().equals(user.id()));
            }
            return new Binding(false, "", null);
        });
    }

    private void requireCurrentSession(AuthenticatedUser user) {
        var current = users.findSessionUser(user.sessionHash(), now());
        if (current == null || !current.id().equals(user.id())) throw invalid("原账号会话已失效，请重新登录");
    }

    public String cookieName(String request) {
        if (request == null || !request.matches("[A-Za-z0-9_-]{43}")) throw invalid("登录请求无效");
        return "__Host-lycan-qq-" + AuthSecrets.hash(request).substring(0, 12);
    }

    private Pending find(String request) {
        cookieName(request);
        String key = AuthSecrets.hash(request);
        Pending flow = pendingFlow(key);
        // 配置查询不占用全局锁，查询期间解绑或过期的任务不能继续。
        requireCurrentConfiguration(flow.configuration);
        if (pendingFlow(key) != flow) throw invalid("登录请求已过期，请重新发起授权");
        return flow;
    }

    private synchronized Pending pendingFlow(String key) {
        Pending flow = pending.get(key);
        if (flow == null || !flow.expires.isAfter(now())) throw invalid("登录请求已过期，请重新发起授权");
        return flow;
    }

    private Pending verified(String request, String verifier) {
        Pending flow = find(request);
        if (!matches(verifier, flow.challenge)) throw invalid("请在原来发起登录的应用中确认");
        return flow;
    }

    private void requireBrowser(Pending flow, String proof) {
        if (flow.browserHash == null || !matches(proof, flow.browserHash)) throw invalid("授权浏览器不一致，请重新登录");
    }

    private boolean matches(String value, String hash) {
        return value != null && value.matches("[A-Za-z0-9_-]{43}") && MessageDigest.isEqual(
                AuthSecrets.hash(value).getBytes(StandardCharsets.US_ASCII), hash.getBytes(StandardCharsets.US_ASCII));
    }

    private void requireReady(Pending flow) {
        if (!"READY".equals(flow.status) || flow.identity == null) throw invalid(flow.error.isEmpty() ? "QQ 授权尚未完成" : flow.error);
    }

    private void requireInitialized() {
        if (!Boolean.TRUE.equals(access.lockInitialization())) throw invalid("服务器尚未完成首次激活，请联系服主");
    }

    private QqConfiguration requireEnabled() {
        QqConfiguration configuration = settings.current();
        if (!configuration.enabled()) throw new AuthException(HttpStatus.SERVICE_UNAVAILABLE,
                ApiErrorCode.AUTH_SERVICE_UNAVAILABLE, "此服务器尚未开启 QQ 登录");
        if (!configuration.validationError().isEmpty()) throw new AuthException(HttpStatus.SERVICE_UNAVAILABLE,
                ApiErrorCode.AUTH_SERVICE_UNAVAILABLE, "此服务器的 QQ 登录配置尚未完成，请联系服主");
        return configuration;
    }

    private void requireCurrentConfiguration(QqConfiguration configuration) {
        if (!configuration.equals(requireEnabled())) throw invalid("QQ 登录配置已更新，请重新发起授权");
    }

    private Instant now() { return Instant.now(systemClock); }
    private AuthException invalid(String message) {
        return new AuthException(HttpStatus.BAD_REQUEST, ApiErrorCode.INVALID_REQUEST, message);
    }
}
