---
tags: [overview, reference]
---

# Glossary

| Term | Meaning |
|---|---|
| **Shepherd** | The whole project; also shorthand for the central server. |
| **Server** | The central component. Stores state, hands out jobs, serves the dashboard. See [[Server]]. |
| **Agent** | Small binary running on each VPS. Polls the server for jobs, executes them, reports results. See [[Agent]]. |
| **Flock** | Informal name for the set of all enrolled agents/VPSes. |
| **Job** | A unit of work the server asks an agent to perform (e.g. "collect metrics", "list containers"). See [[Job-System]]. |
| **Job type** | A named, versioned kind of job with a defined payload and result schema (e.g. `metrics.collect`). |
| **Check-in** | One poll cycle: agent asks for jobs, optionally receives some, reports results. |
| **Enrollment** | One-time process of registering a new agent with the server using an enrollment token. See [[Security]]. |
| **Agent token** | Long-lived per-agent secret issued at enrollment, used to authenticate every check-in. |
| **Heartbeat** | Implicit liveness signal — every check-in updates the agent's `last_seen` timestamp. |
| **Stale agent** | An agent that has missed check-ins beyond the configured threshold; triggers an alert. See [[Alerting]]. |
| **Snapshot** | The most recent full metrics report from an agent (current state, as opposed to history). |
| **Worker** | The Cloudflare Worker that IS the Shepherd server — handles all HTTP + cron work. See [[Server]]. |
| **D1** | Cloudflare's serverless SQLite-compatible database; holds all server state. See [[Database-Schema]]. |
| **Cron Trigger** | Cloudflare's scheduled invocation of the Worker (UTC); drives scheduling, offline detection, retention. |
| **Access** | Cloudflare Access (Zero Trust) — authenticates the admin in front of the dashboard. See [[Security]]. |
| **`schema/`** | JSON Schema files defining all job payloads and the check-in envelope; TS + Go types are generated from them. |
