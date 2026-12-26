# Shepherd — VPS fleet monitoring (server–agent)

**Read the design vault first: [`docs-shepherd/`](docs-shepherd/00-Overview/Home.md).** It is the master design document and master prompt for this project. Start at `00-Overview/Home.md`; the architecture, job system, API contracts, DB schema, and security model are all specified there. When the vault and your instincts disagree, the vault wins — and if the vault must change, change it first.

## Project shape (summary — details in the vault)

- **Shepherd** = pull-based VPS monitoring. The server is a **Cloudflare Worker** (TypeScript) with **D1** (SQLite-compatible), **Cron Triggers**, and static dashboard assets, deployed via `wrangler`; dashboard auth is Cloudflare Access (no built-in login). A small **Go agent** on each VPS polls `POST /api/v1/checkin`, runs allowlisted job types (metrics, Docker inspection, OS update checks), and reports results. No inbound ports on VPSes, no raw shell execution in v1.
- Planned repo layout: `server/` (Worker + `migrations/`), `agent/` (Go), `schema/` (JSON Schemas — single source of truth; TS types and Go structs are **generated** from these, never hand-edit generated code), `deploy/`, `docs-shepherd/`.
- Build order: follow `docs-shepherd/05-Roadmap/MVP.md` milestones, top to bottom; tick checkboxes as you go.
- Cloudflare specifics: use the `cloudflare` / `workers-best-practices` / `d1` skill references when writing Worker code; crons are UTC-only; keep the check-in handler lean (free-tier CPU budget); all multi-statement writes via `env.DB.batch()`.

## RULE: docs stay in sync with code

**If you write or change code, update the affected documentation in `docs-shepherd/` in the same commit.** The mapping of code change → doc page is defined in `docs-shepherd/99-Meta/Documentation-Rules.md` — follow it. In short:

- API endpoints → `03-Data-Model/API-Reference.md` (+ `01-Architecture/Communication-Protocol.md` for agent endpoints)
- Job types → `02-Features/Job-System.md` + the relevant feature page
- DB schema/migrations → `03-Data-Model/Database-Schema.md`
- Config keys/env vars → `04-Operations/Configuration.md`
- Non-obvious design choices → append to `99-Meta/Decision-Log.md` (append-only, newest on top)
- Milestone progress → tick checkboxes in `05-Roadmap/MVP.md`

A code task is not done until the docs are updated. If no doc is affected, say so explicitly when finishing.

## Doc conventions

Obsidian vault style: YAML frontmatter with tags, `[[wikilinks]]` between pages, `> [!note]`/`> [!warning]` callouts. New pages go in the matching numbered folder and get linked from `00-Overview/Home.md`.
