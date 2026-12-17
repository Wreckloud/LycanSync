package com.lycansync.chat;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import org.json.JSONObject;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

/**
 * 回环假服务只接收测试凭据，核对实际 HTTP 请求、迟到响应和离房归属。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
public final class VoiceSessionCheck {
    private static final String LOGIN = "x".repeat(43);
    private static final UUID GROUP = UUID.randomUUID();
    private static final String ACTIVE = "{\"state\":\"ACTIVE\",\"version\":42}";
    private static final String TOKEN = "{\"serverUrl\":\"ws://127.0.0.1:48764\",\"participantIdentity\":\"me\",\"token\":\"rtc\"}";
    private final List<String> paths = new CopyOnWriteArrayList<>();
    private final List<String> bodies = new CopyOnWriteArrayList<>();
    private volatile String current = ACTIVE;
    private volatile String token = TOKEN;
    private volatile int activate = 204;
    private volatile String cancelAt;
    private volatile VoiceSession session;
    private final CountDownLatch reading = new CountDownLatch(1);
    private final CountDownLatch resume = new CountDownLatch(1);

    public static void main(String[] args) throws Exception {
        VoiceSessionCheck check = new VoiceSessionCheck();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 48763), 0);
        server.createContext("/api/rtc/", check::respond);
        server.start();
        try {
            check.run();
        } finally {
            server.stop(0);
        }
    }

    private void respond(HttpExchange exchange) throws IOException {
        try (exchange) {
            String path = exchange.getRequestURI().getPath().substring("/api/rtc/".length());
            paths.add(exchange.getRequestMethod() + " " + path);
            bodies.add(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            if (!("Bearer " + LOGIN).equals(exchange.getRequestHeaders().getFirst("Authorization"))) {
                exchange.sendResponseHeaders(401, -1);
                return;
            }
            if (path.equals(cancelAt)) session.cancel();
            if (path.equals("voice-session") && "close".equals(cancelAt)) {
                reading.countDown();
                try {
                    if (!resume.await(5, TimeUnit.SECONDS)) throw new AssertionError("未放行状态查询");
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IOException(interrupted);
                }
            }
            if (path.equals("voice-session/activate") || path.equals("voice-session/leave")) {
                if (session.mediaReady("first", true, true, true)
                        || session.mediaReady("reconnected", true, true, true)) {
                    throw new AssertionError("激活未完成或离开时仍允许使用媒体");
                }
                exchange.sendResponseHeaders(path.endsWith("leave") ? 204 : activate, -1);
            } else if (path.equals("token") && token == null) {
                exchange.getResponseHeaders().add("Location", "/api/rtc/redirected");
                exchange.sendResponseHeaders(307, -1);
            } else {
                byte[] body = (path.equals("token") ? token : current).getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        }
    }

    private void run() throws Exception {
        String read = "GET voice-session", join = "POST token", grant = "POST voice-session/activate";
        String leave = "POST voice-session/leave";
        session = new VoiceSession(ChatOrigin.LAB, LOGIN);
        VoiceSession.Connection connection = session.join(GROUP);
        if (!connection.token.equals("rtc") || session.mediaReady("first", true, true, true)) throw new AssertionError();
        session.activate("me", "first");
        if (session.mediaReady("first", false, true, true) || session.mediaReady("first", true, false, true)
                || session.mediaReady("first", true, true, false) || session.mediaReady(null, true, true, true)
                || !session.mediaReady("first", true, true, true)) throw new AssertionError("授权条件错误");
        session.activate("me", "reconnected");
        if (session.mediaReady("first", true, true, true) || !session.mediaReady("reconnected", true, true, true)) {
            throw new AssertionError("重连未替换原连接");
        }
        activate = 409;
        rejected(() -> session.activate("me", "taken-over"));
        rejected(() -> session.activate("me", "late"));
        if (session.mediaReady("reconnected", true, true, true)) throw new AssertionError("接管后未停止媒体");
        session.close();
        session.close();
        JSONObject request = new JSONObject(bodies.get(1));
        String operation = request.getString("operationId");
        if (request.getLong("version") != 42 || !request.getString("groupId").equals(GROUP.toString())
                || !new JSONObject(bodies.get(3)).getString("participantSid").equals("reconnected")) {
            throw new AssertionError("语音版本、群或重连身份错误");
        }
        verify(read, join, grant, grant, grant, leave);

        activate = 204;
        session = new VoiceSession(ChatOrigin.LAB, LOGIN);
        session.join(GROUP);
        rejected(() -> session.activate("other", "first"));
        rejected(() -> session.activate("me", "first"));
        session.close();
        verify(read, join, leave);

        session = new VoiceSession(ChatOrigin.LAB, LOGIN);
        session.join(GROUP);
        session.activate("me", "first");
        session.cancel();
        if (session.mediaReady("first", true, true, true)) throw new AssertionError("取消后仍允许使用媒体");
        session.close();
        verify(read, join, grant, leave);

        // 离房发生在状态查询发出之后。即使查询还未返回，也没有需要等待清理的入房操作。
        cancelAt = "close";
        session = new VoiceSession(ChatOrigin.LAB, LOGIN);
        FutureTask<Void> joining = new FutureTask<>(() -> {
            rejected(() -> session.join(GROUP));
            return null;
        });
        new Thread(joining).start();
        if (!reading.await(3, TimeUnit.SECONDS)) throw new AssertionError("未开始状态查询");
        FutureTask<Void> closing = new FutureTask<>(() -> { session.close(); return null; });
        new Thread(closing).start();
        try {
            closing.get(2, TimeUnit.SECONDS);
        } finally {
            resume.countDown();
        }
        joining.get(3, TimeUnit.SECONDS);
        verify(read);
        cancelAt = null;

        for (String state : List.of("GRANTING", "UNKNOWN", "IDLE")) {
            current = "{\"state\":\"" + state + "\",\"version\":" + (state.equals("IDLE") ? -1 : 1) + "}";
            session = new VoiceSession(ChatOrigin.LAB, LOGIN);
            rejected(() -> session.join(GROUP));
            session.close();
            verify(read);
        }
        current = ACTIVE;
        for (String invalid : new String[]{null, "{}", TOKEN.replace("48764", "7990"), TOKEN.replace("\"rtc\"", "null")}) {
            token = invalid;
            session = new VoiceSession(ChatOrigin.LAB, LOGIN);
            rejected(() -> session.join(GROUP));
            session.close();
            verify(read, join, leave);
        }
        token = TOKEN;
        for (String step : List.of("voice-session", "token", "voice-session/activate")) {
            cancelAt = step;
            session = new VoiceSession(ChatOrigin.LAB, LOGIN);
            rejected(() -> {
                session.join(GROUP);
                session.activate("me", "cancelled");
            });
            session.close();
            if (step.equals("voice-session")) verify(read);
            else if (step.equals("token")) verify(read, join, leave);
            else {
                if (operation.equals(new JSONObject(bodies.get(1)).getString("operationId"))) throw new AssertionError();
                verify(read, join, grant, leave);
            }
        }
    }

    private void verify(String... expected) throws Exception {
        if (!paths.equals(List.of(expected))) throw new AssertionError(paths);
        for (int i = 2; i < bodies.size(); i++) {
            if (!new JSONObject(bodies.get(i)).getString("operationId")
                    .equals(new JSONObject(bodies.get(1)).getString("operationId"))) throw new AssertionError("操作已变化");
        }
        paths.clear();
        bodies.clear();
    }

    private interface Request { void execute() throws IOException; }

    private static void rejected(Request request) {
        try {
            request.execute();
            throw new AssertionError("请求不应成功");
        } catch (IOException expected) {
            if (expected.getMessage().contains(LOGIN)) throw new AssertionError("凭据泄露");
        }
    }
}
