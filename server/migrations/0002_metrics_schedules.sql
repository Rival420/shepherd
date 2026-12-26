-- Migration 0002: metrics time series, tags, recurring schedules (Milestone 1)
-- Logical schema: docs-shepherd/03-Data-Model/Database-Schema.md

CREATE TABLE metrics (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  ts INTEGER NOT NULL,                       -- unix seconds, ingest time
  cpu_pct REAL NOT NULL,
  cpu_steal REAL NOT NULL DEFAULT 0,
  load1 REAL NOT NULL DEFAULT 0,
  mem_total INTEGER NOT NULL DEFAULT 0,
  mem_used INTEGER NOT NULL DEFAULT 0,
  mem_available INTEGER NOT NULL DEFAULT 0,
  swap_used INTEGER NOT NULL DEFAULT 0,
  worst_disk_pct REAL NOT NULL DEFAULT 0,    -- hot column for the fleet overview
  detail TEXT NOT NULL,                      -- full metrics.collect payload (JSON)
  PRIMARY KEY (agent_id, ts)
);

CREATE TABLE agent_tags (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  tag TEXT NOT NULL,
  PRIMARY KEY (agent_id, tag)
);

-- Recurring schedules, expanded to per-agent jobs by the minute cron.
-- v1 is interval-based only (no cron_expr) — see Decision-Log D-011.
CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  interval_s INTEGER NOT NULL,
  target TEXT NOT NULL,                      -- 'all' | 'agent:<id>' | 'tag:<tag>'
  enabled INTEGER NOT NULL DEFAULT 1,
  next_due_at INTEGER NOT NULL DEFAULT 0     -- unix seconds; 0 = due immediately
);

-- Default schedules (docs-shepherd/04-Operations/Configuration.md)
INSERT INTO schedules (id, job_type, params, interval_s, target, enabled, next_due_at) VALUES
  ('s_metrics', 'metrics.collect', '{}', 60, 'all', 1, 0),
  ('s_agent_info', 'agent.info', '{}', 86400, 'all', 1, 0);
