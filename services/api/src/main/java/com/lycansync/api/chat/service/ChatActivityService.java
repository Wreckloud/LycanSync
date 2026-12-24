package com.lycansync.api.chat.service;

import com.lycansync.api.auth.event.SessionsRevokedEvent;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.dto.ChatGroupActivityResponse;
import com.lycansync.api.chat.event.ChatMessageCreatedEvent;
import com.lycansync.api.chat.event.ChatMessageDeletedEvent;
import com.lycansync.api.chat.event.ChatMessageEditedEvent;
import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.chat.model.ChatNotificationMode;
import com.lycansync.api.common.error.ApiErrorCode;
import com.lycansync.api.group.event.GroupChangedEvent;
import com.lycansync.api.group.exception.GroupException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.web.context.request.async.DeferredResult;

import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import static org.springframework.transaction.event.TransactionPhase.AFTER_COMMIT;

/**
 * 通过一条请求等待已加入群组的消息活动，返回前重新查询成员资格。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
@Service
public class ChatActivityService {
    private final ChatMapper mapper;
    private final ApplicationEventPublisher events;
    private final boolean multiDevice;
    private final ConcurrentMap<WaiterKey, Waiter> waiters = new ConcurrentHashMap<>();

    public ChatActivityService(ChatMapper mapper, ApplicationEventPublisher events,
                               @Value("${lycansync.multi-device.enabled:false}") boolean multiDevice) {
        this.mapper = mapper;
        this.events = events;
        this.multiDevice = multiDevice;
    }

    @Transactional
    public void setNotifications(AuthenticatedUser user, UUID groupId, UUID membershipId, ChatNotificationMode mode) {
        if (mapper.setNotificationMode(user.id(), user.sessionHash(), groupId, membershipId, mode) != 1) {
            throw new GroupException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST, "群组或成员资格已变化，无法修改消息通知。");
        }
        events.publishEvent(new NotificationChanged(user.id()));
    }

    @Transactional
    public void confirmPriority(AuthenticatedUser user, UUID groupId, UUID membershipId, UUID messageId) {
        requireMultiDevice();
        var position = mapper.lockReadPosition(user.id(), user.sessionHash(), groupId, membershipId, messageId);
        if (position == null) {
            throw new GroupException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST, "消息或群成员资格已变化，无法确认提醒。");
        }
        if (position.messageSequence() > position.currentSequence() && mapper.markPrioritySeen(groupId, user.id(), messageId) == 1) {
            events.publishEvent(new ReadChanged(user.id()));
        }
    }

    @Transactional
    public void confirmRead(AuthenticatedUser user, UUID groupId, UUID membershipId, UUID messageId) {
        requireMultiDevice();
        var position = mapper.lockReadPosition(user.id(), user.sessionHash(), groupId, membershipId, messageId);
        if (position == null) {
            throw new GroupException(HttpStatus.CONFLICT, ApiErrorCode.INVALID_REQUEST, "消息或群成员资格已变化，无法确认阅读进度。");
        }
        if (position.messageSequence() <= position.currentSequence()) return;
        if (mapper.advanceReadPosition(groupId, user.id(), position.messageSequence()) != 1) {
            throw new IllegalStateException("群成员阅读进度未能更新");
        }
        events.publishEvent(new ReadChanged(user.id()));
    }

    private void requireMultiDevice() {
        if (!multiDevice) {
            throw new GroupException(HttpStatus.FORBIDDEN, ApiErrorCode.ACCESS_DENIED, "服务器未开启多设备阅读同步。");
        }
    }

    public DeferredResult<List<ChatGroupActivityResponse>> await(UUID userId, UUID clientId, long requestId,
                                                                Map<UUID, Long> cursors, boolean snapshot,
                                                                String previewSessionHash) {
        if (snapshot) requireMultiDevice();
        var result = new DeferredResult<List<ChatGroupActivityResponse>>(25_000L);
        // 首次同步只建立基线，不为积压消息读取正文。
        var waiter = new Waiter(requestId, cursors, snapshot,
                cursors == null || cursors.isEmpty() ? null : previewSessionHash, result);
        var activity = query(userId, waiter);
        if (cursors == null || changed(cursors, activity)) {
            result.setResult(activity);
            return result;
        }

        var key = new WaiterKey(userId, clientId);
        result.onTimeout(() -> complete(key, waiter, true));
        result.onError(error -> waiters.remove(key, waiter));
        result.onCompletion(() -> waiters.remove(key, waiter));
        while (true) {
            var previous = waiters.get(key);
            if (previous != null && previous.requestId() >= requestId) {
                result.setResult(activity);
                return result;
            }
            if (previous == null ? waiters.putIfAbsent(key, waiter) != null : !waiters.replace(key, previous, waiter)) continue;
            // 被替换的请求也使用它自己的游标和协议，不能混发增量与快照。
            if (previous != null) complete(key, previous, true);
            break;
        }
        // 覆盖首次查询与注册之间提交的消息。
        complete(key, waiter, false);
        return result;
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void messageCreated(ChatMessageCreatedEvent event) {
        wakeGroup(event.groupId());
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void messageEdited(ChatMessageEditedEvent event) {
        wakeGroup(event.groupId());
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void messageDeleted(ChatMessageDeletedEvent event) {
        wakeGroup(event.groupId());
    }

    private void wakeGroup(UUID groupId) {
        waiters.forEach((key, waiter) -> {
            if (waiter.cursors().containsKey(groupId)) complete(key, waiter, false);
        });
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void readChanged(ReadChanged event) {
        waiters.forEach((key, waiter) -> {
            if (waiter.snapshot() && key.userId().equals(event.userId())) complete(key, waiter, false);
        });
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void notificationChanged(NotificationChanged event) {
        // 通知偏好不推进消息游标，只让本账号正在等待的设备刷新设置。
        refreshUser(event.userId());
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void sessionsRevoked(SessionsRevokedEvent event) {
        refreshUser(event.userId());
    }

    private void refreshUser(UUID userId) {
        waiters.forEach((key, waiter) -> {
            if (key.userId().equals(userId)) complete(key, waiter, true);
        });
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void groupChanged(GroupChangedEvent event) {
        waiters.forEach((key, waiter) -> complete(key, waiter, false));
    }

    private void complete(WaiterKey key, Waiter waiter, boolean timeout) {
        if (waiter.result().isSetOrExpired()) return;
        try {
            var activity = query(key.userId(), waiter);
            if (timeout || changed(waiter.cursors(), activity)) waiter.result().setResult(activity);
        } catch (RuntimeException exception) {
            waiter.result().setErrorResult(exception);
        } finally {
            if (waiter.result().isSetOrExpired()) waiters.remove(key, waiter);
        }
    }

    private List<ChatGroupActivityResponse> query(UUID userId, Waiter waiter) {
        return waiter.snapshot() ? mapper.findUnreadActivity(userId, waiter.cursors(), waiter.previewSessionHash())
                : mapper.findGroupActivity(userId, waiter.cursors(), waiter.previewSessionHash());
    }

    private boolean changed(Map<UUID, Long> cursors, List<ChatGroupActivityResponse> activity) {
        return cursors.size() != activity.size() || activity.stream()
                .anyMatch(group -> cursors.getOrDefault(group.groupId(), -1L) != group.cursor());
    }

    private record WaiterKey(UUID userId, UUID clientId) {
    }

    /**
     * 只唤醒本人的活动等待，其他群友不接收已读回执。
     * @author Wreckloud
     * @since 2026-12-15
     */
    record ReadChanged(UUID userId) {
    }

    record NotificationChanged(UUID userId) {
    }

    private record Waiter(long requestId, Map<UUID, Long> cursors, boolean snapshot, String previewSessionHash,
                          DeferredResult<List<ChatGroupActivityResponse>> result) {
    }
}
