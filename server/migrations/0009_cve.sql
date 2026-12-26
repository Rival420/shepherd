-- Migration 0009: CVE warnings (D-022)
-- docs-shepherd/02-Features/CVE-Warnings.md

-- One row per agent: the cve.check payload plus what the last evaluation found.
CREATE TABLE cve_scans (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  data TEXT NOT NULL,                        -- JSON: CveCheckResult
  total_count INTEGER NOT NULL DEFAULT 0,    -- distinct CVEs fixed by pending updates
  kev_count INTEGER NOT NULL DEFAULT 0,
  critical_count INTEGER NOT NULL DEFAULT 0,
  unscored_count INTEGER NOT NULL DEFAULT 0, -- severity lookup still pending
  notable TEXT NOT NULL DEFAULT '[]',        -- JSON: known-exploited or critical ones only
  eval_pending INTEGER NOT NULL DEFAULT 1,
  checked_at INTEGER NOT NULL
);

-- Fleet-wide severity cache, filled gradually by the minute cron.
CREATE TABLE cve_info (
  cve TEXT PRIMARY KEY,
  score REAL,                                -- CVSS base score, NULL = unknown
  checked_at INTEGER                         -- NULL = lookup pending
);
-- Entries sort by rowid = insertion order, so kernels (listed last) wait their turn.
CREATE INDEX idx_cve_info_pending ON cve_info (checked_at) WHERE checked_at IS NULL;

-- CISA Known Exploited Vulnerabilities catalog (ids only).
CREATE TABLE kev (cve TEXT PRIMARY KEY) WITHOUT ROWID;

INSERT INTO schedules (id, job_type, params, interval_s, target, enabled, next_due_at) VALUES
  ('s_cve', 'cve.check', '{}', 86400, 'all', 1, 0);
