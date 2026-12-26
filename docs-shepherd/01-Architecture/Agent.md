---
tags: [architecture, agent]
---
# Agent

The agent is a small static Go binary that runs on every VPS as a systemd service. It is deliberately dumb: it has **no scheduling logic and no opinions** — it just checks in, runs what it's told (from a fixed catalog), and reports back.

## Design principles

1. **Outbound-only.** The agent opens connections to the server; it never listens. Works behind NAT and strict firewalls.
2. **Allowlisted jobs only.** The agent ships with a compiled-in catalog of job types (see [[Job-System]]). It refuses anything else. A compromised server cannot push arbitrary shell to the fleet. (Escape hatch: an explicit opt-in flag per agent — see [[Security]].) Job payload structs are generated from the shared `schema/` JSON Schemas ([[Decision-Log|D-009]]).
3. **Stateless-ish.** Only persistent state: its config file (server URL + agent token) and a small on-disk spool of unreported results so nothing is lost across restarts/network outages.
4. **Tiny footprint.** Target: < 30 MB RSS, negligible CPU between check-ins.

## Check-in loop

```
loop every poll_interval (default 30s, jittered ±10%):
    results ← drain local result spool
    resp ← POST {server}/api/v1/checkin  (auth: agent token; body: results + agent info)
    for job in resp.jobs:
        run job with per-type timeout
        append result to spool
    if any job has report_now: check in again immediately
```

- **Backoff:** on connection failure, exponential backoff up to 10 min, then keep trying forever. Results keep spooling locally (bounded, oldest dropped first).
- **Clock independence:** the agent never interprets schedules; "when" is entirely the server's job.

## What the agent can read

| Source | Used for |
|---|---|
| `/proc`, `/sys` (via gopsutil) | CPU, memory, disk, network, uptime, load — see [[Monitoring-Metrics]] |
| `/var/run/docker.sock` | Container/image/health data — see [[Docker-Monitoring]] |
| Package manager (`apt`, `dnf`) | Pending updates — see [[Update-Management]] |
| `api.osv.dev` (outbound, apt only) | CVEs fixed by pending updates — see [[CVE-Warnings]] |
| OS release files | Distro, kernel version |

Docker socket access requires the agent's user to be in the `docker` group (or run as root). If the socket is absent, Docker jobs are skipped and the agent reports `docker: unavailable`.

## Privileges

- Runs as root **or** as a dedicated `shepherd` user with `docker` group membership.
- Root is only strictly needed for `updates.apply` and `system.reboot`. Recommended setup in [[Agent-Installation]] uses a dedicated user + an opt-in sudoers rule per capability; each grant also relaxes the systemd sandbox so sudo can work ([[Security]]).

## Updates of the agent itself

v1: manual (rerun install script). Self-update is parked in [[Future-Ideas]].

Related: [[Communication-Protocol]] · [[Job-System]] · [[Agent-Installation]]
