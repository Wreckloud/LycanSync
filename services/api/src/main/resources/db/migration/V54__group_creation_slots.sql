-- 只在非自由创建时扣减空闲额度。被占用的额度随群主归属，无单独受益人。
ALTER TABLE app_user ADD COLUMN free_group_slots INTEGER NOT NULL DEFAULT 0 CHECK (free_group_slots >= 0);
ALTER TABLE chat_group ADD COLUMN uses_group_slot BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX ix_group_slot_owner ON chat_group(owner_user_id) WHERE uses_group_slot;
ALTER TABLE server_management_event ALTER COLUMN reason TYPE VARCHAR(100);
