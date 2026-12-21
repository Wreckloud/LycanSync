-- 老绑定在下一次确认 QQ 授权时补齐，解绑和注销时随原记录一起释放。
ALTER TABLE auth_qq_identity ADD COLUMN union_id VARCHAR(64) COLLATE "C" UNIQUE
    CHECK (octet_length(union_id) BETWEEN 36 AND 64);
