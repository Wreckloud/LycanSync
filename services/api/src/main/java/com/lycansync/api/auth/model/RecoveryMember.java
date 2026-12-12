package com.lycansync.api.auth.model;

import io.swagger.v3.oas.annotations.media.Schema;
import java.util.UUID;

/**
 * 服主恢复登录时可选择的成员及当前有效的恢复链接。
 *
 * @author Wreckloud
 * @since 2026-12-12
 */
@Schema(description = "可恢复登录的普通成员")
public record RecoveryMember(UUID id, String nickname, String avatar,
                             @Schema(description = "当前待使用的恢复链接 ID，没有时为空") UUID pendingRecoveryId) { }
