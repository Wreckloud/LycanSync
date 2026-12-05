ALTER TABLE system_state ADD COLUMN group_owners_can_invite_new_accounts BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE chat_group ADD COLUMN members_can_invite BOOLEAN NOT NULL DEFAULT FALSE;

-- 保留解散后的邀请记录；有群 ID 的链接始终要求原群仍存在且可加入。
ALTER TABLE auth_access_link ADD COLUMN invite_group_id UUID;
ALTER TABLE auth_access_link ADD CONSTRAINT ck_access_link_group_invite
    CHECK (invite_group_id IS NULL OR kind = 'INVITE');
CREATE INDEX ix_access_link_group_invite ON auth_access_link(invite_group_id, created_at DESC)
    WHERE invite_group_id IS NOT NULL;

ALTER TABLE auth_access_link DROP CONSTRAINT ck_auth_access_link_revocation_reason;
ALTER TABLE auth_access_link ADD CONSTRAINT ck_auth_access_link_revocation_reason CHECK (
    revocation_reason IS NULL OR (revoked_at IS NOT NULL AND revocation_reason IN (
        'MANUAL', 'REPLACED', 'ACCOUNT_CLOSED', 'OWNER_TRANSFERRED', 'INVITE_SCOPE_CHANGED'))
);
