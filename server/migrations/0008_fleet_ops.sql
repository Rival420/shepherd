-- Migration 0008: Milestone 6 fleet operations
-- Image update detection (D-016) + auto security patching opt-in (D-017)

-- One row per agent (D-015 lesson): full docker.checkupdates payload + the
-- count the fleet overview needs.
CREATE TABLE image_updates (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  updates_available INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);

ALTER TABLE agents ADD COLUMN auto_security_updates INTEGER NOT NULL DEFAULT 0;

INSERT INTO schedules (id, job_type, params, interval_s, target, enabled, next_due_at) VALUES
  ('s_image_updates', 'docker.checkupdates', '{}', 86400, 'all', 1, 0);
