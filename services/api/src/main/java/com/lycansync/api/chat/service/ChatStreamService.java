package com.lycansync.api.chat.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.lycansync.api.auth.event.SessionsRevokedEvent;
import com.lycansync.api.auth.exception.AuthException;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.auth.service.AuthService;
import com.lycansync.api.chat.event.ChatMessageCreatedEvent;
import com.lycansync.api.chat.event.ChatMessageDeletedEvent;
import com.lycansync.api.chat.event.ChatMessageEditedEvent;
import com.lycansync.api.group.event.GroupChangedEvent;
import com.lycansync.api.group.exception.GroupException;
import jakarta.annotation.PreDestroy;
import jakarta.servlet.ServletContext;
import jakarta.servlet.ServletContextEvent;
import jakarta.servlet.ServletContextListener;
import jakarta.websocket.CloseReason;
import jakarta.websocket.Endpoint;
import jakarta.websocket.EndpointConfig;
import jakarta.websocket.Session;
import jakarta.websocket.server.ServerContainer;
import jakarta.websocket.server.ServerEndpointConfig;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.web.servlet.ServletContextInitializer;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.event.TransactionalEventListener;

import java.io.IOException;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.Semaphore;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * 当前群的只读消息流。提交后按订阅者的连续进度读已提交正文，慢连接只保留一次待刷新标记。
 *
 * @author Wreckloud
 * @since 2026-12-24
 */
@Slf4j
@Service
@RequiredArgsConstructor
public class ChatStreamService implements ServletContextInitializer {
    // 每个连接最多占一个任务。额度用完时新连接退回 HTTP，不挤占现有订阅。
    private static final int CONNECTION_LIMIT = 256;
    private final Semaphore capacity = new Semaphore(CONNECTION_LIMIT);
    private final AuthService auth;
    private final ChatService chat;
    private final ObjectMapper json;
    private final Map<UUID, Set<Connection>> groups = new ConcurrentHashMap<>();
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(2, 4, 30, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(CONNECTION_LIMIT), task -> new Thread(task, "chat-stream"));

    @Override
    public void onStartup(ServletContext context) {
        context.addListener(new ServletContextListener() {
            @Override
            public void contextInitialized(ServletContextEvent event) {
                var container = (ServerContainer) context.getAttribute(ServerContainer.class.getName());
                var config = ServerEndpointConfig.Builder.create(Connection.class, "/api/chat/stream")
                        .configurator(new ServerEndpointConfig.Configurator() {
                            @Override
                            public <T> T getEndpointInstance(Class<T> type) {
                                return type.cast(new Connection());
                            }
                        }).build();
                try {
                    container.addEndpoint(config);
                } catch (jakarta.websocket.DeploymentException exception) {
                    throw new IllegalStateException("无法注册聊天消息流", exception);
                }
            }
        });
    }

    @TransactionalEventListener
    public void created(ChatMessageCreatedEvent event) { wake(event.groupId(), false); }

    @TransactionalEventListener
    public void edited(ChatMessageEditedEvent event) { wake(event.groupId(), false); }

    @TransactionalEventListener
    public void deleted(ChatMessageDeletedEvent event) { wake(event.groupId(), false); }

    @TransactionalEventListener
    public void groupChanged(GroupChangedEvent event) { wake(event.groupId(), true); }

    @TransactionalEventListener
    public void revoked(SessionsRevokedEvent event) {
        groups.values().forEach(group -> group.forEach(connection -> {
            if (connection.user.id().equals(event.userId())) connection.signal(true);
        }));
    }

    private void wake(UUID groupId, boolean checkAccess) {
        var group = groups.get(groupId);
        if (group != null) group.forEach(connection -> connection.signal(checkAccess));
    }

    // 即使最后一条提交通知丢失也会重新查群进度，空页同时用作心跳。
    @Scheduled(fixedDelay = 15_000)
    public void heartbeat() {
        groups.values().forEach(group -> group.forEach(connection -> connection.signal(false)));
    }

    @PreDestroy
    public void stop() {
        groups.values().forEach(group -> group.forEach(Connection::disconnect));
        workers.shutdownNow();
    }

    private record Subscription(String token, UUID groupId, UUID membershipId, Long syncCursor) { }

    public final class Connection extends Endpoint {
        private Session session;
        private AuthenticatedUser user;
        private UUID groupId;
        private UUID membershipId;
        private long cursor;
        private long accessRevision;
        // 同一连接最多一个查询或一份未获确认的正文。客户端卡住时不积压后续内容。
        private boolean busy;
        private boolean writing;
        private boolean awaitingAck;
        private boolean dirty;
        private boolean closed;
        private boolean admitted;

        @Override
        public void onOpen(Session socket, EndpointConfig config) {
            session = socket;
            admitted = capacity.tryAcquire();
            if (!admitted) {
                disconnect();
                return;
            }
            socket.setMaxIdleTimeout(7_000);
            socket.setMaxTextMessageBufferSize(512);
            socket.getAsyncRemote().setSendTimeout(5_000);
            socket.addMessageHandler(String.class, this::subscribe);
        }

        private void subscribe(String frame) {
            try {
                if (user != null) {
                    acknowledge(frame);
                    return;
                }
                var request = json.readValue(frame, Subscription.class);
                if (request == null || request.groupId() == null || request.membershipId() == null
                        || request.syncCursor() == null || request.syncCursor() < 0) {
                    disconnect();
                    return;
                }
                var account = auth.authenticate(request.token());
                var position = chat.syncPosition(request.groupId(), account);
                if (!position.membershipId().equals(request.membershipId()) || request.syncCursor() > position.sequence()) {
                    disconnect();
                    return;
                }
                synchronized (this) {
                    if (closed) return;
                    user = account;
                    groupId = request.groupId();
                    membershipId = request.membershipId();
                    cursor = request.syncCursor();
                    session.setMaxIdleTimeout(45_000);
                    // 先订阅再补齐，注册期间的提交由首次查询或下一次唤醒覆盖。
                    groups.compute(groupId, (id, current) -> {
                        if (current == null) current = ConcurrentHashMap.newKeySet();
                        current.add(this);
                        return current;
                    });
                    signal(false);
                }
            } catch (IOException | AuthException | GroupException exception) {
                disconnect();
            }
        }

        private void acknowledge(String frame) {
            synchronized (this) {
                if (awaitingAck && "ack".equals(frame)) {
                    awaitingAck = false;
                    if (!writing) finish();
                    return;
                }
            }
            disconnect();
        }

        private synchronized void signal(boolean checkAccess) {
            if (closed) return;
            if (checkAccess) accessRevision++;
            if (busy) {
                dirty = true;
                return;
            }
            busy = true;
            long revision = accessRevision;
            try {
                workers.execute(() -> push(revision));
            } catch (RejectedExecutionException exception) {
                disconnect();
            }
        }

        private void push(long revision) {
            try {
                var page = chat.synchronize(groupId, user, membershipId, cursor);
                if (page.fromSequence() == null || page.moreChanges()) {
                    // 成员关系改变或落后超过一页时，重新走 HTTP 校验和分页恢复。
                    disconnect();
                    return;
                }
                String frame = json.writeValueAsString(page);
                synchronized (this) {
                    if (closed) return;
                    if (revision != accessRevision) {
                        finish();
                        return;
                    }
                    writing = true;
                    awaitingAck = true;
                    session.getAsyncRemote().sendText(frame, result -> {
                        if (!result.isOK()) {
                            disconnect();
                            return;
                        }
                        synchronized (this) {
                            cursor = page.syncCursor();
                            writing = false;
                            if (!awaitingAck) finish();
                        }
                    });
                }
            } catch (AuthException | GroupException exception) {
                disconnect();
            } catch (IOException | RuntimeException exception) {
                log.warn("聊天消息流读取失败，客户端将重新同步，groupId={}, error={}", groupId, exception.getClass().getSimpleName());
                disconnect();
            }
        }

        private void finish() {
            busy = false;
            if (dirty) {
                dirty = false;
                signal(false);
            }
        }

        @Override
        public void onClose(Session socket, CloseReason reason) { disconnect(); }

        @Override
        public void onError(Session socket, Throwable error) { disconnect(); }

        private void disconnect() {
            synchronized (this) {
                if (closed) return;
                closed = true;
                if (admitted) capacity.release();
            }
            if (groupId != null) groups.computeIfPresent(groupId, (id, group) -> {
                group.remove(this);
                return group.isEmpty() ? null : group;
            });
            try {
                if (session.isOpen()) session.close();
            } catch (IOException exception) {
                log.debug("聊天消息流关闭时对端已断开，groupId={}", groupId);
            }
        }
    }
}
