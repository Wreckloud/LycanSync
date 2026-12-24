ALTER TABLE app_user
    ADD COLUMN restriction_reason VARCHAR(100),
    ADD COLUMN downloads_blocked BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN appeal VARCHAR(300),
    ADD CONSTRAINT ck_account_restriction CHECK (
        (restriction_reason IS NULL AND NOT downloads_blocked AND appeal IS NULL)
        OR (restriction_reason IS NOT NULL AND NOT administrator AND banned_at IS NULL AND deleted_at IS NULL)
    );
