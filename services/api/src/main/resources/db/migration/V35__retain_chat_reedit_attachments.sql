ALTER TABLE chat_file_attachment ADD COLUMN storage_id UUID;
CREATE UNIQUE INDEX uq_chat_file_attachment_storage_id ON chat_file_attachment ((COALESCE(storage_id, id)));

CREATE TABLE chat_message_reedit (
    message_id UUID PRIMARY KEY REFERENCES chat_message(id) ON DELETE CASCADE,
    key_hash TEXT NOT NULL,
    session_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    claimed BOOLEAN NOT NULL DEFAULT FALSE,
    sent_message_id UUID
);
CREATE INDEX ix_chat_message_reedit_expires_at ON chat_message_reedit (expires_at);
