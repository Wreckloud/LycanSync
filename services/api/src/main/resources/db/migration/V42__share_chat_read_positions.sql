-- 阅读进度随成员关系一起失效，重新入群不能使用上次的确认。
ALTER TABLE group_member
    ADD COLUMN membership_id UUID NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN read_sequence BIGINT NOT NULL DEFAULT 0 CHECK (read_sequence >= 0);

UPDATE group_member member
SET read_sequence = g.next_message_sequence - 1
FROM chat_group g
WHERE g.id = member.group_id;

-- 附件可能晚于后续文字交付。提醒按交付顺序，聊天记录仍按原消息顺序。
ALTER TABLE chat_message ADD COLUMN delivery_sequence BIGINT;
CREATE INDEX ix_chat_message_unread
    ON chat_message (group_id, COALESCE(delivery_sequence, sequence_number))
    WHERE deletion_sequence IS NULL AND type IN ('TEXT', 'IMAGE', 'FILE');
