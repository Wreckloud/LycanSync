package com.lycansync.api.chat.event;

import java.util.UUID;

/**
 * 消息删除提交后唤醒客户端并回收普通文件。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
public record ChatMessageDeletedEvent(UUID groupId, UUID fileAttachmentId) {
}
