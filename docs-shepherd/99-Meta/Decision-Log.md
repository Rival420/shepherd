---
tags: [meta, decisions]
---

# Decision Log

Append-only. Newest on top. Every entry: context → decision → consequences. Coding agents: **add an entry whenever you make a choice that isn't already documented** ([[Documentation-Rules]]).

---

## 2026-12-26 — D-023: Ubuntu's rating as third severity source
**Context:** On a real fleet only about one in five CVEs in pending updates had a CVSS score in OSV's generic or Debian record; most were weeks old and unscored by NVD. They silently counted as "not critical".
**Decision:** Fall back to OSV's Ubuntu record (CVSS or Ubuntu priority), which covered every CVE in a 240-CVE sample. These records are ~600 KB for kernels, so only the tail is parsed. Whatever remains unrated is shown as unrated. An Ubuntu priority is never converted into a made-up CVSS number.
**Consequences:** Up to three requests per CVE, so 14 instead of 18 lookups per minute.

## 2026-12-26 — D-022: CVE warnings = pending updates × KEV/CVSS; version 1.0
**Context:** "Security updates pending" doesn't say whether something urgent is among them. The owner asked for simple warnings, above all for critical and known-exploited CVEs.
**Decision:** Only report CVEs that a *pending update* fixes, so every warning is actionable. The agent finds the CVEs (OSV.dev diff of installed vs candidate version on apt, distro advisories on dnf), like image checks in D-016. The Worker adds the CISA KEV list and CVSS scores in its minute cron, in small batches that fit the free plan. Alerts are per package, both kinds `critical`. Rejected: a full scanner (Trivy/Grype) on every VPS (heavy, and mostly lists unfixable CVEs); Debian's and Ubuntu's full security feeds and OSV's full records (tens of MB, too large for a Worker); NVD's API (rate limits).
**Consequences:** New outbound dependency on `api.osv.dev` from Debian/Ubuntu agents and on OSV/CISA from the Worker; if they fail, only CVE data goes stale. Unfixed CVEs and container images are out of scope. With this the job catalog covers the original vision, so the agent and server move to **1.0.0**.

## 2026-12-26 — D-021: Deployment identity stays out of git
**Context:** The repo is being prepared for public release; `wrangler.jsonc`, the installer default and several docs named one concrete deployment.
**Decision:** `server/wrangler.jsonc` is gitignored with a committed `wrangler.example.jsonc`. The build stamps `BASE_URL` into the served `install.sh`, and refuses to run without a real value. Tests use the example config. Docs, schema `$id`s and the Go module path use neutral names. Older entries in this log were edited only to remove the concrete domain.
**Consequences:** Structural config changes must be applied to both files. The real config needs its own backup.

## 2026-12-26 — D-020: systemd sandbox follows the installed sudo grants
**Context:** The installer wrote sudoers rules for `--enable-updates`/`--enable-reboot` but always generated the unit with `NoNewPrivileges=true`, so `sudo -n` was refused and `updates.apply` and `system.reboot` could never work. The empty capability set and `ProtectSystem=strict` (inherited by sudo's children) are also incompatible with package upgrades.
**Decision:** Without grants the full sandbox stays. Any grant drops `NoNewPrivileges`, the options that can imply it, and the empty capability set; `--enable-updates` additionally drops the filesystem protection. The installer reads the grants from the sudoers file on disk, not from the flags of the current run, so a flagless upgrade doesn't break them. Rejected for now: a separate root helper unit triggered by the agent. It would keep the agent fully sandboxed, but adds a second privileged component and protocol.
**Consequences:** Existing installs need one installer rerun. A box with `--enable-updates` has a root-equivalent agent user ([[Security]]); the root helper is the upgrade path if that becomes unacceptable.

## 2026-08-06 — D-012: Bot Fight Mode off for the zone; agent paths never challenged
**Context:** First real enrollment from a VPS hit a Cloudflare managed challenge — zone-wide Bot Fight Mode challenges datacenter IPs, and free-tier BFM allows **no per-path exceptions**. Agents are non-browser clients by design; a JS challenge is fatal to them.
**Decision:** Bot Fight Mode disabled on the zone; additionally a page rule (`shepherd.example.com/*` → security level *essentially off*, browser check off) shields agent traffic from the remaining challenge sources. Real protection for these endpoints is token auth + rate of the Worker itself; the dashboard keeps Cloudflare Access (unaffected — separate layer). Agent binaries + `install.sh` are served as Worker static assets under `/releases/` and `/install.sh`, both with Access bypass apps (public software, no secrets).
**Consequences:** Other hostnames on the zone lose BFM's bot challenges — acceptable; anything sensitive there should use auth, not bot heuristics.

## 2026-08-07 — D-019: docker.logs = bounded ad-hoc tail with 24 h retention
**Context:** [[Milestone-6]] 6.4 — reading container logs without SSH.
**Decision:** Ad-hoc `docker.logs` job (tail ≤ 1000 lines, payload capped 64 KiB, head-truncated) rather than any streaming/aggregation. Its raw results are pruned after **24 h** instead of the usual 14 d — logs routinely contain tokens/DSNs, and the dashboard sits behind Access but the D1 rows shouldn't linger.
**Consequences:** Quick debugging covered; anything more belongs to a real log stack (Loki — see the [[Future-Ideas]] scope guard).

## 2026-08-07 — D-018: system.reboot graduates; delayed shutdown so the result outruns the reboot
**Context:** [[Milestone-6]] 6.3. Reboot *detection* shipped in M3; the action was parked because "rebooting stays a human decision".
**Decision:** It stays a human decision — just a couch-based one: ad-hoc `system.reboot` with a type-the-hostname confirm. Agent runs `shutdown -r +1` via sudo: the 1-minute delay lets the ok-result reach the server before the box drops. Sudoers grant is a **separate** installer flag (`--enable-reboot`), not bundled into `--enable-updates` — smallest-grant principle.
**Consequences:** A slow boot may transiently fire the offline alert (self-resolves; documented). No auto-reboot, ever, in this milestone.

## 2026-08-07 — D-017: Auto security patching as per-agent opt-in (supersedes "never scheduled automatically")
**Context:** [[Update-Management]] v1 declared `updates.apply` manual-only. Owner asked for automatic security patching ([[Milestone-6]] 6.2).
**Decision:** Keep manual as the default; add a **per-agent opt-in flag**. When on, a `security_count > 0` ingest auto-enqueues `updates.apply {mode: "security"}` — guardrails: security-only (never `all`), max once per 24 h per agent, skipped while another apply is pending, requires the `--enable-updates` sudoers grant, and a completion notification (success or failure) always goes out. Server-side enqueue (not agent-side cron) so the existing job pipeline, lock file, logs, and coalescing all apply unchanged.
**Consequences:** The M3 "never automatic" warning is amended rather than silently contradicted; unattended boxes stay patched while visible boxes stay human-controlled.

## 2026-08-07 — D-016: Image update detection agent-side via registry digests; apply = guarded recreate
**Context:** [[Milestone-6]] 6.1 — "updates available" should cover containers, not just OS packages.
**Decision:** The **agent** compares local `RepoDigests` against the registry's manifest digest (Docker Hub anonymous token flow + generic v2 `HEAD`; public registries only in v1 — no credential handling). Detection is scheduled daily; **applying stays a human click**: watchtower-style recreate from the inspected config with rename-rollback on failure. Results stored as one JSON row per agent (`image_updates`) — the D-015 lesson, applied from day one. Compose caveat accepted: a recreate keeps labels, but the compose file wins on the next `compose up`; documented rather than solved.
**Consequences:** No secrets on agents, no registry rate-limit surprises on the Worker, bounded blast radius; digest-pinned and locally-built images are simply skipped.

## 2026-08-07 — D-015: Container snapshot as one JSON row; no raw-log duplication for hot results
**Context:** With one docker-heavy VPS (~55 containers), the per-container table was rewritten wholesale every 60 s (delete-all + reinsert) ≈ 110 row-writes/min ≈ 158k/day — which blew through D1 free tier's 100k rows-written/day with just two agents.
**Decision:** (1) `containers` table → `containers_snapshot`: one row per agent holding the full `docker.inspect` payload as JSON plus `running`/`total` count columns for the fleet overview (the data was only ever read whole-per-agent anyway). Events still derive from the diff. (2) Successful `metrics.collect`/`docker.inspect` results are no longer duplicated into `job_results_raw` — their data lives in the typed tables; raw entries remain for errors and all other job types. API shapes unchanged.
**Consequences:** ~110 row-writes/min → ~1; fleet stays comfortably inside even the free tier again. Trade-off: no per-container SQL filtering (none was used) and the job debug modal shows params instead of payload for successful metrics/docker jobs (their data is on the dashboard anyway).

## 2026-08-07 — D-014: Backup via Time Travel + local export; email via Resend-compatible API; no Telegram
**Context:** MVP listed "D1 export backup" in the nightly cron and "Telegram + email notifiers".
**Decision:** (1) No in-Worker export — it would need an API token secret + R2 bucket for marginal gain over **D1 Time Travel** (7 d point-in-time free / 30 d paid) plus the `npm run backup` wrangler export (run from any machine; automate later if wanted — [[Future-Ideas]]). (2) The email channel posts to a **Resend-compatible HTTP API** (configurable URL, key in `SHEPHERD_EMAIL_API_KEY`) — enabling Cloudflare Email Routing on the zone would have changed the zone's MX records, which is not this project's call. (3) **Telegram dropped** — owner's explicit preference; channels are ntfy / webhook / email.
**Consequences:** Backups need an occasional manual/laptop-cron `npm run backup` for >Time-Travel-window history; email works with any provider speaking the Resend shape.

## 2026-08-07 — D-013: Alert engine = per-pass reconciliation over evaluated rules only
**Context:** Rules draw on different data sources arriving at different cadences (metrics 60 s, docker 60 s, updates daily, check-ins as liveness).
**Decision:** Each evaluation pass declares which rules it could evaluate (metrics present → disk/cpu/…; updates present → staleness rules; every check-in → `agent_offline` clear signal) and reconciles desired conditions against open alerts *of those rules only* — others are untouched, so a daily rule keeps firing between samples. Flap damping = `clearing_since` timestamp, resolve after 5 min clear; dedup = partial unique index on open `(rule, agent, subject)`. Notifications dispatch via `ctx.waitUntil` (never blocking the agent's response); channel config in `settings`, webhook HMAC key as Worker secret. Day-scale update rules get `security_since`/`reboot_since` markers computed at ingest. v1 approximation: restart-loop counts observed re-entries into running/restarting in the events table.
**Consequences:** Engine is testable pure-ish (reconcile is sync); rules can't accidentally resolve each other; adding a rule = produce conditions + declare membership.

## 2026-08-06 — D-011: Interval-based schedules; in-flight coalescing; timed redelivery
**Context:** The schedules table needed a concrete v1 semantics (docs previously said "interval / cron_expr").
**Decision:** v1 schedules are **interval-only** (`interval_s` + `next_due_at` state; no cron expressions yet). Targets: `all` | `agent:<id>` | `tag:<tag>`. Coalescing = while a scheduled job of the same type is still `queued`/`delivered` for an agent, the minute tick skips enqueueing another. At-least-once delivery: `delivered` jobs whose result never arrived are flipped back to `queued` after 15 min.
**Consequences:** Offline agents accumulate exactly one pending job per scheduled type; "daily at 06:00 UTC" is approximated by seeding `next_due_at` (cron_expr can come later if needed, e.g. for `updates.check`).

## 2026-08-05 — D-010: No long-poll in v1; plain polling only
**Context:** On Workers, plain 30 s polling is simpler and cheap (idle wall-time isn't billed CPU, but held connections add complexity for marginal gain at this fleet size).
**Decision:** Drop the `?wait=` long-poll from v1 ([[Communication-Protocol]]). Ad-hoc jobs arrive within one poll interval; the UI communicates "runs within ~30 s". A Durable Object per agent is the designated upgrade path if instant delivery is ever wanted ([[Future-Ideas]]).
**Consequences:** Simpler Worker; bounded ad-hoc latency of one poll interval.

## 2026-08-05 — D-009: Job schemas shared via JSON Schema, not a shared package
**Context:** D-008 splits languages (TS server, Go agent), breaking D-006's "shared Go `jobs/` package" drift protection.
**Decision:** A `schema/` directory of JSON Schema files is the single source of truth for job params/results and the check-in envelope. TS types and Go structs are generated from it (codegen in CI); contract tests validate both sides against the schemas.
**Consequences:** One more build step; drift protection preserved across languages.

## 2026-08-05 — D-008: Server runs on Cloudflare Workers (supersedes D-006 server half, D-007)
**Context:** Running + patching + monitoring a dedicated server for a monitoring tool is self-defeating; it also shares a failure domain with the fleet it watches. Pull-based agents already fit a serverless model perfectly.
**Decision:** The server is a Cloudflare Worker (TypeScript) with **D1** (SQLite-compatible — schema carries over), **Cron Triggers** for scheduling/retention/absence-alerts, and static assets for the dashboard. The agent remains a Go static binary (D-006 unchanged for the agent). Dashboard auth is delegated to **Cloudflare Access**; agent endpoints stay token-authenticated and public.
**Consequences:** No server to maintain; free tier likely sufficient (< $5/mo otherwise); backups via D1 Time Travel + scheduled exports. Trade-offs: two languages (see D-009), Cloudflare coupling, crons are UTC-only, 500 MB D1 on free tier (10 GB paid) makes retention pruning mandatory rather than optional.

## 2026-08-05 — D-007: SQLite over Postgres ~~(superseded by D-008)~~
**Context:** Single admin, small fleet (< 50 VPSes), one server instance.
**Decision:** SQLite in WAL mode; store layer kept thin enough that a Postgres migration stays feasible.
**Consequences:** Zero-ops deploys and trivial backups; accept single-writer limits (fine at this scale).

## 2026-08-05 — D-006: Go for both server and agent ~~(server half superseded by D-008; agent half stands)~~
**Context:** Agent must be a tiny static binary on assorted distros; server benefits from same language for the shared `jobs/` package.
**Decision:** Go everywhere; shared job schemas in one package so agent/server can't drift.
**Consequences:** Single-binary releases per arch; embedded web assets for the dashboard. *Drift protection now handled per D-009.*

## 2026-08-05 — D-005: Allowlisted job catalog, no raw shell in v1
**Context:** A "run anything" channel makes the server a fleet-wide RCE point.
**Decision:** Agents only execute compiled-in job types. Raw commands, if ever, are per-agent local opt-in ([[Security]]).
**Consequences:** New capabilities require an agent release; acceptable trade for the security posture.

## 2026-08-05 — D-004: HTTPS + JSON + (optional) long-poll, no WebSockets/gRPC
**Context:** Fleet is small; near-realtime is enough; debuggability valued.
**Decision:** Plain HTTPS check-ins with optional `?wait=` long-poll ([[Communication-Protocol]]).
**Consequences:** Works through any proxy/firewall; latency for ad-hoc jobs bounded by poll/long-poll window.

## 2026-08-05 — D-003: Pull-based agents (agent → server only)
**Context:** VPSes shouldn't expose new inbound ports; NAT/firewalls vary.
**Decision:** Agents initiate everything; server is passive toward the fleet.
**Consequences:** Server can't force instant contact with an offline agent; mitigated by long-poll.

## 2026-08-05 — D-002: `updates.apply` manual-only in v1
**Context:** Unattended upgrades can break services; trust needs to be earned.
**Decision:** Update application is always human-triggered from the dashboard ([[Update-Management]]).
**Consequences:** Still need the sudoers setup in the installer; auto-patching may come later.

## 2026-08-05 — D-001: Project name "Shepherd"
**Context:** Needed a name; server–agent = shepherd–flock.
**Decision:** App is **Shepherd**; vault named `docs-shepherd`; binaries `shepherd-server` / `shepherd-agent`; token prefix `shp_`.
**Consequences:** Rename later = costly; do it before Milestone 0 if ever.
