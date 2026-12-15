package com.lycansync.api.auth.model;

import java.net.URI;
import java.util.Locale;

/**
 * 一次 QQ 授权使用的完整配置快照，密钥不进入日志或响应。
 *
 * @author Wreckloud
 * @since 2026-11-13
 */
public record QqConfiguration(boolean enabled, String appId, String appKey, String callbackUrl) {
    public static final String CALLBACK_PATH = "/api/auth/qq/callback";

    public boolean isEmpty() {
        return !enabled && appId.isEmpty() && appKey.isEmpty() && callbackUrl.isEmpty();
    }

    public String publicUrl() {
        String error = validationError();
        if (!error.isEmpty()) throw new IllegalArgumentException(error);
        return "https://" + URI.create(callbackUrl).getHost();
    }

    @Override
    public String toString() { return "QqConfiguration[enabled=" + enabled + "]"; }

    public String validationError() {
        if (!appId.matches("[0-9]{5,20}")) return "请检查 App ID，应为 5 至 20 位数字";
        if (appKey.isBlank()) return "请填写此应用的 App Key";
        if (appKey.length() > 128 || appKey.codePoints().anyMatch(Character::isWhitespace)
                || appKey.codePoints().anyMatch(Character::isISOControl)) {
            return "请重新复制 App Key，不能包含空格或换行，最多 128 个字符";
        }
        return callbackError(callbackUrl);
    }

    public static String callbackError(String address) {
        URI callback;
        try {
            callback = URI.create(address);
        } catch (IllegalArgumentException exception) {
            return "回调地址格式有误，请复制完整的 HTTPS 地址";
        }
        String host = callback.getHost();
        if (!"https".equals(callback.getScheme()) || host == null || !host.contains(".")
                || host.matches("[0-9.]+") || host.contains(":") || host.toLowerCase(Locale.ROOT).endsWith(".localhost")) {
            return "QQ 登录需要公网可访问的 HTTPS 域名，不能使用 IP 或 localhost";
        }
        if (callback.getPort() != -1) return "QQ 回调地址不能带端口号，请使用标准 HTTPS 入口";
        if (!address.equals("https://" + host + CALLBACK_PATH)) {
            return "回调地址应为 https://你的域名" + CALLBACK_PATH + "，不能附加其他参数";
        }
        return "";
    }
}
