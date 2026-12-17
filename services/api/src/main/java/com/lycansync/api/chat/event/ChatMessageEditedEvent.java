package com.lycansync.api.chat.event;

import java.util.UUID;

/**
 * 消息修改提交后同步内容并回收被替换的文件。
 *
 * @author Wreckloud
 * @since 2026-12-16
 */
public record ChatMessageEditedEvent(UUID groupId, UUID fileAttachmentId) {
}
