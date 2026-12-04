ALTER TABLE chat_message
    ADD COLUMN reply_to_message_id UUID,
    ADD CONSTRAINT ck_chat_message_reply_to_other CHECK (reply_to_message_id <> id);
