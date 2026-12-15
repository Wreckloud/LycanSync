-- 旧凭据的创建时间未知，保留空值供隐私偏好迁移识别。
ALTER TABLE auth_session
    DROP CONSTRAINT auth_session_user_id_key,
    ADD COLUMN id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
    ADD COLUMN created_at TIMESTAMPTZ,
    ADD COLUMN last_used_at TIMESTAMPTZ,
    ADD COLUMN device_name VARCHAR(40);
ALTER TABLE auth_session ALTER COLUMN created_at SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE auth_session ALTER COLUMN last_used_at SET DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX ix_auth_session_user ON auth_session(user_id);

-- 会话删除后仍须识别旧的服主找回请求。摘要含本次恢复密码的盐，不能登录。
CREATE TABLE auth_owner_recovery_receipt (
    token_hash CHAR(64) PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL
);
