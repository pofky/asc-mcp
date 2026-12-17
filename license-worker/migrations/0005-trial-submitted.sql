-- 1.15: a trial covers one release. When a trial key first submits a version to
-- App Review, POST /trial/submitted sets this and pulls expires_at in to
-- TRIAL_AFTER_SUBMIT_DAYS from then. NULL means the trial has not submitted yet.
-- Additive: nothing reads it until the worker that writes it is deployed, and
-- /trial/submitted answers { ok: false } without it.
ALTER TABLE licenses ADD COLUMN trial_submitted_at TEXT;
