package com.lycansync.api.chat.model;

/**
 * 群聊中的用户消息与系统记录类型。
 *
 * @author Wreckloud
 * @since 2026-09-14
 */
public enum ChatMessageType {

    TEXT,
    IMAGE,
    STICKER,
    FILE,
    MEMBER_JOINED,
    OWNER_CHANGED,
    GROUP_RENAMED,
    GROUP_EDITED
}
