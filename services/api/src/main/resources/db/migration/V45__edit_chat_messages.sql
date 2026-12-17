ALTER TABLE chat_message
    ADD COLUMN edit_sequence BIGINT,
    ADD COLUMN edited_at TIMESTAMPTZ;

CREATE UNIQUE INDEX uq_chat_message_edit_sequence ON chat_message (group_id, edit_sequence)
    WHERE edit_sequence IS NOT NULL;
