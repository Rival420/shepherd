-- Migration 0004: OS update tracking (Milestone 3)
-- Logical schema: docs-shepherd/03-Data-Model/Database-Schema.md

-- Current snapshot per agent, replaced on every updates.check ingest.
CREATE TABLE updates (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  package_manager TEXT NOT NULL,
  total_count INTEGER NOT NULL DEFAULT 0,
  security_count INTEGER NOT NULL DEFAULT 0,
  reboot_required INTEGER NOT NULL DEFAULT 0,
  packages TEXT NOT NULL DEFAULT '[]',   -- JSON: PendingUpdate[]
  checked_at INTEGER NOT NULL
);

-- Daily at 06:00 UTC (next_due_at seeded to the next 06:00 boundary is
-- approximated by interval + first-run-now; drift is acceptable — D-011)
INSERT INTO schedules (id, job_type, params, interval_s, target, enabled, next_due_at) VALUES
  ('s_updates', 'updates.check', '{}', 86400, 'all', 1, 0);
