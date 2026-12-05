ALTER TABLE system_state ADD COLUMN members_can_create_groups BOOLEAN;

ALTER TABLE chat_group
    ADD COLUMN suspended_at TIMESTAMPTZ,
    ADD COLUMN suspension_reason VARCHAR(20),
    ADD CONSTRAINT ck_group_suspension CHECK (
        (suspended_at IS NULL AND suspension_reason IS NULL)
        OR (suspended_at IS NOT NULL AND suspension_reason IS NOT NULL
            AND suspension_reason IN ('SERVICE_ENDED', 'MODERATION'))
    );

ALTER TABLE app_user ADD COLUMN banned_at TIMESTAMPTZ;

-- 群解散后仍保留操作记录，目标 ID 不随群或账号删除。
CREATE TABLE server_management_event (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_id UUID NOT NULL,
    target_id UUID,
    action VARCHAR(24) NOT NULL,
    reason VARCHAR(20),
    created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX ix_server_management_target ON server_management_event(target_id, id DESC);
