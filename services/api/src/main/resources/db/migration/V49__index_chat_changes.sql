-- 增量查询只扫描上次确认后发生过修改、交付或删除的旧消息。
CREATE INDEX ix_chat_message_changes ON chat_message
    (group_id, GREATEST(edit_sequence, delivery_sequence, deletion_sequence))
    WHERE GREATEST(edit_sequence, delivery_sequence, deletion_sequence) IS NOT NULL;
