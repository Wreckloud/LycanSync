ALTER TABLE server_management_event ADD COLUMN related_id UUID;

-- 邀请本身已持久化。按实际发生的时间读出，过期无须后台逐行改写。
CREATE VIEW server_action_history AS
SELECT actor_id, target_id, related_id, action, reason, created_at, id::text AS sort_key
FROM server_management_event
UNION ALL
SELECT creator_id, invite_group_id, target_id,
       CASE WHEN kind = 'RECOVERY' THEN 'CREATE_RECOVERY' ELSE 'CREATE_INVITE' END,
       NULL, created_at, id::text
FROM auth_access_link WHERE kind IN ('INVITE', 'RECOVERY')
UNION ALL
SELECT revoked_by, invite_group_id, creator_id, 'REVOKE_INVITE', revocation_reason, revoked_at, id::text
FROM auth_access_link WHERE revoked_at IS NOT NULL AND kind = 'INVITE' AND revoked_at < expires_at
UNION ALL
SELECT NULL, invite_group_id, creator_id, 'EXPIRE_INVITE', NULL, expires_at, id::text
FROM auth_access_link WHERE kind = 'INVITE' AND expires_at <= now()
    AND consumed_at IS NULL AND (revoked_at IS NULL OR revoked_at >= expires_at)
UNION ALL
SELECT u.user_id, l.invite_group_id, l.creator_id, 'JOIN_GROUP',
       CASE WHEN u.use_number = l.use_limit THEN 'EXHAUSTED' END, u.used_at, l.id::text || u.use_number
FROM group_invitation_use u JOIN auth_access_link l ON l.id = u.link_id
UNION ALL
SELECT result_user_id, NULL, creator_id,
       CASE WHEN kind = 'RECOVERY' THEN 'USE_RECOVERY' ELSE 'USE_INVITE' END, NULL, consumed_at, id::text
FROM auth_access_link WHERE invite_group_id IS NULL AND kind IN ('INVITE', 'RECOVERY') AND consumed_at IS NOT NULL
UNION ALL
SELECT NULL, invite_group_id, creator_id, 'REDEEM_FAILED', NULL, last_failure_at, id::text
FROM auth_access_link WHERE last_failure_at IS NOT NULL AND kind IN ('INVITE', 'RECOVERY');

CREATE TABLE server_usage_daily (
    day DATE PRIMARY KEY,
    active_accounts INTEGER NOT NULL DEFAULT 0,
    uploaded_bytes BIGINT NOT NULL DEFAULT 0,
    downloaded_bytes BIGINT NOT NULL DEFAULT 0,
    peak_voice INTEGER,
    peak_shares INTEGER
);

CREATE TABLE server_active_account (
    day DATE NOT NULL,
    user_id UUID NOT NULL,
    PRIMARY KEY(day, user_id)
);
