---
tags: [feature, alerting]
---

# Alerting

Shepherd's job is to tell you about problems **before** you notice them yourself. Alert rules are evaluated server-side: on every result ingest, plus a 60 s timer for absence-based rules (stale agents).

## Built-in rules (defaults, all thresholds configurable)

| Rule | Default trigger | Source |
|---|---|---|
| Agent offline | no check-in for 5 min | check-in timestamps |
| Disk usage high | any mount ≥ 85% (warn) / ≥ 95% (critical) | [[Monitoring-Metrics]] |
| Inodes high | ≥ 90% | [[Monitoring-Metrics]] |
| CPU sustained | avg ≥ 90% for 10 min | [[Monitoring-Metrics]] |
| Memory sustained | available < 10% for 10 min | [[Monitoring-Metrics]] |
| Container down | tracked container left `running` state | [[Docker-Monitoring]] |
| Container restart loop | ≥3 restarts in 10 min | [[Docker-Monitoring]] |
| Container unhealthy | unhealthy 2 consecutive samples | [[Docker-Monitoring]] |
| Security updates stale | security updates pending > 3 days | [[Update-Management]] |
| Reboot pending | reboot required > 7 days | [[Update-Management]] |
| Exploited CVE | pending update fixes a CVE in the CISA KEV catalog (critical) | [[CVE-Warnings]] |
| Critical CVE | pending update fixes a CVE with CVSS ≥ 9.0 (critical) | [[CVE-Warnings]] |

Per-agent and per-tag overrides supported (e.g. a build box is allowed 100% CPU).

## Alert lifecycle

```
firing ──(condition clears)──► resolved
   │
   └─(user)──► acknowledged (stays visible, stops re-notifying)
```

- **Deduplication:** one open alert per (rule, agent, subject) — no repeat storms.
- **Flap damping:** a rule must be clear for 5 min before `resolved` is sent; re-firing within that window keeps the original alert.
- **Reminders:** unacknowledged critical alerts re-notify every 6 h (configurable).

## Notification channels (v1)

| Channel | Notes |
|---|---|
| **ntfy** | Simplest push; default recommendation. Plain HTTPS POST |
| **Email** | Resend-compatible HTTP API (`{from, to, subject, text}` + Bearer key in `SHEPHERD_EMAIL_API_KEY`) — raw SMTP from a Worker is not practical ([[Decision-Log|D-014]]) |
| **Generic webhook** | JSON POST, HMAC-signed (`SHEPHERD_WEBHOOK_SECRET`) — integrate anything else yourself |

> [!note] No Telegram — dropped at the owner's request (D-014).

All channels are outbound `fetch` calls from the Worker — no channel may require inbound connections or raw TCP.

Channels are configured server-side ([[Configuration]]); each rule can route to one or more channels, with a severity filter (e.g. webhook gets everything, phone push only critical).

## Message format

```
🔴 [critical] vps-web-01: disk / at 96% (threshold 95%)
🟢 [resolved] vps-web-01: disk / back at 78%
```

Every notification links back to the relevant dashboard page.

Related: [[Server]] · [[Configuration]] · [[Database-Schema]]
