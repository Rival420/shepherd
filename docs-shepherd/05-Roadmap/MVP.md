---
tags: [roadmap, mvp, cloudflare]
---

# MVP — Build Plan

Build order optimized so something useful runs on real VPSes as early as possible. Stack per [[Decision-Log|D-008/D-009]]: **TypeScript Worker + D1 + Cron Triggers** (server), **Go** (agent), **JSON Schema** contract in `schema/`.

> [!important] For coding agents
> Work milestone by milestone, top to bottom. Tick checkboxes as you complete items and keep docs in sync per [[Documentation-Rules]]. Each milestone ends with a verifiable "Done when".

## Milestone 0 — Foundations & skeleton 🦴
> One agent checks in against a locally-running Worker. No UI yet.

**Repo & contract**
- [x] Repo layout: `server/` (Worker), `agent/` (Go), `schema/` (JSON Schemas), `deploy/` (installer, systemd unit)
- [x] `schema/`: check-in request/response envelope + `agent.ping` + `agent.info` ([[Communication-Protocol]])
- [x] Codegen wiring: `schema/` → TS types (`server/src/generated/`) and Go structs (`agent/internal/generated/`); npm script + go:generate; determinism check as `npm run codegen:check` (wire into CI when a remote/CI exists)

**Server**
- [x] Worker scaffold: `wrangler.jsonc` (D1 binding, 2 crons, assets stub — [[Configuration]]), router in `src/index.ts` with `fetch()` + `scheduled()`
- [x] D1 migration 0001: `agents`, `enroll_tokens`, `jobs`, `settings` (+ `job_results_raw`) ([[Database-Schema]])
- [x] `POST /api/v1/enroll` — token exchange ([[Security]])
- [x] `POST /api/v1/checkin` — auth, `last_seen`, result ingest (job log + raw payloads), job delivery; single `batch()` write
- [x] Vitest + workers-pool test harness; 8 tests for enroll + check-in happy/edge paths

**Agent**
- [x] Go scaffold: config load (`agent.toml`), check-in loop with jitter + exponential backoff, on-disk result spool ([[Agent]])
- [x] Handlers: `agent.ping`, `agent.info`
- [x] `--insecure-dev` flag for `http://localhost:8787`

**Done when:** `wrangler dev` + agent on your Mac (or a test VPS) → agent appears in D1 with `last_seen` updating; ad-hoc `agent.ping` queued via `curl` round-trips.
✅ **Verified 2026-08-06:** local agent enrolled, `last_seen` updating, ad-hoc `agent.ping` + `agent.info` round-tripped to `done` with payloads in `job_results_raw` (`report_now` immediate delivery worked).

## Milestone 1 — Eyes on the fleet 👀
> The reason this project exists: metrics + dashboard, deployed for real.

- [x] `schema/metrics.collect.json` + agent handler (gopsutil) — [[Monitoring-Metrics]]
- [x] Migration 0002: `metrics`, `agent_tags`, `schedules` (seeded defaults: metrics 60 s, agent.info daily)
- [x] Scheduler in the minute-cron: due-job computation + coalescing + 15-min redelivery of stale `delivered` jobs ([[Server]], D-011)
- [x] Metrics ingest with per-agent snapshot; raw 48 h retention via nightly prune (downsampling comes in M5)
- [x] Dashboard v1 (static assets): fleet overview page, VPS detail with CPU/mem/disk charts, enrollment-token UI
- [x] Access JWT validation middleware on dashboard routes ([[Security]]) — negative paths unit-tested; positive path verified at first deploy
- [x] **First real deploy** (2026-08-06): remote migrations + `wrangler deploy` to a custom domain + Access apps (allow owner on `/`, bypass on the two agent endpoints); verified from outside — dashboard 302s to Access login, agent endpoints reach the Worker's token auth ([[Deployment]])
- [x] Enroll your real VPSes

**Done when:** all your VPSes visible on one page at `https://shepherd.<your-domain>` with live CPU/mem/disk, dashboard unreachable without Access login.

## Milestone 2 — Docker 🐳
- [x] `schema/jobs/docker.inspect.json` + agent handler (raw Docker Engine API over the socket, no SDK; stats sampled with bounded concurrency) + capability detection (`unsupported` + scheduler skips non-docker agents) — [[Docker-Monitoring]]
- [x] Migration 0003: `containers` (snapshot-replaced per sample), `container_events` (name-keyed transitions incl. synthetic `removed`), `s_docker` schedule seed
- [x] Containers panel with compose-project grouping, Docker version + `system df` total, health badges; state-change timeline; fleet cards show `🐳 running/total up`
- [x] `docker.restart` ad-hoc job with confirm dialog; container name validated at enqueue (server) and again in the agent ([[Security]])

**Done when:** a dead container is visible (and restartable) from the dashboard.

## Milestone 3 — Updates 📦
- [x] `schema/updates.check.json` + agent handler (apt first, dnf second) — [[Update-Management]]
- [x] Migration 0004: `updates` (+ seeded `s_updates` daily schedule; pkg-capability gated)
- [x] Updates panel + fleet-overview badge (`📦 17 (3 sec)` red on security, `↻ reboot` chip)
- [x] `updates.apply` (schema, agent handler with lock file, confirm dialog, security-only via targeted `--only-upgrade`); `--enable-updates` sudoers setup in installer

**Done when:** you patch a VPS from the couch.

## Milestone 4 — It wakes you up ⏰
- [x] Migration 0005: `alerts`, `alert_rules_overrides` (+ `security_since`/`reboot_since` on `updates`)
- [x] Alert engine: ingest-time rules + minute-cron absence rule + 6 h critical reminders; dedup via partial unique index, 5-min flap damping ([[Alerting]], D-013)
- [x] Notifiers: ntfy + HMAC-signed generic webhook (Telegram/email → M5); webhook secret via `wrangler secret put`
- [x] Alerts page + acknowledge; channel config + global threshold UI (per-agent overrides live in `alert_rules_overrides`, honored by the engine — editing UI parked in [[Future-Ideas]])

**Done when:** filling a disk on a test VPS pings your phone; unplugging an agent alerts within ~5 min.

## Milestone 5 — Polish for daily driving ✨
- [x] `install.sh` one-liner + uninstall; agent release builds (amd64/arm64) — [[Agent-Installation]] *(pulled forward to M1.5 — first VPS enrollment demanded it; binaries ship as Worker assets under `/releases/`)*
- [x] Nightly cron: metrics downsampling to `metrics_5m` (avg/min/max, 30 d), retention pruning; backup = D1 Time Travel + `npm run backup` export ([[Deployment]], D-014)
- [x] Job history/log UI; raw-result debug view (click any job row; 14-day retention); 48h/7d/30d chart ranges
- [x] Email notifier (Resend-compatible HTTP API, D-014) — ~~Telegram~~ dropped at owner's request
- [x] Quota sanity check: measured usage documented in [[Deployment]]

**Done when:** Shepherd runs unattended for a week — no manual intervention, DB size stable, alerts trustworthy.
*(All build items shipped 2026-08-07 — the unattended-week clock is ticking.)*

Everything not listed here → [[Future-Ideas]]. The roadmap continues in [[Milestone-6]].
