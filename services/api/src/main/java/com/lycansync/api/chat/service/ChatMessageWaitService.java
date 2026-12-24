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

import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentMap;
import java.util.function.Supplier;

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
        return register(groupId, user, clientId, requestId, () -> {
            if (compact) return chatService.findMessages(groupId, user, null, afterMessageId, afterDeletion, afterEdit, true);
            if (afterEdit != null) return chatService.findMessages(groupId, user, null, afterMessageId, afterDeletion, afterEdit);
            return afterDeletion == null ? chatService.findMessages(groupId, user, null, afterMessageId)
                    : chatService.findMessages(groupId, user, null, afterMessageId, afterDeletion);
        });
    }

    public DeferredResult<ChatMessagePageResponse> awaitChanges(UUID groupId, AuthenticatedUser user,
            UUID clientId, long requestId, UUID membershipId, long after) {
        return register(groupId, user, clientId, requestId, () -> chatService.synchronize(groupId, user, membershipId, after));
    }

    private DeferredResult<ChatMessagePageResponse> register(UUID groupId, AuthenticatedUser user,
            UUID clientId, long requestId, Supplier<ChatMessagePageResponse> query) {
        // 注册后再查一次，覆盖消息恰在两步之间提交的情况。
        ChatMessagePageResponse page = query.get();
        Waiter waiter = new Waiter(groupId, new WaiterKey(user.id(), clientId), requestId, query, page);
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
            // 被替换的请求只能返回自身已经校验过的空页，保留它的成员身份与进度。
            previous.result.setResult(previous.emptyPage);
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
            ChatMessagePageResponse page = waiter.query.get();
            if (timeout || hasChanges(page)) {
                waiter.result.setResult(page);
                remove(waiter);
            }
        } catch (RuntimeException exception) {
            waiter.result.setErrorResult(exception);
            remove(waiter);
        }
    }

    private boolean hasChanges(ChatMessagePageResponse page) {
        return (page.syncCursor() != null && !page.syncCursor().equals(page.fromSequence()))
                || !page.messages().isEmpty() || !page.deletedMessageIds().isEmpty() || !page.editedMessages().isEmpty();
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
        private final WaiterKey key;
        private final long requestId;
        private final Supplier<ChatMessagePageResponse> query;
        private final ChatMessagePageResponse emptyPage;
        private final DeferredResult<ChatMessagePageResponse> result = new DeferredResult<>(25_000L);

        private Waiter(UUID groupId, WaiterKey key, long requestId, Supplier<ChatMessagePageResponse> query,
                       ChatMessagePageResponse emptyPage) {
            this.groupId = groupId;
            this.key = key;
            this.requestId = requestId;
            this.query = query;
            this.emptyPage = emptyPage;
        }
    }
}
