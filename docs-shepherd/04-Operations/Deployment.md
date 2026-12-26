---
tags: [operations, deployment, cloudflare]
---

# Deployment (Server)

There is no server machine. The Shepherd server deploys to **Cloudflare Workers** with `wrangler`. Prerequisites: a Cloudflare account (free tier is expected to suffice — see cost note below) and a domain on Cloudflare (for a nice hostname + Cloudflare Access).

> [!note] The README has the step-by-step setup guide for a new Cloudflare account. This page covers the operational detail behind it.

## First deployment

```bash
# from server/
npm install
cp wrangler.example.jsonc wrangler.jsonc     # gitignored; holds your own ids + hostname
npx wrangler d1 create shepherd              # once; put the returned id in wrangler.jsonc
npm run migrate:remote
npx wrangler secret put SHEPHERD_WEBHOOK_SECRET   # only the notifier secrets you use
npm run deploy                               # builds the agents, stages install.sh, deploys
```

`wrangler.jsonc` (bindings, cron triggers, custom domain route) is specified in [[Configuration]].

## Protect the dashboard with Cloudflare Access

One-time setup in the Cloudflare dashboard (Zero Trust → Access):

1. Create an Access **application** for `shepherd.example.com`
2. **Bypass** the public paths: `/api/v1/checkin` and `/api/v1/enroll` (they carry their own token auth — [[Security]]), plus `/install.sh` and `/releases/*` (public downloads, no secrets)
3. **Allow** policy for everything else: just your email (one-time PIN or your IdP)

The Worker independently verifies the Access JWT on dashboard routes, so a missing/misconfigured Access app fails closed.

## First run

1. Open `https://shepherd.example.com` → authenticate via Access
2. Create an enrollment token in the UI
3. Enroll your first VPS → [[Agent-Installation]]

## Cost expectations

| Load (5 VPSes, 30 s polling) | ~14 k requests/day, a few thousand D1 row writes/day |
|---|---|
| Workers free tier | 100 k requests/day — comfortable |
| D1 free tier | 500 MB storage, generous daily row quotas — fine **with retention pruning on** ([[Server]]) |
| Paid fallback | Workers Paid $5/mo removes any ceiling that matters here |

Verify current quotas against the Cloudflare docs before relying on them — they shift.

## Backup & recovery

- **D1 Time Travel**: point-in-time restore, 7 days back on free (30 paid) — covers "oops" scenarios with zero setup:
  `wrangler d1 time-travel restore shepherd --timestamp=...`
- **`npm run backup`** (in `server/`): wrangler export to `backups/shepherd-<date>.sql`, kept outside Cloudflare; restoring elsewhere works because the schema is plain SQLite. Run occasionally (or from a laptop cron) — there is deliberately no in-Worker export ([[Decision-Log|D-014]]).
- Code is the git repo; redeploy = `npm run deploy`. `server/wrangler.jsonc` is **not** in git, so keep a copy somewhere safe (or refill it from the example).

## Plan & measured usage

Measured with 2 agents: about 7 k Worker requests/day, a 19 MB database and 25–30 k D1 rows written/day (after [[Decision-Log|D-015]]). That fits the free tier. Usage grows with the number of agents; the biggest remaining knob is raw job-log retention in [[Server]].

Workers Paid lifts the daily caps, raises the CPU limit per invocation (helps the nightly downsample/prune cron on large fleets) and extends D1 Time Travel to 30 days.

## Upgrades

- `npm run deploy` on every change (plain `wrangler deploy` would ship stale agent binaries); D1 migrations applied explicitly (`wrangler d1 migrations apply shepherd --remote`) **before** deploying code that needs them.
- Server stays backward compatible with agents one minor version behind ([[Communication-Protocol]]).

## Local development

```bash
wrangler dev            # local Worker + local D1 (persisted in .wrangler/state)
wrangler d1 migrations apply shepherd --local
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"   # trigger cron handler manually
```

- The agent gets a `--insecure-dev` flag to talk to `http://localhost:8787` during development ([[Agent]]).
- Dashboard-realm endpoints fail closed without Cloudflare Access; for local dev, `server/.dev.vars` (gitignored; copy `.dev.vars.example`) sets `DEV_DISABLE_ACCESS=true` — this var must never appear in `wrangler.jsonc` ([[Security]]).

Related: [[Configuration]] · [[Security]] · [[Server]]
