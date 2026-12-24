-- 只保存发送时明确选择的成员标识和正文中的原标签。全员提及只占一项。
ALTER TABLE chat_message ADD COLUMN mention_targets JSONB;
ALTER TABLE group_member ADD COLUMN priority_revision BIGINT NOT NULL DEFAULT 0;

-- 单独看过的提醒不能推进普通未读。连续读到这里或退群后就无需再保存。
CREATE TABLE chat_priority_seen (
    group_id UUID NOT NULL,
    user_id UUID NOT NULL,
    message_id UUID NOT NULL REFERENCES chat_message(id) ON DELETE CASCADE,
    PRIMARY KEY (group_id, user_id, message_id),
    FOREIGN KEY (group_id, user_id) REFERENCES group_member(group_id, user_id) ON DELETE CASCADE
);
CREATE INDEX ix_chat_priority_seen_message ON chat_priority_seen(message_id);
