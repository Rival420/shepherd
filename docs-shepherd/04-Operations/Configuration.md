---
tags: [operations, configuration, cloudflare]
---

# Configuration

Three layers on the server side, plus the agent's local file:

| Layer | Lives in | Holds |
|---|---|---|
| Deploy-time | `server/wrangler.jsonc` (gitignored; template: `wrangler.example.jsonc`) | Bindings, crons, routes, non-secret vars |
| Secrets | Worker secrets (`wrangler secret put`) | Notifier credentials — see [[Security]] |
| Runtime | `settings` table in D1, edited via UI | Fleet behavior: thresholds, schedules, notifier toggles |
| Agent | `/etc/shepherd/agent.toml` on each VPS | Enrollment identity — see [[Agent-Installation]] |

Rule of thumb: **structure in wrangler.jsonc, secrets in Worker secrets, fleet behavior in the UI.**

## `server/wrangler.jsonc`

Copy `wrangler.example.jsonc` and fill in your own values. The real file stays out of git ([[Decision-Log|D-021]]); structural changes (bindings, crons, new vars) must be made in **both** files. Tests run against the example. `account_id` pins deploys, so being logged in to another Cloudflare account fails instead of deploying there. `BASE_URL` is also stamped into the served `install.sh` as its default server.

```jsonc
{
  "name": "shepherd",
  "account_id": "<your-account-id>",
  "main": "src/index.ts",
  "compatibility_date": "2026-08-01",
  "routes": [{ "pattern": "shepherd.example.com", "custom_domain": true }],

  "d1_databases": [
    { "binding": "DB", "database_name": "shepherd", "database_id": "<from wrangler d1 create>" }
  ],

  "assets": { "directory": "./public", "binding": "ASSETS" },   // dashboard UI

  "triggers": {
    "crons": [
      "* * * * *",   // minute tick: enqueue due jobs, offline alerts — see Server
      "0 3 * * *"    // nightly: downsample, prune, backup export
    ]
  },

  "vars": {
    "BASE_URL": "https://shepherd.example.com",     // used in alert links & install one-liner
    "ACCESS_AUD": "<Access application AUD tag>",   // for JWT validation — see Security
    "ACCESS_TEAM_DOMAIN": "your-team.cloudflareaccess.com"
  }
}
```

> [!note] Crons run in UTC — there is no timezone setting on Cloudflare. All schedule times in this vault are UTC.

## Worker secrets

Set once with `wrangler secret put <NAME>`; available on `env` at runtime; never in git:

| Secret | Purpose |
|---|---|
| `SHEPHERD_WEBHOOK_SECRET` | HMAC signing of generic-webhook payloads |
| `SHEPHERD_EMAIL_API_KEY` | Bearer key for the Resend-compatible email channel — see [[Alerting]] |

(No Telegram secret — channel dropped, [[Decision-Log|D-014]].)

## Runtime settings (UI → `settings` table)

Defaults shipped in code; overridable in the dashboard without redeploys:

- Poll interval (default 30 s) — pushed to agents in every check-in response ([[Communication-Protocol]])
- Job schedules ([[Job-System]]): seeded — `metrics.collect` 60 s, `agent.info` daily, `docker.inspect` 60 s (docker-capable agents only); arriving with M3 — `updates.check` daily 06:00 UTC
- Alert thresholds & per-agent/tag overrides ([[Alerting]]): disk warn 85 / crit 95 %, offline 5 min, CPU sustained 90 % over 10 min, security updates stale 3 days, …
- Retention: metrics raw 48 h → 5-min downsample → 30 days; container events 7 d; job log 14 d; alerts 90 d ([[Server]])
- Notification channels: which are on, routing, min severity per channel
- Agent names & tags

## Agent — `agent.toml`

Documented in [[Agent-Installation]] (kept there because it's written by the installer).

Related: [[Deployment]] · [[Server]] · [[Database-Schema]]
