---
tags: [architecture, protocol]
---

# Communication Protocol

All communication is **agent-initiated HTTPS with JSON bodies**. One primary endpoint does almost all the work: the check-in.

## Check-in

`POST /api/v1/checkin`

### Request

```json
{
  "agent": {
    "version": "0.3.1",
    "hostname": "vps-web-01",
    "os": "ubuntu 24.04",
    "kernel": "6.8.0-45-generic",
    "docker": true
  },
  "results": [
    {
      "job_id": "j_01J2X9...",
      "type": "metrics.collect",
      "status": "ok",
      "started_at": "2026-08-05T10:14:02Z",
      "duration_ms": 84,
      "payload": { "...": "job-type-specific result, see Job-System" }
    }
  ]
}
```

Headers:
- `Authorization: Bearer <agent_token>`
- `X-Shepherd-Agent-Id: <agent_id>`

### Response

```json
{
  "jobs": [
    {
      "id": "j_01J2XA...",
      "type": "docker.inspect",
      "timeout_s": 30,
      "report_now": false,
      "params": {}
    }
  ],
  "poll_interval_s": 30
}
```

- `poll_interval_s` lets the server tune the fleet's cadence without agent redeploys.
- `report_now: true` → agent checks in again immediately after finishing that job (used for ad-hoc "refresh now" UX).

### Ad-hoc job latency

There is **no long-poll in v1** ([[Decision-Log|D-010]]): the Worker answers every check-in immediately, and ad-hoc jobs are picked up on the agent's next poll — worst case one poll interval (~30 s). `report_now` then delivers the result straight back. If instant delivery is ever needed, the upgrade path is a Durable Object per agent ([[Future-Ideas]]), not held-open requests.

## Enrollment

`POST /api/v1/enroll`

```json
{ "enroll_token": "one-time-or-limited-use token", "hostname": "vps-web-01" }
```

Response: `{ "agent_id": "a_...", "agent_token": "shp_..." }` — stored in the agent's config file. Full flow and threat model in [[Security]].

## Error semantics

| HTTP status | Agent behavior |
|---|---|
| 200 | Normal processing |
| 401 | Token invalid/revoked → agent logs loudly, retries with backoff (token may be re-issued server-side) |
| 409 | Agent version too old / protocol mismatch → log, keep polling at low frequency |
| 5xx / network error | Exponential backoff (max 10 min), spool results locally |

## Versioning

- Path-versioned API (`/api/v1/`). Breaking changes bump the version; server supports N and N-1 during migration windows.
- Every result payload carries the job type's schema implicitly; job types are versioned by name (e.g. `metrics.collect` → `metrics.collect.v2` if the shape must break). See [[Job-System]].
- The envelope and all payload shapes are defined as JSON Schema in `schema/` — the single source of truth both the TS server and Go agent generate their types from ([[Decision-Log|D-009]]).

## Idempotency & delivery guarantees

- Job delivery: **at-least-once.** A job stays queued until a result for its `job_id` arrives; agents may receive a job again after a crash — a `delivered` job with no result is requeued by the minute cron after 15 min ([[Decision-Log|D-011]]). Job handlers must be safe to re-run (all v1 catalog jobs are read-only except `updates.apply`, which guards itself with a lock file).
- Result delivery: **at-least-once** via the agent spool; server dedupes on `job_id`.

Related: [[API-Reference]] · [[Job-System]] · [[Security]]
