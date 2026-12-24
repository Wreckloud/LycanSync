package com.lycansync.api.group;

import com.lycansync.api.chat.service.ChatSystemNoticeService;
import com.lycansync.api.group.event.GroupChangedEvent;
import com.lycansync.api.group.mapper.GroupMapper;
import lombok.RequiredArgsConstructor;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.transaction.annotation.Transactional;

import java.time.Clock;
import java.time.Instant;
import java.util.UUID;

/**
 * 为非邀请场景构建群成员及对应的加入消息，仅在测试上下文导入。
 * @author Wreckloud
 * @since 2026-12-24
 */
@RequiredArgsConstructor
public class GroupMembershipFixture {
    private final GroupMapper groups;
    private final Clock clock;
    private final ChatSystemNoticeService notices;
    private final ApplicationEventPublisher events;

    @Transactional
    public void join(String groupId, UUID userId) {
        join(UUID.fromString(groupId), userId);
    }

    @Transactional
    public void join(UUID groupId, UUID userId) {
        Instant now = clock.instant();
        if (groups.lockOwner(groupId) == null) throw new IllegalStateException("测试群不存在");
        if (groups.addMember(groupId, userId, now) == 0) return;
        groups.touchGroup(groupId, now);
        notices.memberJoined(groupId, userId, now);
        events.publishEvent(new GroupChangedEvent(groupId, false));
    }
}
