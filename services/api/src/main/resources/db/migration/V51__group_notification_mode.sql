-- 升级时保留已有成员的提醒习惯，首次加入和重新入群使用新默认值。
ALTER TABLE group_member ADD COLUMN notification_mode VARCHAR(12) NOT NULL DEFAULT 'ALL'
    CHECK (notification_mode IN ('ALL', 'PRIORITY', 'MUTED'));
ALTER TABLE group_member ALTER COLUMN notification_mode SET DEFAULT 'PRIORITY';
