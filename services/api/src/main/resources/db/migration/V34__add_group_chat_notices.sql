ALTER TABLE chat_message
    DROP CONSTRAINT ck_chat_message_type,
    ADD CONSTRAINT ck_chat_message_type CHECK (
        type IN ('TEXT', 'IMAGE', 'FILE', 'MEMBER_JOINED', 'OWNER_CHANGED', 'GROUP_RENAMED')
    );
