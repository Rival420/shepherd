---
tags: [architecture, server, cloudflare]
---

# Server

The Shepherd server is a **Cloudflare Worker** (TypeScript) — no VM, no container, no OS to patch. State lives in **D1** (Cloudflare's SQLite-compatible database); recurring work runs on **Cron Triggers**; the dashboard is served as static assets from the same Worker. Deployed with `wrangler deploy` ([[Deployment]]).

## Responsibilities

| Area | What it does | Runs in |
|---|---|---|
| Fleet registry | Tracks enrolled agents, metadata (name, tags, OS), `last_seen` | `fetch()` handler |
| Result ingestion | Validates results against `schema/`, stores in D1 atomically | `fetch()` (check-in) |
| Ingest-time alerting | Threshold rules evaluated on fresh data ([[Alerting]]) | `fetch()` (check-in) |
| Job scheduling | Enqueues due recurring jobs; coalesces for offline agents | `scheduled()` (cron, every minute) |
| Absence alerting | Agent-offline detection | `scheduled()` (cron, every minute) |
| Retention | Downsampling + pruning per retention config | `scheduled()` (cron, nightly) |
| Dashboard | Web UI: fleet overview, per-VPS detail, containers, updates, alerts | static assets |
| API | JSON HTTP API for agents and the dashboard. See [[API-Reference]] | `fetch()` handler |

## Worker layout

```
server/
├── wrangler.jsonc        # bindings: D1, assets, crons, vars — see Configuration
├── src/
│   ├── index.ts          # fetch() + scheduled() entrypoints, router
│   ├── api/              # handlers: agent endpoints + dashboard endpoints
│   ├── store/            # D1 access layer (prepared statements, batch writes)
│   ├── scheduler/        # due-job computation, coalescing
│   ├── cve/              # CVE ingest, severity + KEV lookups, evaluation
│   ├── alerts/           # rule evaluation + notifier integrations
│   └── generated/        # TS types generated from ../schema (do not edit)
├── migrations/           # D1 migrations (wrangler d1 migrations)
└── public/               # dashboard static assets
```

## Cron Triggers

> [!note] Crons are UTC-only and free tier allows max 3 per Worker — the design uses exactly 2.

| Cron | Schedule | Work |
|---|---|---|
| `* * * * *` | every minute | Enqueue due scheduled jobs (+ requeue stale deliveries, D-011); check `last_seen` for offline alerts (M4); send pending re-notifications (M4); refresh the KEV list, look up CVE severities and evaluate CVE alerts ([[CVE-Warnings]]) |
| `0 3 * * *` | nightly 03:00 UTC | Downsample metrics > 48 h old into `metrics_5m` (avg/min/max, kept 30 d), then prune per retention (raw metrics, job log, container events, resolved alerts). Backup = Time Travel + manual export, D-014 ([[Deployment]]) |

Cron delivery is at-least-once → all cron work must be idempotent (the enqueue step coalesces; pruning is naturally idempotent).

## Scheduler behavior

- Default schedules (configurable per agent/tag, see [[Configuration]]):
  - `metrics.collect` — every 60s
  - `docker.inspect` — every 60s (only if agent reports Docker present)
  - `updates.check` — daily at 06:00 UTC
- The scheduler **enqueues** jobs; delivery happens when the agent checks in. If an agent is offline, stale scheduled jobs of the same type are **coalesced** (only the latest matters).
- Ad-hoc jobs (e.g. "refresh now" button, `updates.apply`) go to the front of the queue and are delivered on the agent's next poll (≤ one poll interval, ~30 s — [[Decision-Log|D-010]]).

## Result retention

| Data | Retention (default) |
|---|---|
| Metrics history | 30 days, downsampled to 5-min resolution after 48h |
| Container snapshots | Current + 7 days of state changes |
| Update check results | Current snapshot only |
| Job execution log | 14 days |
| Alerts | 90 days |

> [!warning] Retention is not optional
> D1 free tier caps a database at **500 MB** (10 GB paid). The nightly pruning cron is what keeps a small fleet comfortably inside the free tier. Estimate: 5 agents ≈ single-digit MB/day of raw metrics before downsampling.

## Platform limits that shape the design

| Limit | Impact |
|---|---|
| CPU time 10 ms/invocation (free) | Check-in handler must stay lean: validate → `batch()` write → compute due jobs → respond. No heavy aggregation at ingest; charts aggregate at read time or via the nightly cron |
| D1 batch is atomic | One `batch()` per check-in = results + `last_seen` + alert state updates commit together |
| Subrequests 50/invocation (free) | Notifier fan-out is fine (few channels); no chatty per-row external calls |
| Crons UTC-only | All schedule expressions documented in UTC ([[Configuration]]) |

## Non-goals

- Horizontal scaling / HA — Cloudflare handles availability; a single Worker + D1 is plenty for a personal fleet
- Multi-user auth — dashboard sits behind Cloudflare Access, single-admin (see [[Security]])

Related: [[Architecture-Overview]] · [[Database-Schema]] · [[Deployment]] · [[Configuration]]
