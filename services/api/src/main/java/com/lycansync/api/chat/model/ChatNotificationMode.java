package com.lycansync.api.chat.model;

/**
 * 本次入群的提醒范围，不影响消息接收和未读计数。
 *
 * @author Wreckloud
 * @since 2026-12-24
 */
public enum ChatNotificationMode {
    ALL,
    PRIORITY,
    MUTED
}
