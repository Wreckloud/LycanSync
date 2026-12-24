package com.lycansync.api.chat.service;

import com.lycansync.api.auth.event.SessionsRevokedEvent;
import com.lycansync.api.auth.model.AuthenticatedUser;
import com.lycansync.api.chat.dto.ChatMessagePageResponse;
import com.lycansync.api.chat.event.ChatMessageCreatedEvent;
import com.lycansync.api.chat.event.ChatMessageDeletedEvent;
import com.lycansync.api.chat.event.ChatMessageEditedEvent;
import com.lycansync.api.group.event.GroupChangedEvent;
import org.springframework.stereotype.Service;
import org.springframework.transaction.event.TransactionalEventListener;
import org.springframework.web.context.request.async.DeferredResult;

import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;

import static org.springframework.transaction.event.TransactionPhase.AFTER_COMMIT;

/**
 * 群聊增量长轮询；提交后唤醒，返回前重新检查群成员权限。
 *
 * @author Wreckloud
 * @since 2026-11-03
 */
@Service
public class ChatMessageWaitService {

    private final ChatService chatService;
    private final ConcurrentMap<UUID, Set<Waiter>> groups = new ConcurrentHashMap<>();
    private final ConcurrentMap<WaiterKey, Waiter> waiters = new ConcurrentHashMap<>();

    public ChatMessageWaitService(ChatService chatService) {
        this.chatService = chatService;
    }

    public DeferredResult<ChatMessagePageResponse> await(UUID groupId, AuthenticatedUser user, UUID afterMessageId,
                                                        UUID clientId, long requestId) {
        return await(groupId, user, afterMessageId, clientId, requestId, null);
    }

    public DeferredResult<ChatMessagePageResponse> await(UUID groupId, AuthenticatedUser user, UUID afterMessageId,
                                                        UUID clientId, long requestId, Long afterDeletion) {
        return await(groupId, user, afterMessageId, clientId, requestId, afterDeletion, null);
    }

    public DeferredResult<ChatMessagePageResponse> await(UUID groupId, AuthenticatedUser user, UUID afterMessageId,
                                                        UUID clientId, long requestId, Long afterDeletion, Long afterEdit) {
        return await(groupId, user, afterMessageId, clientId, requestId, afterDeletion, afterEdit, false);
    }

    public DeferredResult<ChatMessagePageResponse> await(UUID groupId, AuthenticatedUser user, UUID afterMessageId,
            UUID clientId, long requestId, Long afterDeletion, Long afterEdit, boolean compact) {
        // 首次查询在注册前完成校验；注册后再查一次，覆盖消息恰在两步之间提交的情况。
        Waiter waiter = new Waiter(groupId, user, afterMessageId, new WaiterKey(user.id(), clientId), requestId, afterDeletion, afterEdit, compact);
        ChatMessagePageResponse page = findChanges(waiter);
        if (hasChanges(page)) {
            waiter.result.setResult(page);
            return waiter.result;
        }
        waiter.result.onTimeout(() -> complete(waiter, true));
        waiter.result.onError(error -> remove(waiter));
        waiter.result.onCompletion(() -> remove(waiter));
        Waiter previous;
        while (true) {
            previous = waiters.get(waiter.key);
            if (previous != null && previous.requestId >= requestId) {
                waiter.result.setResult(page);
                return waiter.result;
            }
            if (previous == null ? waiters.putIfAbsent(waiter.key, waiter) == null
                    : waiters.replace(waiter.key, previous, waiter)) break;
        }
        if (previous != null) {
            previous.result.setResult(new ChatMessagePageResponse(List.of(), false));
            remove(previous);
        }
        groups.compute(groupId, (id, pending) -> {
            if (waiters.get(waiter.key) != waiter) return pending;
            if (pending == null) pending = ConcurrentHashMap.newKeySet();
            pending.add(waiter);
            return pending;
        });
        complete(waiter, false);
        return waiter.result;
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void messageCreated(ChatMessageCreatedEvent event) {
        wake(event.groupId());
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void messageEdited(ChatMessageEditedEvent event) {
        wake(event.groupId());
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void messageDeleted(ChatMessageDeletedEvent event) {
        wake(event.groupId());
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void sessionsRevoked(SessionsRevokedEvent event) {
        waiters.forEach((key, waiter) -> {
            if (key.userId().equals(event.userId())) complete(waiter, true);
        });
    }

    @TransactionalEventListener(phase = AFTER_COMMIT)
    public void groupChanged(GroupChangedEvent event) {
        wake(event.groupId());
    }

    private void wake(UUID groupId) {
        var pending = groups.get(groupId);
        if (pending != null) pending.forEach(waiter -> complete(waiter, false));
    }

    private void complete(Waiter waiter, boolean timeout) {
        if (waiter.result.isSetOrExpired()) { remove(waiter); return; }
        try {
            ChatMessagePageResponse page = findChanges(waiter);
            if (timeout || hasChanges(page)) {
                waiter.result.setResult(page);
                remove(waiter);
            }
        } catch (RuntimeException exception) {
            waiter.result.setErrorResult(exception);
            remove(waiter);
        }
    }

    private ChatMessagePageResponse findChanges(Waiter waiter) {
        if (waiter.compact) return chatService.findMessages(waiter.groupId, waiter.user, null, waiter.afterMessageId,
                waiter.afterDeletion, waiter.afterEdit, true);
        if (waiter.afterEdit != null) {
            return chatService.findMessages(waiter.groupId, waiter.user, null, waiter.afterMessageId,
                    waiter.afterDeletion, waiter.afterEdit);
        }
        return waiter.afterDeletion == null
                ? chatService.findMessages(waiter.groupId, waiter.user, null, waiter.afterMessageId)
                : chatService.findMessages(waiter.groupId, waiter.user, null, waiter.afterMessageId, waiter.afterDeletion);
    }

    private boolean hasChanges(ChatMessagePageResponse page) {
        return !page.messages().isEmpty() || !page.deletedMessageIds().isEmpty() || !page.editedMessages().isEmpty();
    }

    private void remove(Waiter waiter) {
        waiters.remove(waiter.key, waiter);
        groups.computeIfPresent(waiter.groupId, (id, pending) -> {
            pending.remove(waiter);
            return pending.isEmpty() ? null : pending;
        });
    }

    private record WaiterKey(UUID userId, UUID clientId) {
    }

    private static final class Waiter {
        private final UUID groupId;
        private final AuthenticatedUser user;
        private final UUID afterMessageId;
        private final WaiterKey key;
        private final long requestId;
        private final Long afterDeletion;
        private final Long afterEdit;
        private final boolean compact;
        private final DeferredResult<ChatMessagePageResponse> result = new DeferredResult<>(25_000L);

        private Waiter(UUID groupId, AuthenticatedUser user, UUID afterMessageId, WaiterKey key, long requestId, Long afterDeletion, Long afterEdit, boolean compact) {
            this.groupId = groupId;
            this.user = user;
            this.afterMessageId = afterMessageId;
            this.key = key;
            this.requestId = requestId;
            this.afterDeletion = afterDeletion;
            this.afterEdit = afterEdit;
            this.compact = compact;
        }
    }
}
