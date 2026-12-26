-- Migration 0007: container snapshot as one row per agent (D-015).
-- The per-container table cost ~110 row-writes per docker-heavy agent per
-- minute (delete-all + reinsert every sample) — 100k+ rows/day. The snapshot
-- is only ever read whole per agent, so store it as a single JSON row with
-- the two counts the fleet overview needs as real columns.

CREATE TABLE containers_snapshot (
  agent_id TEXT PRIMARY KEY REFERENCES agents (id),
  running INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,          -- full DockerInspectResult payload (JSON)
  updated_at INTEGER NOT NULL
);

DROP TABLE containers;
