ALTER TABLE chat_message
    DROP CONSTRAINT ck_chat_message_type,
    ADD CONSTRAINT ck_chat_message_type CHECK (
        type IN ('TEXT', 'IMAGE', 'FILE', 'STICKER', 'MEMBER_JOINED', 'OWNER_CHANGED', 'GROUP_RENAMED')
    );

DROP INDEX ix_chat_message_unread;
CREATE INDEX ix_chat_message_unread
    ON chat_message (group_id, COALESCE(delivery_sequence, sequence_number))
    WHERE deletion_sequence IS NULL AND type IN ('TEXT', 'IMAGE', 'FILE', 'STICKER');
