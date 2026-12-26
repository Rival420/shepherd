---
tags: [roadmap, milestone, fleet-ops]
created: 2026-08-07
---

# Milestone 6 — Fleet Operations 🧰

Post-MVP milestone graduating four ideas from [[Future-Ideas]] (owner request, 2026-08-07). Reasoning for every design choice: [[Decision-Log]] D-016…D-019. Same rules as [[MVP]]: work top to bottom, tick boxes, keep docs in sync per [[Documentation-Rules]].

> [!note] Suggested build order
> 6.4 (logs) → 6.1 (image updates) → 6.3 (reboot) → 6.2 (auto patching). Logs is small and immediately useful; image updates is the biggest chunk; reboot and auto-patching build on the same sudoers/guardrail groundwork.

## 6.1 Docker image updates ⬆🐳 (D-016)

Detect when a container's **public** image has a newer version in its registry, and update it from the dashboard.

- [x] `schema/jobs/docker.checkupdates.json` — result: per container `{name, image_ref, local_digest, remote_digest, update_available}`; skipped: digest-pinned refs, locally-built images, private registries (v1 scope)
- [x] Agent handler: local digests from `RepoDigests`; remote digest via registry HTTP API (Docker Hub anonymous token flow, `ghcr.io`/generic v2 manifest `HEAD` with proper `Accept` headers); per-registry timeout budget inside a 120 s job timeout
- [x] Migration 0008: `image_updates(agent_id PK, data JSON, checked_at)` — **one row per agent** (lesson of D-015), replaced per sample
- [x] Schedule: daily, docker-capability gated (piggybacks scheduler + gating as-is)
- [x] `schema/jobs/docker.update.json` + agent handler — watchtower-style recreate: pull → stop → rename old → create from inspected config (env/mounts/ports/labels/restart-policy/networks) → start → verify running → remove old; on failure roll back to the renamed original. Ad-hoc only, name validated at enqueue and in the agent
- [x] UI: "⬆ update available" badge per container row + fleet-card chip (`⬆ N`); "Update" button with confirm dialog listing old → new digest
- [ ] *(left off by design for now)* Alert rule (optional, off by default): image updates pending > N days

**Done when:** an outdated `nginx:alpine` on a test VPS shows the badge and is updated to the current digest with one confirmed click, surviving a config-identical recreate.

## 6.2 Auto security patching 📦⚡ (D-017 — supersedes the "manual only" stance)

Opt-in per VPS: when `updates.check` finds security updates, apply them automatically.

- [x] Migration 0008 (same file): `agents.auto_security_updates INTEGER NOT NULL DEFAULT 0`
- [x] `PATCH /api/v1/agents/{id}` gains the flag; UI toggle on the VPS page with a warning ("requires `--enable-updates` sudoers on the box")
- [x] Server: on `updates.check` ingest with `security_count > 0` and flag on → auto-enqueue `updates.apply {mode: "security"}` with origin `auto:security`; guardrails: never if another `updates.apply` is queued/delivered, at most once per 24 h per agent (last `auto:security` job lookup)
- [x] Completion notification (ok **and** error) through the configured channels — an info message, not an alert; result payload visible in the job log as today
- [x] `reboot_required` afterwards flows into the existing chip + `reboot_pending` alert (pairs with 6.3)
- [x] Docs: [[Update-Management]] warning block updated from "never automatic" to "automatic only as per-agent opt-in (D-017)"

**Done when:** a test VPS with the flag on patches its next security update without any human input and tells you it did.

## 6.3 Reboot from the dashboard ↻ (D-018)

Detection shipped in M3 — this adds the **action**.

- [x] `schema/jobs/system.reboot.json` — params `{}`; result `{scheduled_in_s}`
- [x] Agent handler: `shutdown -r +1 "Shepherd-initiated reboot"` via `sudo -n` — the 1-minute delay lets the result reach the server (`report_now`) before the box goes down; `ErrUnsupported` without the sudoers grant
- [x] Installer: separate `--enable-reboot` flag appending `/usr/sbin/shutdown` to the sudoers rule (deliberately not bundled into `--enable-updates` — smallest-grant principle)
- [x] Enqueue guard: ad-hoc only; server rejects when agent lacks the capability? (capability reported via `agent.info` once sudoers detection is added — else agent answers `unsupported`, which the UI surfaces)
- [x] UI: "Reboot" button on the VPS page (prominent when `reboot_required`), **type-the-hostname** confirm dialog
- [x] Expected-offline note: normal reboots finish inside the 5-min offline-alert window; document that slow boots may fire a transient offline alert (acceptable; it self-resolves)

**Done when:** after applying updates you reboot the VPS from the couch and watch it come back green.

## 6.4 Container log tail 📜 (D-019)

Last N lines of any container's logs, without SSH.

- [x] `schema/jobs/docker.logs.json` — params `{name, tail}` (default 200, max 1000); result `{name, lines, truncated}`; payload capped at 64 KiB (head-truncated)
- [x] Agent handler: Docker Engine API `GET /containers/{name}/logs?stdout=1&stderr=1&timestamps=1&tail=N`, demultiplex the stream format, name validated
- [x] UI: "logs" button per container row → auto-enqueue + poll the job (ad-hoc `report_now` makes it ~one poll interval), render in the existing job dialog with monospace formatting
- [x] Privacy: `docker.logs` raw results pruned after **24 h** by the nightly cron (not the standard 14 d) — logs routinely contain secrets; note added to [[Security]]

**Done when:** a crashed container's final log lines are readable in the dashboard within ~30 s of clicking.

## Out of scope for M6 (scope guard)

Private-registry auth, streaming/follow logs, compose-file-aware updates (recreate keeps labels but the compose file on disk wins on the next `compose up` — documented trade-off, D-016), auto-updating *images* (detection is scheduled; applying stays a human click), auto-reboot.

Related: [[MVP]] · [[Future-Ideas]] · [[Job-System]] · [[Decision-Log]]
