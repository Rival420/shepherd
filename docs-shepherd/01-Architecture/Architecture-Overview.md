---
tags: [architecture]
---

# Architecture Overview

Shepherd is a **hub-and-spoke, pull-based** system. Agents initiate every connection; the server is passive toward the fleet. The server side runs entirely on **Cloudflare's edge** — there is no server machine to maintain (see [[Decision-Log|D-008]]).

```
                         ┌─────────────────────────────────────┐
                         │      CLOUDFLARE (Shepherd server)    │
                         │                                     │
   HTTPS (outbound       │  ┌───────────────────────────────┐  │
   from agents only)     │  │       Worker (TypeScript)      │  │
                         │  │  ┌─────────┐  ┌────────────┐  │  │
  ┌─────────┐   poll     │  │  │ Agent   │  │ Dashboard  │  │  │
  │ Agent 1 │───────────►│  │  │ API     │  │ API + UI   │◄─┼──┼── admin (via
  └─────────┘   results  │  │  └────┬────┘  └─────┬──────┘  │  │   Cloudflare Access)
  ┌─────────┐───────────►│  │       │   ┌─────────┘         │  │
  │ Agent 2 │            │  │  ┌────▼───▼───┐ ┌──────────┐  │  │
  └─────────┘            │  │  │ Job Queue  │ │ Alerting │──┼──┼─► ntfy / Telegram /
  ┌─────────┐───────────►│  │  │ Scheduler  │ └──────────┘  │  │   webhook / email
  │ Agent N │            │  │  └────┬───────┘               │  │
  └─────────┘            │  └───────┼───────────────────────┘  │
   (Go binaries,         │     ┌────▼────┐   ⏰ Cron Triggers  │
    systemd, no          │     │   D1    │   (schedules, stale │
    open ports)          │     │ (SQLite)│    checks, pruning) │
                         │     └─────────┘                     │
                         └─────────────────────────────────────┘
```

## Components

### Server (the shepherd) — Cloudflare Worker
TypeScript Worker + D1 database + Cron Triggers + static dashboard assets, all deployed with `wrangler deploy`. Responsibilities:
- Maintain the fleet registry (which agents exist, their status)
- Schedule recurring jobs (metrics every N seconds, update checks daily, …)
- Queue ad-hoc jobs requested from the dashboard
- Ingest and store job results (metrics history, container states, update lists)
- Evaluate alert rules and send notifications
- Serve the web dashboard and HTTP API

Details: [[Server]]

### Agent (the flock)
Single static Go binary per VPS, run as a systemd service. Responsibilities:
- Poll the server on an interval ("check-in")
- Execute received jobs from a **built-in, allowlisted job catalog**
- Report results (and errors) back
- Nothing else — no open ports, no local state beyond its config

Details: [[Agent]]

### Shared contract — `schema/`
JSON Schema files defining the check-in envelope and every job type's params/results. TS types (server) and Go structs (agent) are **generated** from these, so the two languages can't drift ([[Decision-Log|D-009]]). See [[Job-System]].

## Key architectural decisions

> [!note] Full rationale lives in the [[Decision-Log]]

| Decision | Choice | Why (short) |
|---|---|---|
| Connection direction | Agent → Server only | No inbound ports on VPSes; NAT/firewall friendly — also exactly what serverless requires |
| Server platform | Cloudflare Workers + D1 + Cron Triggers | Zero-ops, ~free at this scale, more available than anything self-hosted; no "who monitors the monitor" problem |
| Transport | HTTPS + JSON, plain polling | Boring, debuggable; ad-hoc jobs land within one poll interval (~30 s) — good enough, see D-010 |
| Job execution model | Predefined job types, not raw shell | Compromised server can't trivially own the fleet; see [[Security]] |
| Server storage | D1 (SQLite semantics) | The schema is plain SQLite; Time Travel gives point-in-time recovery |
| Languages | TypeScript (server), Go (agent) | Each platform's native fit; drift prevented by generated types from `schema/` |
| Dashboard auth | Cloudflare Access in front of dashboard routes | Don't build login/TOTP when the platform does it better; see [[Security]] |
| Docker access | Agent reads `/var/run/docker.sock` (read-only ops) | Simplest reliable way to get container truth; see [[Docker-Monitoring]] |

## Data flow (one check-in)

1. Agent `POST /api/v1/checkin` with its agent token, hostname, agent version, and any **queued job results**.
2. Worker authenticates, updates `last_seen`, stores results in D1 (one atomic `batch()`), evaluates [[Alerting|alert rules]] on the fresh data.
3. Worker responds with a (possibly empty) list of **jobs to run** — due scheduled jobs plus any ad-hoc jobs.
4. Agent executes jobs locally with timeouts, queues results.
5. Results are delivered on the next check-in (or immediately, if the job is flagged `report_now`).

Recurring work happens in the Worker's `scheduled()` handler (Cron Triggers): enqueue due jobs, fire absence-based alerts (agent offline), nightly retention pruning. See [[Server]].

## What Shepherd is NOT (v1)

- Not a config management tool (no Ansible/Puppet ambitions)
- Not a log aggregator
- Not a general remote-shell — deliberately, see [[Security]]
- Not multi-tenant — one owner, one fleet

Ideas that got parked live in [[Future-Ideas]].
