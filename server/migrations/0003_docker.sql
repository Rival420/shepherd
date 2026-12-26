-- Migration 0003: Docker monitoring (Milestone 2)
-- Logical schema: docs-shepherd/03-Data-Model/Database-Schema.md

-- Current container state per agent — fully replaced on every docker.inspect ingest.
CREATE TABLE containers (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  container_id TEXT NOT NULL,
  name TEXT NOT NULL,
  image TEXT NOT NULL,
  state TEXT NOT NULL,
  health TEXT NOT NULL DEFAULT 'none',
  restart_count INTEGER NOT NULL DEFAULT 0,
  cpu_pct REAL NOT NULL DEFAULT 0,
  mem_used INTEGER NOT NULL DEFAULT 0,
  mem_limit INTEGER NOT NULL DEFAULT 0,
  ports TEXT NOT NULL DEFAULT '[]',
  compose_project TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, container_id)
);

-- 7-day state-change history (pruned by the nightly cron); 'removed' is a
-- synthetic to_state for containers that disappeared between samples.
CREATE TABLE container_events (
  agent_id TEXT NOT NULL REFERENCES agents (id),
  container_name TEXT NOT NULL,
  from_state TEXT NOT NULL,
  to_state TEXT NOT NULL,
  ts INTEGER NOT NULL
);

CREATE INDEX idx_container_events_agent_ts ON container_events (agent_id, ts);

-- Latest docker.inspect raw payload lookup (host info: version, system df)
CREATE INDEX idx_job_results_raw_agent_type ON job_results_raw (agent_id, type, reported_at);

INSERT INTO schedules (id, job_type, params, interval_s, target, enabled, next_due_at) VALUES
  ('s_docker', 'docker.inspect', '{}', 60, 'all', 1, 0);
