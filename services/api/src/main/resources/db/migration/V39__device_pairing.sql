CREATE TABLE auth_device_pairing (
    id UUID PRIMARY KEY,
    code CHAR(8) NOT NULL UNIQUE,
    check_code CHAR(4) NOT NULL,
    proof_hash CHAR(64) NOT NULL UNIQUE,
    device_name VARCHAR(40) NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    approved_session_id UUID,
    approved_as_owner BOOLEAN,
    consumed BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX ix_device_pairing_expiry ON auth_device_pairing(expires_at);
