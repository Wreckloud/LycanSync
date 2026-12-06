package com.lycansync.api.chat.dto;

import io.swagger.v3.oas.annotations.media.Schema;

import java.util.UUID;

/**
 * 群聊新消息提醒所需的游标与计数。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
@Schema(description = "群聊消息游标与本次收到的其他成员消息数")
public record ChatGroupActivityResponse(UUID groupId, long cursor, long newMessages) {
}
