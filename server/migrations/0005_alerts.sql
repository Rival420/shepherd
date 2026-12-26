-- Migration 0005: alerting (Milestone 4)
-- Lifecycle + dedup + flap damping: docs-shepherd/02-Features/Alerting.md

CREATE TABLE alerts (
  id TEXT PRIMARY KEY,               -- 'al_' + ULID
  rule TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents (id),
  subject TEXT NOT NULL DEFAULT '',  -- mount / container name / '' for agent-level
  severity TEXT NOT NULL CHECK (severity IN ('warning', 'critical')),
  state TEXT NOT NULL DEFAULT 'firing' CHECK (state IN ('firing', 'acknowledged', 'resolved')),
  message TEXT NOT NULL,
  fired_at INTEGER NOT NULL,
  clearing_since INTEGER,            -- condition clear since ts; resolves after 5 min (flap damping)
  resolved_at INTEGER,
  acked_at INTEGER,
  last_notified_at INTEGER
);

-- Dedup: one open alert per (rule, agent, subject)
CREATE UNIQUE INDEX idx_alerts_open ON alerts (rule, agent_id, subject) WHERE state != 'resolved';
CREATE INDEX idx_alerts_state ON alerts (state, fired_at);

-- Per-agent / per-tag threshold overrides (agent scope active in v1)
CREATE TABLE alert_rules_overrides (
  scope TEXT NOT NULL CHECK (scope IN ('agent', 'tag')),
  scope_id TEXT NOT NULL,
  rule TEXT NOT NULL,
  params TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (scope, scope_id, rule)
);

-- Day-scale update rules need "since when" state
ALTER TABLE updates ADD COLUMN security_since INTEGER;
ALTER TABLE updates ADD COLUMN reboot_since INTEGER;
