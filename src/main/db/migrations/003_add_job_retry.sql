-- Migration 003 (documentation copy; the executed SQL is embedded in src/main/db/index.ts).
-- Lets a failed job be retried: provider_job_id resumes work already submitted to the
-- provider, speaker_hint repeats the speaker count chosen at start.
ALTER TABLE jobs ADD COLUMN provider_job_id TEXT;
ALTER TABLE jobs ADD COLUMN speaker_hint TEXT;

PRAGMA user_version = 3;
