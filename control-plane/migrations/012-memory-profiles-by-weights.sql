-- Phase 1 measured memory profiles keyed by weights location (#449).
-- The prior table (001) was keyed by model_name and never written or read — drop/recreate is safe.
-- Keep table name `memory_profiles` so harness TRUNCATE stays unchanged.
-- DROP is one-time: 001 table was never populated; version 012 is gated by schema_migrations PK.
DROP TABLE IF EXISTS memory_profiles;
CREATE TABLE memory_profiles (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    weights_path    text NOT NULL,
    runner_type     text NOT NULL,
    engine_args     text[] NOT NULL DEFAULT '{}',
    tensor_parallel integer NOT NULL DEFAULT 1,
    device_type     text NOT NULL,
    device_count    integer NOT NULL DEFAULT 1,
    loaded_bytes    bigint,
    peak_bytes      bigint NOT NULL,
    samples         integer NOT NULL DEFAULT 0,
    measured_at     timestamptz NOT NULL DEFAULT now(),
    source          text NOT NULL DEFAULT 'nvml',
    UNIQUE (weights_path, runner_type, engine_args, tensor_parallel, device_type)
);
CREATE INDEX idx_memory_profiles_weights ON memory_profiles (weights_path);
