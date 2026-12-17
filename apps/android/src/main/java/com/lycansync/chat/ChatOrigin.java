package com.lycansync.chat;

import java.net.URI;
import java.util.regex.Pattern;

/**
 * 群聊联测包只从 APK 读取界面，通过 ADB 反向端口访问临时 API。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
final class ChatOrigin {
    static final String HOME = "http://127.0.0.1:48763/";
    private static final Pattern PATH = Pattern.compile("/[a-zA-Z0-9_./-]+");

    enum Source { ASSET, API, BLOCKED }

    private ChatOrigin() {
    }

    static Source source(String url, String method, boolean mainFrame) {
        if (!url.startsWith(HOME)) return Source.BLOCKED;
        String path;
        try {
            path = URI.create(url).getRawPath();
        } catch (IllegalArgumentException invalid) {
            return Source.BLOCKED;
        }
        boolean read = "GET".equals(method);
        if (mainFrame) return read && HOME.equals(url) ? Source.ASSET : Source.BLOCKED;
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
