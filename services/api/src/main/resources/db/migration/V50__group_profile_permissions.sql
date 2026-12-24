ALTER TABLE chat_group ADD COLUMN members_can_edit_profile BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE chat_message
    DROP CONSTRAINT ck_chat_message_type,
    ADD CONSTRAINT ck_chat_message_type CHECK (
        type IN ('TEXT', 'IMAGE', 'FILE', 'STICKER', 'MEMBER_JOINED', 'OWNER_CHANGED', 'GROUP_RENAMED', 'GROUP_EDITED')
    );
