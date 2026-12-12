package com.lycansync.api.group.event;

import java.util.UUID;

/**
 * 仅群资料或成员资料变化，不影响聊天记录和群成员资格。
 *
 * @author Wreckloud
 * @since 2026-12-12
 */
public record GroupDetailsChangedEvent(UUID groupId) { }
