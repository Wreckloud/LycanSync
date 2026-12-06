ALTER TABLE chat_message
    ADD COLUMN deletion_sequence BIGINT,
    ADD COLUMN deleted_upload_id UUID,
    DROP CONSTRAINT ck_chat_message_content_valid,
    ADD CONSTRAINT ck_chat_message_content_valid CHECK (
        char_length(content) <= 2000 AND (type <> 'TEXT' OR btrim(content) <> '' OR deletion_sequence IS NOT NULL)
    );
CREATE UNIQUE INDEX uq_chat_message_deletion_sequence
    ON chat_message (group_id, deletion_sequence) WHERE deletion_sequence IS NOT NULL;
CREATE INDEX ix_chat_message_deleted_upload
    ON chat_message (group_id, sender_user_id, deleted_upload_id) WHERE deleted_upload_id IS NOT NULL;
