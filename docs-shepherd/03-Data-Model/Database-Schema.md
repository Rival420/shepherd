---
tags: [data, schema]
---

# Database Schema

**Cloudflare D1** (SQLite semantics). Migrations are plain SQL files in `server/migrations/`, applied with `wrangler d1 migrations apply` (versioned, forward-only). This page describes the **logical** schema — the migration files are authoritative once code exists ([[Documentation-Rules]]).

> [!note] D1 specifics that matter here
> - Multi-statement writes use `env.DB.batch()` — atomic, one round trip. The check-in handler commits results + `last_seen` + alert transitions in a single batch.
> - Free tier: 500 MB per database → retention pruning is load-bearing ([[Server]]).
> - Time Travel gives 7-day (free) / 30-day (paid) point-in-time recovery — part of the backup story ([[Deployment]]).

## Tables

### `agents`
| Column | Type | Notes |
|---|---|---|
| id | TEXT PK | `a_` + ULID |
| name | TEXT | display name, defaults to hostname |
| hostname | TEXT | as reported |
| os, kernel, agent_version | TEXT | from `agent.info` |
| token_hash | TEXT | SHA-256 of agent token (token is 256-bit random) — see [[Security]] |
| capabilities | TEXT (JSON) | e.g. `{"docker": true, "pkg": "apt"}` |
| last_seen | TIMESTAMP | updated every check-in |
| status | TEXT | `active` / `paused` / `revoked` |
| auto_security_updates | INTEGER | opt-in auto patching flag (D-017) |
| created_at | TIMESTAMP | |

### `agent_tags`
`(agent_id, tag)` — tag targeting for jobs and alert overrides. See [[Job-System]].

### `enroll_tokens`
| Column | Notes |
|---|---|
| token_hash, uses_left, expires_at, created_at | limited-use enrollment — see [[Security]] |

### `jobs`
| Column | Type | Notes |
|---|---|---|
| id | TEXT PK | `j_` + ULID |
| agent_id | TEXT FK | |
| type | TEXT | catalog name, see [[Job-System]] |
| params | TEXT (JSON) | |
| status | TEXT | `queued` / `delivered` / `done` / `error` / `timeout` / `unsupported` |
| origin | TEXT | `schedule:<id>` or `adhoc:<admin>` |
| queued_at, delivered_at, reported_at | TIMESTAMP | |
| result_error | TEXT | when failed |

Large result payloads do **not** live here — they're decomposed into the typed tables below; raw payloads of the last 14 days go to `job_results_raw` for debugging — **except** successful `metrics.collect`/`docker.inspect`/`cve.check` results, which are only stored typed ([[Decision-Log|D-015]] row-write budget).

### `schedules`
| Column | Notes |
|---|---|
| id, job_type, params | what to run |
| interval_s, next_due_at | interval-only in v1 ([[Decision-Log|D-011]]); `next_due_at` is scheduler state |
| target | `all`, `agent:<id>`, or `tag:<tag>` |
| enabled | |

Seeded defaults (migration 0002): `metrics.collect` every 60 s, `agent.info` daily — targets `all`.

### `metrics` (time series)
| Column | Notes |
|---|---|
| agent_id, ts | composite PK |
| cpu_pct, cpu_steal, load1, mem_total, mem_used, mem_available, swap_used, worst_disk_pct | numeric columns for the hot values (overview + charts) |
| detail | JSON: full `metrics.collect` payload (per-core, disks[], net[], top_procs) — see [[Monitoring-Metrics]] |

Downsampled twin table `metrics_5m` (avg/min/max) after 48 h. Nightly pruning per retention config ([[Server]]).

### `image_updates` (per agent — one row)
`agent_id (PK), updates_available, data (docker.checkupdates payload JSON), checked_at` — [[Milestone-6]] 6.1, D-016.

### `containers_snapshot` (current state per agent — one row)
`agent_id (PK), running, total, data (full docker.inspect payload JSON), updated_at` — replaced per sample. Was a per-container table; collapsed to one row to kill ~110 row-writes/min on docker-heavy agents ([[Decision-Log|D-015]]).

### `container_events` (7-day state-change history)
`agent_id, container_name, from_state, to_state, ts` — feeds the timeline & [[Alerting]].

### `updates` (current snapshot per agent)
`agent_id, package_manager, total_count, security_count, reboot_required, packages (JSON), checked_at` — see [[Update-Management]].

### `cve_scans` (per agent — one row)
`agent_id (PK), data (cve.check payload JSON), total_count, kev_count, critical_count, unscored_count (lookup pending), unrated_count (nobody rated it), notable (JSON: exploited/critical only), eval_pending, checked_at` — [[CVE-Warnings]], D-022.

### `cve_info` (fleet-wide CVSS cache)
`cve (PK), score, priority (Ubuntu's rating, when unscored), checked_at` — `checked_at IS NULL` = lookup pending. Unreferenced rows are dropped nightly; scores refresh monthly, missing ones daily.

### `kev`
`cve (PK)` — ids in the CISA Known Exploited Vulnerabilities catalog. Next refresh time: `settings['kev.next_refresh_at']`.

### `alerts`
| Column | Notes |
|---|---|
| id, rule, agent_id, subject | subject = mount / container name / '' for agent-level |
| severity | `warning` / `critical` |
| state | `firing` / `acknowledged` / `resolved` |
| fired_at, resolved_at, acked_at | |
| clearing_since | condition clear since ts — 5-min flap damping ([[Decision-Log|D-013]]) |
| last_notified_at | drives 6 h critical reminders |
| message | rendered text |

Unique open-alert index on `(rule, agent_id, subject) WHERE state != 'resolved'` — dedup, see [[Alerting]].
The `updates` table additionally carries `security_since` / `reboot_since` markers for the day-scale rules.

### `alert_rules_overrides`
`(scope, scope_id, rule, params JSON)` — per-agent/per-tag threshold overrides.

### `settings`
Key-value for runtime-configurable, non-secret settings: notifier configs (minus secrets — those are Worker secrets, see [[Security]]), retention overrides, schedule defaults. No admin credentials — auth is Cloudflare Access. See [[Configuration]].

## Conventions

- IDs: prefixed ULIDs (`a_`, `j_`) — sortable, unambiguous in logs
- Timestamps: UTC, ISO-8601 in API, INTEGER unix-epoch in D1
- JSON columns only for cold/variable data; anything filtered or graphed gets a real column

Related: [[API-Reference]] · [[Server]]
