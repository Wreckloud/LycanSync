ALTER TABLE system_state
    DROP CONSTRAINT ck_owner_recovery_pair,
    DROP COLUMN owner_recovery_user_id,
    DROP COLUMN owner_recovery_hash;
