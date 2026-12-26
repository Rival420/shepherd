---
tags: [feature, jobs, core]
---

# Job System

The job system is the heart of Shepherd. **Everything an agent does is a job** — there are no side channels. The server decides *what and when*; the agent decides *how* (each job type has a compiled-in handler).

## Job lifecycle

```
 [scheduled/ad-hoc] → queued → delivered → running → reported → stored
                        │                     │
                        │ (agent offline)     │ (timeout/crash)
                        └── coalesced         └── redelivered (at-least-once)
```

- **Queued:** created by the [[Server|scheduler]] (recurring) or the dashboard (ad-hoc).
- **Delivered:** handed to the agent in a check-in response. See [[Communication-Protocol]].
- **Coalescing:** if multiple identical recurring jobs pile up for an offline agent, only the newest survives.
- **Timeout:** each job type has a default timeout, overridable per job. The agent kills the handler and reports `status: "timeout"`.

## Job catalog (v1)

| Type | What it does | Default schedule | Timeout |
|---|---|---|---|
| `metrics.collect` | CPU, memory, disk, network, load, uptime → [[Monitoring-Metrics]] | 60 s | 15 s |
| `docker.inspect` | Containers, images, health, restarts → [[Docker-Monitoring]] | 60 s | 30 s |
| `updates.check` | List pending OS packages → [[Update-Management]] | daily | 300 s |
| `updates.apply` | Apply OS updates (opt-in, ad-hoc only) | — | 1800 s |
| `cve.check` | CVEs that pending OS updates would fix → [[CVE-Warnings]] (D-022) | daily | 240 s |
| `docker.restart` | Restart one named container (ad-hoc only) | — | 60 s |
| `docker.logs` | Tail a container's logs, ≤1000 lines / 64 KiB (ad-hoc only; results kept 24 h, D-019) | — | 30 s |
| `docker.checkupdates` | Compare image digests vs public registries → [[Milestone-6]] (D-016) | daily | 120 s |
| `docker.update` | Pull newest image + recreate with rollback (ad-hoc only, D-016) | — | 600 s |
| `system.reboot` | Delayed reboot (`shutdown -r +1`; ad-hoc only, needs `--enable-reboot`, D-018) | — | 10 s |
| `agent.ping` | No-op; verifies liveness/latency | — | 5 s |
| `agent.info` | Re-report OS/kernel/agent version | on enroll + daily | 10 s |

> [!note] Adding a job type
> A job type = name + params schema + result schema + agent handler (Go) + server ingester (TS). The schemas live as JSON Schema files in `schema/` — the single source of truth from which TS types and Go structs are generated, so the two sides can't drift ([[Decision-Log|D-009]]). New job types **must** be documented here and in [[API-Reference]] — see [[Documentation-Rules]].

## Result envelope

Every result uses the same envelope (see [[Communication-Protocol]] for transport):

```json
{
  "job_id": "j_01J2X9...",
  "type": "metrics.collect",
  "status": "ok | error | timeout | unsupported",
  "started_at": "...",
  "duration_ms": 84,
  "error": "only when status != ok",
  "payload": { }
}
```

- `unsupported` = agent doesn't have this job type (version skew) or the capability is missing (e.g. Docker not installed). The server marks the capability off and stops scheduling it.

## Targeting

Jobs target either:
- a **single agent** (`agent_id`), or
- a **tag** (e.g. `docker`, `production`) — the scheduler expands the tag to per-agent jobs at enqueue time.

Tags are assigned in the dashboard per agent. See [[Database-Schema]].

Related: [[Monitoring-Metrics]] · [[Docker-Monitoring]] · [[Update-Management]] · [[Security]]
