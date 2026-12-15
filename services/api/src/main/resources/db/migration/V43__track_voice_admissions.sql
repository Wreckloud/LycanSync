-- 只需区分尚未放行、唯一放行和多次放行。旧代次没有完整证据，按多次处理。
ALTER TABLE rtc_voice_session ADD COLUMN admissions INTEGER NOT NULL DEFAULT 2
    CHECK (admissions BETWEEN 0 AND 2);
