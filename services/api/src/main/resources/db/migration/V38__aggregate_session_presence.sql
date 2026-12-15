-- 心跳与登录同寿命。保留结束后的运行标识和序号，拒绝晚到的在线请求。
ALTER TABLE auth_session
    ADD COLUMN presence_run_id UUID,
    ADD COLUMN presence_sequence BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN presence_status VARCHAR(16) CHECK (presence_status IN ('ONLINE', 'AWAY', 'OFFLINE')),
    ADD COLUMN presence_seen_at TIMESTAMPTZ,
    ADD COLUMN activity_type VARCHAR(16) CHECK (activity_type IN ('GAME', 'MUSIC')),
    ADD COLUMN activity_name VARCHAR(80);

CREATE INDEX ix_session_presence_expiry ON auth_session(presence_seen_at)
    WHERE presence_status IN ('ONLINE', 'AWAY');

-- 旧离线记录无法区分关机和隐身。版本 0 等待原设备迁移或用户明确修改。
ALTER TABLE user_presence
    ADD COLUMN privacy_version BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN invisible BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN activity_session_id UUID,
    ADD COLUMN activity_seen_at TIMESTAMPTZ;

INSERT INTO user_presence(user_id, status, show_activity, show_last_online)
SELECT id, 'OFFLINE', FALSE, FALSE FROM app_user WHERE deleted_at IS NULL
ON CONFLICT (user_id) DO NOTHING;
