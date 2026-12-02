ALTER TABLE diagnostic_report ADD COLUMN automatic BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE diagnostic_automatic_upload (
    user_id UUID PRIMARY KEY REFERENCES app_user(id),
    uploaded_at TIMESTAMPTZ NOT NULL
);
