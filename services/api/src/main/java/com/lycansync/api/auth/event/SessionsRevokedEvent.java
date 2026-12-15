package com.lycansync.api.auth.event;

import java.util.UUID;

/**
 * 账号的一条或多条登录会话已撤销，相关业务按剩余会话复核。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
public record SessionsRevokedEvent(UUID userId) { }
