---
tags: [data, api]
---

# API Reference

All endpoints under `/api/v1/`. JSON in/out. Served by the Worker's `fetch()` handler. Two auth realms:
- **Agent endpoints** — public routes, `Authorization: Bearer <agent_token>` ([[Security]])
- **Dashboard endpoints** — behind Cloudflare Access; the Worker validates the `Cf-Access-Jwt-Assertion` header ([[Security]])

## Agent endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/v1/enroll` | Exchange enrollment token for agent credentials |
| POST | `/api/v1/checkin` | Deliver results, receive jobs — full contract in [[Communication-Protocol]] |

That's it. The agent surface is deliberately tiny.

## Dashboard endpoints

### Fleet
| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/agents` | Fleet overview (snapshot per agent) |
| GET | `/api/v1/agents/{id}` | Agent detail + capabilities + tags |
| PATCH | `/api/v1/agents/{id}` | Rename, `auto_security_updates` flag (D-017) |
| DELETE | `/api/v1/agents/{id}` | Revoke + remove agent |
| POST | `/api/v1/enroll-tokens` | Create enrollment token |

### Data
| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/agents/{id}/metrics?range=48h` | Time series for charts — [[Monitoring-Metrics]] |
| GET | `/api/v1/agents/{id}/containers` | Current containers + image-update flags — [[Docker-Monitoring]], [[Milestone-6]] |
| GET | `/api/v1/agents/{id}/container-events` | 7-day state timeline |
| GET | `/api/v1/agents/{id}/updates` | Pending updates snapshot — [[Update-Management]] |
| GET | `/api/v1/agents/{id}/cves` | Counts + exploited/critical CVEs that pending updates fix — [[CVE-Warnings]] |

### Jobs
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/v1/agents/{id}/jobs` | Enqueue ad-hoc job `{type, params}` — [[Job-System]] |
| GET | `/api/v1/agents/{id}/jobs?limit=50` | Job history/log |
| GET | `/api/v1/jobs/{id}` | Single job incl. raw result |
| GET/POST/PATCH/DELETE | `/api/v1/schedules[...]` | Manage recurring schedules |

### Alerts
| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/alerts?state=open\|all` | List alerts — [[Alerting]] |
| POST | `/api/v1/alerts/{id}/ack` | Acknowledge a firing alert |

(Thresholds and channels are keys under `/api/v1/settings` — no separate alert-config endpoint.)

### Settings
| Method | Path | Purpose |
|---|---|---|
| GET/PUT | `/api/v1/settings` | Notifiers, retention — [[Configuration]] |

(No login/logout endpoints — authentication is entirely Cloudflare Access, [[Security]].)

## Conventions

- Errors: `{ "error": { "code": "not_found", "message": "..." } }` with matching HTTP status
- Pagination: `?limit=&cursor=` (cursor = last ULID)
- All timestamps UTC ISO-8601

> [!note] Keep in sync
> Any endpoint added/changed in code must be reflected here — [[Documentation-Rules]].
