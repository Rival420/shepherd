---
tags: [overview, moc]
created: 2026-08-05
---

# 🐑 Shepherd — Home

**Shepherd** is a lightweight, self-hosted VPS fleet management tool built on a **server–agent architecture**. One central server (the *shepherd*) hands out jobs; small agents (the *flock*) installed on every VPS poll the server, execute jobs, and report results back.

> [!important] This vault is the master design document
> These docs are the source of truth for what Shepherd is and how it works. They serve as the **master prompt for coding agents**. Read [[Documentation-Rules]] before writing any code.

## Why Shepherd exists

Managing a handful of VPSes by hand is tedious:

- SSH-ing into each box to check disk space, CPU, and memory
- Forgetting which machines have pending OS updates
- No overview of which Docker containers are running (or silently dead)
- No alerting when a disk fills up at 3 AM

Shepherd replaces that with a single dashboard and a pull-based agent that needs **zero open inbound ports** on your VPSes.

## Core ideas

1. **Pull, not push** — agents call home; the server never connects to an agent. See [[Communication-Protocol]].
2. **Jobs, not daemons** — everything the agent does is a *job* handed out by the server. See [[Job-System]].
3. **Docker-aware** — container status, health, images, and restarts are first-class metrics. See [[Docker-Monitoring]].
4. **No server for the server** — the central component runs on Cloudflare Workers + D1: nothing to patch, nothing to monitor, ~free at this scale. See [[Server]] and [[Decision-Log|D-008]].
5. **Boring where it counts** — the agent is a single static Go binary; the protocol is plain HTTPS + JSON.

## Map of Content

### Architecture
- [[Architecture-Overview]] — the big picture
- [[Server]] — the central shepherd
- [[Agent]] — what runs on each VPS
- [[Communication-Protocol]] — how they talk
- [[Security]] — enrollment, auth, threat model

### Features
- [[Job-System]] — the heart of Shepherd
- [[Monitoring-Metrics]] — CPU, memory, disk, network, uptime
- [[Docker-Monitoring]] — containers, images, health
- [[Update-Management]] — OS package updates
- [[CVE-Warnings]] — critical and exploited CVEs that pending updates fix
- [[Alerting]] — thresholds and notifications

### Data & API
- [[Database-Schema]] — what the server stores
- [[API-Reference]] — HTTP endpoints

### Operations
- [[Deployment]] — running the server
- [[Agent-Installation]] — enrolling a VPS
- [[Configuration]] — config files & env vars

### Planning
- [[MVP]] — what we build first *(all build items complete)*
- [[Milestone-6]] — fleet operations: image updates, auto patching, reboot, logs
- [[Future-Ideas]] — parking lot
- [[Decision-Log]] — why things are the way they are
- [[Documentation-Rules]] — ⚠️ mandatory rules for coding agents

## Glossary

See [[Glossary]] for terminology used throughout this vault.
