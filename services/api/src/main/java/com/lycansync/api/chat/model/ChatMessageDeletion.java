package com.lycansync.api.chat.model;

import java.util.UUID;

/**
 * 群聊删除变更及其增量游标。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
public record ChatMessageDeletion(UUID id, long sequenceNumber) {
}
