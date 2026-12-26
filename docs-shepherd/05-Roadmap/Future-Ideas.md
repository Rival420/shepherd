---
tags: [roadmap, ideas]
---

# Future Ideas (Parking Lot)

Not in [[MVP]]. Recorded so good ideas don't die and scope creep doesn't win.

> [!note] Graduated to [[Milestone-6]] (2026-08-07)
> Docker image update detection + update, container log tail, `system.reboot`, and (new) opt-in auto security patching — reasoning in [[Decision-Log]] D-016…D-019.

## Likely next
- **Instant job delivery via Durable Objects** — one DO per agent holding a long-poll/WebSocket; removes the ~30 s ad-hoc latency of plain polling ([[Decision-Log|D-010]]).
- **Agent self-update** — server offers a new binary + checksum (R2 for release artifacts); agent swaps itself and restarts. Needs signing story first ([[Security]]).
- **Automated backup export to R2** — unblocked since R2 Paid is active ([[Decision-Log|D-014]], [[Deployment]]).

## Maybe
- **CVE scanning of container images** — would need a real scanner (Trivy/Grype) on the VPS; [[CVE-Warnings]] covers OS packages only.
- **Raw command execution** — per-agent local opt-in only; see the warning in [[Security]].
- **Docker actions**: start/stop, prune (reclaim the `system_df` bytes) — pull+recreate graduated with M6.
- **Private-registry support for image updates** — needs a credential story on agents (D-016 scoped it out).
- **SSL certificate expiry checks** — agent checks local certs and/or server probes public endpoints.
- **HTTP uptime checks from the server** — "is my site up" is adjacent to "is my VPS up".
- **systemd unit monitoring** — failed-unit detection, service restart job.
- **Public status page** — read-only, per-tag.
- **Mobile-friendly PWA** dashboard mode.

## Probably never (scope guard)
- Multi-tenancy / teams
- Log aggregation (use Loki)
- Full config management (use Ansible)
- Windows agents

When an idea graduates, move it into [[MVP]] (or a new milestone doc) and record the reasoning in the [[Decision-Log]].
