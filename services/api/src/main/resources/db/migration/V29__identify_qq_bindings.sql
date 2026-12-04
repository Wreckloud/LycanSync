ALTER TABLE auth_qq_identity ADD COLUMN binding_id UUID NOT NULL DEFAULT gen_random_uuid();
