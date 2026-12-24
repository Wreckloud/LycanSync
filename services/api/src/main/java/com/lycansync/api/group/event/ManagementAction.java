package com.lycansync.api.group.event;

import java.util.UUID;

/**
 * 需随本次群组或账号变更一同保存的管理记录。
 * @author Wreckloud
 * @since 2026-12-24
 */
public record ManagementAction(UUID actor, UUID target, String action, UUID related) { }
