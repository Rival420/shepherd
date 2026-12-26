-- Migration 0001: core tables for Milestone 0
-- Logical schema documented in docs-shepherd/03-Data-Model/Database-Schema.md
-- Timestamps: INTEGER unix-epoch seconds (UTC).

CREATE TABLE agents (
  id TEXT PRIMARY KEY,                -- 'a_' + ULID
  name TEXT NOT NULL,                 -- display name, defaults to hostname
  hostname TEXT NOT NULL,
  os TEXT NOT NULL DEFAULT '',
  kernel TEXT NOT NULL DEFAULT '',
  agent_version TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,    -- SHA-256 hex of agent token
  capabilities TEXT NOT NULL DEFAULT '{}',
  last_seen INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
  created_at INTEGER NOT NULL
);

CREATE TABLE enroll_tokens (
  token_hash TEXT PRIMARY KEY,        -- SHA-256 hex of enrollment token
  uses_left INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,                -- 'j_' + ULID
  agent_id TEXT NOT NULL REFERENCES agents (id),
  type TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'delivered', 'done', 'error', 'timeout', 'unsupported')),
  origin TEXT NOT NULL,               -- 'schedule:<id>' or 'adhoc:<who>'
  queued_at INTEGER NOT NULL,
  delivered_at INTEGER,
  reported_at INTEGER,
  result_error TEXT
);

CREATE INDEX idx_jobs_agent_status ON jobs (agent_id, status);

-- Raw result payloads, 14-day debug retention (pruned by the nightly cron)
CREATE TABLE job_results_raw (
  job_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT,
  reported_at INTEGER NOT NULL
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
