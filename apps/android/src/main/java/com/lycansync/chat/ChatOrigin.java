package com.lycansync.chat;

import java.net.URI;
import java.util.regex.Pattern;

/**
 * 两种安装包都只从 APK 读取界面，各自访问固定来源的 API。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
enum ChatOrigin {
    LAB("http://127.0.0.1:48763/", "ws://127.0.0.1:48764"),
    PREVIEW("https://lycansync.wreckloud.com/", "wss://lycansync.wreckloud.com:8443");

    final String home;
    final String voiceGateway;
    private static final Pattern PATH = Pattern.compile("/[a-zA-Z0-9_./-]+");
    private static final Pattern REQUEST = Pattern.compile("[A-Za-z0-9_-]{43}");

    enum Source { ASSET, API, BLOCKED }

    ChatOrigin(String home, String voiceGateway) {
        this.home = home;
        this.voiceGateway = voiceGateway;
    }

    static ChatOrigin forPackage(String name) {
        switch (name) {
            case "com.lycansync.chat.lab": return LAB;
            case "com.lycansync.chat.preview": return PREVIEW;
            default: throw new IllegalArgumentException("未知的群聊安装包");
        }
    }

    String qqAuthorization(String request) {
        if (this != PREVIEW || request == null || !REQUEST.matcher(request).matches()) return null;
        return home + "api/auth/qq/authorize?request=" + request;
    }

    String qqReturn(String link) {
        if (this != PREVIEW || link == null || link.length() > 512) return null;
        // 官网使用 encodeURIComponent(location.origin)，只接受当前服的完整返回格式。
        String server = home.substring(0, home.length() - 1).replace("://", "%3A%2F%2F");
        String prefix = "lycansync://qq?server=" + server + "#request=";
        if (!link.startsWith(prefix)) return null;
        String request = link.substring(prefix.length());
        return REQUEST.matcher(request).matches() ? request : null;
    }

    boolean allowsCamera(String origin, String[] resources) {
        return (home.equals(origin) || home.equals(origin + "/"))
                && resources.length == 1 && "android.webkit.resource.VIDEO_CAPTURE".equals(resources[0]);
    }

    Source source(String url, String method, boolean mainFrame) {
        if (!url.startsWith(home)) return Source.BLOCKED;
        String path;
        try {
            path = URI.create(url).getRawPath();
        } catch (IllegalArgumentException invalid) {
            return Source.BLOCKED;
        }
        boolean read = "GET".equals(method);
        if (mainFrame) return read && home.equals(url) ? Source.ASSET : Source.BLOCKED;
        // 仅接受当前接口的普通路径。编码斜线和点段不能在转发后变成另一条路由。
        if (!PATH.matcher(path).matches() || path.contains("..") || path.contains("/./") || path.contains("//")) {
            return Source.BLOCKED;
        }
        if (path.startsWith("/api/rtc/")) {
            if (path.equals("/api/rtc/voice-groups") && "POST".equals(method)) return Source.API;
            boolean summary = path.equals("/api/rtc/room-summary") || path.equals("/api/rtc/room-occupancies")
                    || path.equals("/api/rtc/voice-time");
            return read && summary ? Source.API : Source.BLOCKED;
        }
        if (path.startsWith("/api/")) return Source.API;
        if (read && (path.startsWith("/assets/") || path.startsWith("/sounds/") || path.startsWith("/stickers/"))) {
            return Source.ASSET;
        }
        return Source.BLOCKED;
    }
}
