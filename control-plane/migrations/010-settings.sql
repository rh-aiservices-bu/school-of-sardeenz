-- Runtime settings store (ADR-045 Decision 7, #417). The `settings` table has existed since
-- 001-initial-schema.sql (key, value jsonb, updated_at) and was never read or written until now;
-- this migration adds the asserted actor (ADR-035) of the last write. The CREATE is a no-op on
-- every database that ran 001 and only documents the full shape.
CREATE TABLE IF NOT EXISTS settings (
    key        text PRIMARY KEY,
    value      jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by text
);
ALTER TABLE settings ADD COLUMN IF NOT EXISTS updated_by text;
