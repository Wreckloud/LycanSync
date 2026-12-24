-- 已激活服务器保留旧策略。旧共享码没有签发人，不能继承注册权限。
ALTER TABLE system_state ALTER COLUMN group_owners_can_invite_new_accounts SET DEFAULT TRUE;
UPDATE system_state SET group_owners_can_invite_new_accounts = TRUE WHERE initialized_at IS NULL;
ALTER TABLE chat_group DROP COLUMN invite_code;

ALTER TABLE auth_access_link
    ADD COLUMN use_limit SMALLINT NOT NULL DEFAULT 1,
    ADD COLUMN use_count SMALLINT NOT NULL DEFAULT 0,
    ADD COLUMN registration_allowed BOOLEAN NOT NULL DEFAULT TRUE,
    ADD CONSTRAINT ck_access_link_uses CHECK (use_limit BETWEEN 1 AND 10 AND use_count BETWEEN 0 AND use_limit);
UPDATE auth_access_link SET use_count = 1 WHERE consumed_at IS NOT NULL;
CREATE UNIQUE INDEX ix_current_group_invite ON auth_access_link(invite_group_id, creator_id)
    WHERE invite_group_id IS NOT NULL AND use_limit > 1 AND consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE group_invitation_use (
    link_id UUID NOT NULL REFERENCES auth_access_link(id) ON DELETE CASCADE,
    use_number SMALLINT NOT NULL,
    user_id UUID NOT NULL REFERENCES app_user(id),
    used_at TIMESTAMPTZ NOT NULL,
    redemption_key_hash CHAR(64),
    PRIMARY KEY(link_id, use_number),
    UNIQUE(link_id, redemption_key_hash)
);
INSERT INTO group_invitation_use(link_id, use_number, user_id, used_at, redemption_key_hash)
SELECT id, 1, result_user_id, consumed_at, redemption_key_hash FROM auth_access_link
WHERE invite_group_id IS NOT NULL AND consumed_at IS NOT NULL AND result_user_id IS NOT NULL;
