-- Migration 0006: 5-minute downsampled metrics (Milestone 5)
-- Raw samples stay 48 h; the nightly cron folds older rows into 5-min buckets
-- (avg + min/max for CPU and disk) kept 30 days — docs-shepherd/02-Features/Monitoring-Metrics.md

CREATE TABLE metrics_5m (
  agent_id TEXT NOT NULL,
  ts INTEGER NOT NULL,              -- bucket start, aligned to 300 s
  cpu_avg REAL NOT NULL DEFAULT 0,
  cpu_min REAL NOT NULL DEFAULT 0,
  cpu_max REAL NOT NULL DEFAULT 0,
  steal_avg REAL NOT NULL DEFAULT 0,
  load1_avg REAL NOT NULL DEFAULT 0,
  mem_total INTEGER NOT NULL DEFAULT 0,
  mem_used_avg INTEGER NOT NULL DEFAULT 0,
  mem_available_avg INTEGER NOT NULL DEFAULT 0,
  swap_used_avg INTEGER NOT NULL DEFAULT 0,
  disk_avg REAL NOT NULL DEFAULT 0,
  disk_max REAL NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL,
  PRIMARY KEY (agent_id, ts)
);
