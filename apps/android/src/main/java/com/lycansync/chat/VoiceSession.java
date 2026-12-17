package com.lycansync.chat;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.UUID;

/**
 * 一次主动加入对应一个操作。网络请求由通话工作线程串行执行，重连只能复核原操作。
 *
 * @author Wreckloud
 * @since 2026-12-17
 */
final class VoiceSession implements AutoCloseable {
    private final ChatOrigin origin;
    private final String login;
    private final UUID operationId = UUID.randomUUID();
    private boolean requested;
    private boolean credentialIssued;
    private volatile boolean cancelled;

    VoiceSession(ChatOrigin origin, String login) {
        if (login == null || !login.matches("[A-Za-z0-9_-]{43}")) throw new IllegalArgumentException("登录已失效");
        this.origin = origin;
        this.login = login;
    }

    static final class Connection {
        final String serverUrl;
        final String token;
        final String identity;

        Connection(String serverUrl, String token, String identity) {
            this.serverUrl = serverUrl;
            this.token = token;
            this.identity = identity;
        }
    }

    Connection join(UUID groupId) throws IOException {
        if (groupId == null) throw new IllegalArgumentException("请选择语音群组");
        checkActive();
        try {
            JSONObject current = new JSONObject(request("voice-session", null, 10000, 200));
            Object version = current.get("version");
            if (!(version instanceof Integer || version instanceof Long) || ((Number) version).longValue() < 0) {
                throw new IOException("无法确认语音版本");
            }
            switch (current.getString("state")) {
                case "IDLE": case "ACTIVE": case "WAITING": case "STOPPING": break;
                case "GRANTING": throw new IOException("语音正在切换，请稍后再加入");
                default: throw new IOException("无法确认语音状态");
            }
            return reserve(groupId, ((Number) version).longValue());
        } catch (JSONException invalid) {
            throw new IOException("未能读取语音连接信息");
        }
    }

    // 查询归属不占位。仅从申请凭据起才需要与离房串行，防止取消先于占位到达服务端。
    private synchronized Connection reserve(UUID groupId, long version) throws IOException, JSONException {
        checkActive();
        if (requested) throw new IllegalStateException("本次加入不能重复申请");
        requested = true;
        JSONObject response = new JSONObject(request("token", operation().put("version", version)
                .put("groupId", groupId.toString()), 25000, 200));
        checkActive();
        String url = origin.voiceGateway;
        if (!url.equals(response.getString("serverUrl"))) throw new IOException("语音服务器地址不匹配");
        Connection connection = new Connection(url, required(response, "token"), required(response, "participantIdentity"));
        credentialIssued = true;
        return connection;
    }

    synchronized void activate(String participantSid) throws IOException {
        checkActive();
        if (!credentialIssued || participantSid == null || participantSid.trim().isEmpty()) {
            throw new IllegalStateException("尚未取得语音连接");
        }
        try {
            request("voice-session/activate", operation().put("participantSid", participantSid), 15000, 204);
        } catch (IOException failure) {
            cancel();
            throw failure;
        } catch (JSONException invalid) {
            throw new IOException("无法提交语音连接信息", invalid);
        }
        checkActive();
    }

    void cancel() {
        cancelled = true;
    }

    @Override
    public void close() throws IOException {
        cancel();
        leave();
    }

    private synchronized void leave() throws IOException {
        if (!requested) return;
        requested = false;
        try {
            request("voice-session/leave", operation(), 15000, 204);
        } catch (JSONException invalid) {
            throw new IOException("无法提交离房信息", invalid);
        }
    }

    private void checkActive() throws IOException {
        if (cancelled) throw new IOException("已取消加入语音");
    }

    private JSONObject operation() throws JSONException {
        return new JSONObject().put("operationId", operationId.toString());
    }

    private static String required(JSONObject response, String key) throws JSONException {
        Object value = response.get(key);
        if (!(value instanceof String) || ((String) value).trim().isEmpty()) throw new JSONException(key);
        return (String) value;
    }

    private String request(String path, JSONObject body, int timeout, int expectedStatus) throws IOException {
        HttpURLConnection http = (HttpURLConnection) new URL(origin.home + "api/rtc/" + path).openConnection();
        try {
            http.setInstanceFollowRedirects(false);
            http.setUseCaches(false);
            http.setConnectTimeout(10000);
            http.setReadTimeout(timeout);
            http.setRequestProperty("Authorization", "Bearer " + login);
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                http.setRequestMethod("POST");
                http.setRequestProperty("Content-Type", "application/json");
                http.setDoOutput(true);
                http.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream stream = http.getOutputStream()) {
                    stream.write(bytes);
                }
            }
            int status = http.getResponseCode();
            if (status == 401) throw new IOException("登录已失效，请重新登录");
            if (status == 409) throw new IOException("语音状态已变化，请重新确认后再加入");
            if (status != expectedStatus) throw new IOException("语音请求失败（" + status + "）");
            if (status == 204) return null;
            try (BufferedReader input = new BufferedReader(new InputStreamReader(http.getInputStream(), StandardCharsets.UTF_8))) {
                StringBuilder json = new StringBuilder();
                String line;
                while ((line = input.readLine()) != null) json.append(line);
                return json.toString();
            }
        } finally {
            http.disconnect();
        }
    }
}
