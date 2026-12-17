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
