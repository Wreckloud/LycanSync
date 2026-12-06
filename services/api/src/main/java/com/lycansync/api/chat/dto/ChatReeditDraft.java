package com.lycansync.api.chat.dto;

import io.swagger.v3.oas.annotations.media.Schema;
import java.time.Instant;

/**
 * 原作者在当前登录会话领取的重新编辑草稿。
 *
 * @author Wreckloud
 * @since 2026-12-06
 */
@Schema(description = "重新编辑的草稿期限、原附件和仍可使用的引用")
public record ChatReeditDraft(Instant expiresAt, ChatAttachmentResponse attachment, ChatReplyResponse replyTo) {
}
