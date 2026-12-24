package com.lycansync.chat;

import java.nio.file.Files;
import java.nio.file.Path;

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
    private static final String HOME = ChatOrigin.LAB.home;

    public static void main(String[] args) throws Exception {
        String request = "a-_".repeat(14) + "z";
        String link = "lycansync://qq?server=https%3A%2F%2Flycansync.wreckloud.com#request=" + request;
        if (!request.equals(ChatOrigin.PREVIEW.qqReturn(link))
                || !("https://lycansync.wreckloud.com/api/auth/qq/authorize?request=" + request)
                .equals(ChatOrigin.PREVIEW.qqAuthorization(request))
                || ChatOrigin.LAB.qqReturn(link) != null || ChatOrigin.LAB.qqAuthorization(request) != null
                || ChatOrigin.PREVIEW.qqReturn(link.replace("wreckloud", "other")) != null
                || ChatOrigin.PREVIEW.qqReturn(link + "&request=" + request) != null
                || ChatOrigin.PREVIEW.qqReturn(link.substring(0, link.length() - 1) + "'") != null
                || ChatOrigin.PREVIEW.qqAuthorization(request + "&extra=1") != null) {
            throw new AssertionError("QQ 授权必须限定当前服务器和请求");
        }
        if (ChatOrigin.forPackage("com.lycansync.chat.lab") != ChatOrigin.LAB
                || ChatOrigin.forPackage("com.lycansync.chat.preview") != ChatOrigin.PREVIEW
                || !ChatOrigin.PREVIEW.home.equals("https://lycansync.wreckloud.com/")
                || !ChatOrigin.PREVIEW.voiceGateway.equals("wss://lycansync.wreckloud.com:8443")) {
            throw new AssertionError("安装包与接口来源不符");
        }
        for (ChatOrigin origin : ChatOrigin.values()) {
            ChatOrigin other = origin == ChatOrigin.LAB ? ChatOrigin.PREVIEW : ChatOrigin.LAB;
            String video = "android.webkit.resource.VIDEO_CAPTURE";
            String audio = "android.webkit.resource.AUDIO_CAPTURE";
            if (!origin.allowsCamera(origin.home, new String[]{video})
                    || !origin.allowsCamera(origin.home.substring(0, origin.home.length() - 1), new String[]{video})
                    || origin.allowsCamera(other.home, new String[]{video})
                    || origin.allowsCamera(origin.home + "other", new String[]{video})
                    || origin.allowsCamera(origin.home, new String[]{audio})
                    || origin.allowsCamera(origin.home, new String[]{video, audio})) {
                throw new AssertionError("扫码只能向本服页面开放视频采集");
            }
            if (origin.source(other.home + "api/auth/me", "GET", false) != BLOCKED
                    || origin.source(other.home, "GET", true) != BLOCKED) throw new AssertionError("安装包未隔离");
        }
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
        check(HOME + "api/rtc/voice-groups", "POST", false, API);
        check(HOME + "api/rtc/voice-groups", "GET", false, BLOCKED);
        check(HOME + "api/rtc/voice-time", "GET", false, API);
        check(HOME + "api/rtc/room-summary", "POST", false, BLOCKED);
        for (String path : new String[]{"token", "voice-session", "voice-session/activate", "voice-session/leave"}) {
            check(HOME + "api/rtc/" + path, "POST", false, BLOCKED);
        }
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
        for (ChatOrigin origin : ChatOrigin.values()) {
            String target = url.startsWith(HOME) ? origin.home + url.substring(HOME.length()) : url;
            if (origin.source(target, method, mainFrame) != expected) throw new AssertionError(method + " " + target);
        }
    }
}
