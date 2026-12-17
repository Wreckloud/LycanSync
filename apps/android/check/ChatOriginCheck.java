package com.lycansync.chat;

import java.nio.file.Files;
import java.nio.file.Path;

import static com.lycansync.chat.ChatOrigin.HOME;
import static com.lycansync.chat.ChatOrigin.Source.API;
import static com.lycansync.chat.ChatOrigin.Source.ASSET;
import static com.lycansync.chat.ChatOrigin.Source.BLOCKED;

/**
 * 用本机构建的页面检查联测包路由，不需要连接设备或启动服务。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
public final class ChatOriginCheck {
    public static void main(String[] args) throws Exception {
        Path web = Path.of(args[0]);
        if (!Files.isRegularFile(web.resolve("index.html"))) throw new AssertionError("请先构建群聊页面");
        check(HOME, "GET", true, ASSET);
        check(HOME, "POST", true, BLOCKED);
        try (var files = Files.walk(web)) {
            for (Path file : files.filter(Files::isRegularFile).toList()) {
                String path = web.relativize(file).toString().replace('\\', '/');
                if (!path.equals("index.html")) check(HOME + path, "GET", false, ASSET);
            }
        }
        check(HOME + "api/auth/devices/exchange", "POST", false, API);
        check(HOME + "api/groups/1/messages?afterMessageId=1", "GET", false, API);
        check(HOME + "api/groups/1/messages", "POST", false, API);
        check(HOME + "api/rtc/room-summary?groupId=1", "GET", false, API);
        check(HOME + "api/rtc/room-occupancies", "GET", false, API);
        check(HOME + "api/rtc/voice-time", "GET", false, API);
        check(HOME + "api/rtc/room-summary", "POST", false, BLOCKED);
        check(HOME + "api/rtc/token", "POST", false, BLOCKED);
        for (String url : new String[]{"https://example.org/", "http://127.0.0.1:48763@example.org/",
                "http://127.0.0.1:48764/api/auth/me", "file:///android_asset/index.html", "content://local/test",
                HOME + "api/rtc/voice-session", HOME + "api/rtc/voice-session/leave", HOME + "api/rtc/token",
                HOME + "api/rtc%2Ftoken", HOME + "api//rtc/token", HOME + "api/./rtc/token",
                HOME + "assets/../api/auth/me", HOME + "assets/%2e%2e/script.js", HOME + "other.js"}) {
            check(url, "GET", false, BLOCKED);
            check(url, "GET", true, BLOCKED);
        }
        check(HOME + "api/auth/me", "GET", true, BLOCKED);
        check(HOME + "assets/code.js", "GET", true, BLOCKED);
    }

    private static void check(String url, String method, boolean mainFrame, ChatOrigin.Source expected) {
        if (ChatOrigin.source(url, method, mainFrame) != expected) throw new AssertionError(method + " " + url);
    }
}
