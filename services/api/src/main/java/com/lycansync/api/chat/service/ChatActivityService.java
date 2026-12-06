package com.lycansync.api.chat.service;

import com.lycansync.api.chat.dto.ChatGroupActivityResponse;
import com.lycansync.api.chat.event.ChatMessageCreatedEvent;
import com.lycansync.api.chat.mapper.ChatMapper;
import com.lycansync.api.group.event.GroupChangedEvent;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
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
@RequiredArgsConstructor
public class ChatActivityService {
    private final ChatMapper mapper;
    private final ConcurrentMap<WaiterKey, Waiter> waiters = new ConcurrentHashMap<>();

    public DeferredResult<List<ChatGroupActivityResponse>> await(UUID userId, UUID clientId, long requestId,
                                                                Map<UUID, Long> cursors) {
        var result = new DeferredResult<List<ChatGroupActivityResponse>>(25_000L);
        var activity = mapper.findGroupActivity(userId, cursors);
        if (cursors == null || changed(cursors, activity)) {
            result.setResult(activity);
            return result;
        }

        var key = new WaiterKey(userId, clientId);
        var waiter = new Waiter(requestId, cursors, result);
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
            if (previous != null) previous.result().setResult(activity);
            break;
        }
        // 覆盖首次查询与注册之间提交的消息。
        complete(key, waiter, false);
        return result;
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void messageCreated(ChatMessageCreatedEvent event) {
        waiters.forEach((key, waiter) -> {
            if (waiter.cursors().containsKey(event.groupId())) complete(key, waiter, false);
        });
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void groupChanged(GroupChangedEvent event) {
        waiters.forEach((key, waiter) -> complete(key, waiter, false));
    }

    private void complete(WaiterKey key, Waiter waiter, boolean timeout) {
        if (waiters.get(key) != waiter || waiter.result().isSetOrExpired()) return;
        try {
            var activity = mapper.findGroupActivity(key.userId(), waiter.cursors());
            if (timeout || changed(waiter.cursors(), activity)) waiter.result().setResult(activity);
        } catch (RuntimeException exception) {
            waiter.result().setErrorResult(exception);
        } finally {
            if (waiter.result().isSetOrExpired()) waiters.remove(key, waiter);
        }
    }

    private boolean changed(Map<UUID, Long> cursors, List<ChatGroupActivityResponse> activity) {
        return cursors.size() != activity.size() || activity.stream()
                .anyMatch(group -> cursors.getOrDefault(group.groupId(), -1L) != group.cursor());
    }

    private record WaiterKey(UUID userId, UUID clientId) {
    }

    private record Waiter(long requestId, Map<UUID, Long> cursors,
                          DeferredResult<List<ChatGroupActivityResponse>> result) {
    }
}
