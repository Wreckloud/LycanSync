package com.lycansync.api.auth.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.model.QqConfiguration;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.common.image.AvatarImageProcessor;
import jakarta.annotation.PreDestroy;
import lombok.extern.slf4j.Slf4j;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.net.URI;
import java.net.URLEncoder;
import java.net.HttpURLConnection;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Locale;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * 仅访问 QQ 官方身份接口，授权令牌不落库、不记录、不回传。
 *
 * @author Wreckloud
 * @since 2026-11-03
 */
@Slf4j
@Service
public class QqIdentityClient {
    private static final int AVATAR_WAIT_SECONDS = 3;
    private final Semaphore exchanging = new Semaphore(4);
    // 头像不排队，下载名额用完时直接使用默认头像。
    private final ThreadPoolExecutor avatars = new ThreadPoolExecutor(0, 4, 30, TimeUnit.SECONDS, new SynchronousQueue<>());
    private final ObjectMapper json;

    public QqIdentityClient(ObjectMapper json) {
        this.json = json;
    }

    @PreDestroy
    void close() {
        avatars.shutdownNow();
    }

    public record Identity(String openId, String unionId, String nickname, String avatar) {
        @Override
        public String toString() { return "Identity[redacted]"; }
    }

    private void acquireExchange() {
        if (!exchanging.tryAcquire()) throw new AuthException(HttpStatus.TOO_MANY_REQUESTS,
                ApiErrorCode.AUTH_RATE_LIMITED, "授权服务繁忙，请重新登录");
    }

    public String androidUnionId(String accessToken, String androidAppId) {
        acquireExchange();
        try {
            // 移动应用的 OpenID 不能用于查找网站绑定，也不需要再拉取头像和昵称。
            JsonNode identity = verifiedIdentity(accessToken, androidAppId, false);
            String unionId = readUnionId(identity);
            if (unionId == null) throw unavailable();
            return unionId;
        } finally {
            exchanging.release();
        }
    }

    public Identity exchange(String code, QqConfiguration settings) {
        acquireExchange();
        String openId;
        String unionId;
        String nickname;
        JsonNode profile;
        try {
            JsonNode token = read("https://graph.qq.com/oauth2.0/token?grant_type=authorization_code&fmt=json&client_id="
                    + encode(settings.appId()) + "&client_secret=" + encode(settings.appKey())
                    + "&redirect_uri=" + encode(settings.callbackUrl()) + "&code=" + encode(code));
            String accessToken = token.path("access_token").asText();
            JsonNode identity = verifiedIdentity(accessToken, settings.appId(), true);
            openId = identity.path("openid").asText();
            unionId = readUnionId(identity);
            profile = read("https://graph.qq.com/user/get_user_info?access_token=" + encode(accessToken)
                    + "&oauth_consumer_key=" + encode(settings.appId()) + "&openid=" + encode(openId));
            nickname = profile.path("nickname").asText().strip();
            if (!profile.has("ret") || profile.path("ret").asInt(-1) != 0 || nickname.isBlank()
                    || nickname.length() > 100 || nickname.codePoints().anyMatch(Character::isISOControl)) throw unavailable();
        } finally {
            exchanging.release();
        }
        String imported = importAvatar(profile.path("figureurl_qq_2").asText(""), profile.path("figureurl_qq_1").asText(""));
        return new Identity(openId.toUpperCase(Locale.ROOT), unionId, nickname, imported != null ? imported : DefaultAvatar.value());
    }

    private JsonNode verifiedIdentity(String accessToken, String appId, boolean website) {
        if (accessToken == null || !accessToken.matches("[A-Za-z0-9_-]{16,512}")) throw unavailable();
        String identityUrl = "https://graph.qq.com/oauth2.0/me?fmt=json&access_token=" + encode(accessToken);
        JsonNode identity = read(identityUrl + "&unionid=1");
        // 仅网站可在缺少 UnionID 权限时继续按原 OpenID 登录。
        if (website && "100048".equals(identity.path("error").asText())) identity = read(identityUrl);
        if (identity.has("error") || !appId.equals(identity.path("client_id").asText())
                || !identity.path("openid").asText().matches("[A-Fa-f0-9]{32}")) throw unavailable();
        return identity;
    }

    private String readUnionId(JsonNode identity) {
        if (!identity.has("unionid")) return null;
        // 腾讯的跨应用标识区分大小写，不能沿用 OpenID 的大写转换。
        String value = identity.get("unionid").textValue();
        if (value == null) throw unavailable();
        int bytes = value.getBytes(StandardCharsets.UTF_8).length;
        if (bytes < 36 || bytes > 64 || value.codePoints().anyMatch(c -> Character.isWhitespace(c) || Character.isISOControl(c))) {
            throw unavailable();
        }
        return value;
    }

    private String importAvatar(String large, String small) {
        if (large.isBlank() && small.isBlank()) return null;
        Future<String> task;
        try {
            task = avatars.submit(() -> {
                String image = avatar(large);
                if (image != null || small.equals(large) || Thread.currentThread().isInterrupted()) return image;
                return avatar(small);
            });
        } catch (RejectedExecutionException busy) {
            return null;
        }
        // 两张图共用一次等待，下载线程只返回结果，不能在登录后修改用户资料。
        try {
            return task.get(AVATAR_WAIT_SECONDS, TimeUnit.SECONDS);
        } catch (TimeoutException timeout) {
            task.cancel(true);
        } catch (InterruptedException interrupted) {
            task.cancel(true);
            Thread.currentThread().interrupt();
        } catch (ExecutionException failed) {
            log.warn("QQ 头像导入失败，类型 {}", failed.getCause().getClass().getSimpleName());
        }
        return null;
    }

    private JsonNode read(String url) {
        try {
            JsonNode result = json.readTree(fetch(URI.create(url), 64 * 1024));
            if (result == null || !result.isObject()) throw unavailable();
            return result;
        } catch (IOException | IllegalArgumentException exception) {
            throw unavailable();
        }
    }

    byte[] fetch(URI uri, int limit) throws IOException {
        var connection = (HttpURLConnection) uri.toURL().openConnection();
        connection.setConnectTimeout(5000);
        connection.setReadTimeout(8000);
        connection.setInstanceFollowRedirects(false);
        try {
            if (connection.getResponseCode() != 200) throw new IOException("Unexpected status");
            try (var body = connection.getInputStream()) {
                byte[] bytes = body.readNBytes(limit + 1);
                if (bytes.length > limit) throw new IOException("Response too large");
                return bytes;
            }
        } finally { connection.disconnect(); }
    }

    private String avatar(String url) {
        // 头像导入失败不否定已经验证的 QQ 身份；不抓取任意网址或跟随跳转。
        try {
            URI uri = URI.create(url);
            String host = uri.getHost();
            String scheme = uri.getScheme();
            if ((!"https".equalsIgnoreCase(scheme) && !"http".equalsIgnoreCase(scheme))
                    || host == null || !host.toLowerCase(Locale.ROOT).endsWith(".qlogo.cn")
                    || uri.getPort() != -1 || uri.getUserInfo() != null) return null;
            // QQ 互联可能返回 HTTP 头像地址，从同一 CDN 通过 HTTPS 获取。
            if ("http".equalsIgnoreCase(scheme)) uri = URI.create("https:" + uri.getRawSchemeSpecificPart());
            byte[] bytes = fetch(uri, 512 * 1024);
            String type = bytes.length > 3 && bytes[0] == (byte) 0x89 && bytes[1] == 'P' ? "png" : "jpeg";
            return AvatarImageProcessor.normalize("data:image/" + type + ";base64," + Base64.getEncoder().encodeToString(bytes));
        } catch (IOException | IllegalArgumentException | AvatarImageProcessor.InvalidAvatarException exception) {
            return null;
        }
    }

    static String encode(String value) { return URLEncoder.encode(value, StandardCharsets.UTF_8); }
    private AuthException unavailable() {
        return new AuthException(HttpStatus.BAD_GATEWAY, ApiErrorCode.AUTH_SERVICE_UNAVAILABLE, "无法完成 QQ 身份验证，请重新授权");
    }
}
