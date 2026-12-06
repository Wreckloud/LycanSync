package com.lycansync.api.chat.model;

import java.time.Instant;
import java.util.UUID;

/**
 * 当前登录会话中被删除消息的编辑期限与重发结果。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
public record ChatMessageReedit(Instant expiresAt, boolean claimed, UUID sentMessageId,
                               ChatMessageType type, UUID attachmentId, String contentType,
                               Integer width, Integer height, Long byteSize, String fileName) {
}
