-- 每个账号保留最后一次操作的版本。撤销登录后仍需凭旧房间与身份精确清理媒体。
CREATE TABLE rtc_voice_session (
    user_id UUID PRIMARY KEY,
    version BIGINT NOT NULL DEFAULT 0,
    state VARCHAR(16) NOT NULL DEFAULT 'IDLE'
        CHECK (state IN ('IDLE', 'STOPPING', 'WAITING', 'GRANTING', 'ACTIVE')),
    session_id UUID,
    group_id UUID,
    room_key UUID,
    operation_id UUID,
    generation UUID,
    issued_at TIMESTAMPTZ,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    room_sid TEXT,
    participant_sid TEXT,
    cancelled BOOLEAN NOT NULL DEFAULT FALSE
);
