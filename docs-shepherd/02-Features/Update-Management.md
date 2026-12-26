---
tags: [feature, updates]
---

# Update Management

Following up on OS updates across the fleet without SSH-ing everywhere. Two jobs: `updates.check` (automatic, daily) and `updates.apply` (manual, opt-in). See [[Job-System]].

## `updates.check`

- Supported package managers v1: **apt** (Debian/Ubuntu) and **dnf** (Fedora/RHEL/Alma/Rocky).
- Deliberately `apt-get` (not `apt`) for mutating operations: `apt` warns it "does not have a stable CLI interface" when scripted; `apt-get` is the stable automation interface. Read-only listing uses `apt list --upgradable`.
- Runs the package manager in *list-only* mode (`apt list --upgradable` / `dnf check-update`) after a metadata refresh.
- Classifies pending updates: **security** vs regular (apt: `-security` pockets; dnf: `--security`).
- Also reports: reboot required? (`/var/run/reboot-required` / `dnf needs-restarting -r`)

### Payload

```json
{
  "package_manager": "apt",
  "updates": [
    { "name": "openssl", "current": "3.0.13-1", "candidate": "3.0.13-2", "security": true }
  ],
  "security_count": 3,
  "total_count": 17,
  "reboot_required": false
}
```

## `updates.apply`

> [!warning] Opt-in and manual by default
> Not scheduled automatically unless you opt in. Triggered per-VPS from the dashboard with a confirmation step showing the pending list. Requires the agent to run with sufficient privileges ([[Agent-Installation]]).

### Auto security patching (per-agent opt-in — D-017)

The VPS page's updates panel has an **"auto-apply security updates"** toggle (also `PATCH /api/v1/agents/{id}` with `auto_security_updates`). When on, a daily `updates.check` that finds security updates auto-enqueues `updates.apply {mode: "security"}` with origin `auto:security`. Guardrails: security-only, at most once per 24 h, skipped while any apply is pending, requires the `--enable-updates` sudoers grant, and a completion notification (ℹ️ success or failure) always goes to the configured channels.

- Modes: **all updates** or **security only**
- Non-interactive (`DEBIAN_FRONTEND=noninteractive`, default answers keep existing configs)
- Guards itself with a lock file (safe under at-least-once delivery — see [[Communication-Protocol]])
- Full package-manager output captured in the result, viewable in the job log
- If `reboot_required` becomes true afterwards, the dashboard shows a badge — **rebooting stays a human decision** (parked: `system.reboot` job, see [[Future-Ideas]])

## Dashboard

- Fleet overview: "updates" column → `17 (3 sec)` badge, red if security > 0
- Per-VPS: full pending list with versions, "Apply updates" / "Apply security only" buttons
- [[Alerting]] rule: security updates pending > N days

A successful `updates.apply` immediately queues a new `updates.check` and `cve.check`, so the dashboard reflects the result.

Related: [[CVE-Warnings]] · [[Job-System]] · [[Security]] · [[Alerting]]
