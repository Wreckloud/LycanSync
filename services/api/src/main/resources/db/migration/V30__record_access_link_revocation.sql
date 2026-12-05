ALTER TABLE auth_access_link
    ADD COLUMN revoked_by UUID REFERENCES app_user(id) ON DELETE SET NULL,
    ADD COLUMN revocation_reason VARCHAR(24),
    ADD CONSTRAINT ck_auth_access_link_revocation_reason CHECK (
        revocation_reason IS NULL OR (revoked_at IS NOT NULL
            AND revocation_reason IN ('MANUAL', 'REPLACED', 'ACCOUNT_CLOSED', 'OWNER_TRANSFERRED'))
    ),
    ADD CONSTRAINT ck_auth_access_link_revoker CHECK (
        revoked_by IS NULL OR revocation_reason IS NOT DISTINCT FROM 'MANUAL'
    );
