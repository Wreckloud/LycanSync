package com.lycansync.api.rtc.model;

import java.time.Instant;
import java.util.UUID;

/**
 * 账号本次入房的授权。代次由服务器生成，连接 SID 由媒体服务确认。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
public record VoiceSession(UUID userId, long version, State state, UUID sessionId, UUID groupId,
                           UUID roomKey, UUID operationId, UUID generation, Instant issuedAt, Instant changedAt,
                           String roomSid, String participantSid, boolean cancelled, int admissions) {

    public enum State { IDLE, STOPPING, WAITING, GRANTING, ACTIVE }

    public String identity() {
        return "user-" + userId + ":" + generation;
    }
}
