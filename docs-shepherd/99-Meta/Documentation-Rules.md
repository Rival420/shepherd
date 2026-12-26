---
tags: [meta, rules]
---

# Documentation Rules

> [!important] Binding rules for anyone (human or AI) writing code in this repo
> This vault is the master design doc **and** the master prompt for coding agents. Code and docs must never drift apart. These rules are mirrored in the repo-root `CLAUDE.md` so coding agents load them automatically.

## The core rule

**If code gets written or changed, update the affected docs in the same commit/PR.** Not later. Not "in a follow-up".

## What triggers which doc update

| You changed… | You must update… |
|---|---|
| An API endpoint (new/changed/removed) | [[API-Reference]], and [[Communication-Protocol]] if it's an agent endpoint |
| A job type (new type, params, result shape, timeout, schedule default) | [[Job-System]] + its feature page ([[Monitoring-Metrics]] / [[Docker-Monitoring]] / [[Update-Management]]) |
| A DB table/column/index or migration | [[Database-Schema]] |
| Config keys, `wrangler.jsonc` (bindings/crons/vars), Worker secrets, defaults | [[Configuration]] |
| Files in `schema/` (new/changed JSON Schemas) | [[Job-System]] + [[Communication-Protocol]] if the envelope changed |
| Alert rules, thresholds, lifecycle, notifiers | [[Alerting]] |
| Auth, tokens, enrollment, sandboxing, privileges | [[Security]] |
| Install script, systemd units, deploy artifacts | [[Agent-Installation]] / [[Deployment]] |
| Component responsibilities or module layout | [[Server]] / [[Agent]] / [[Architecture-Overview]] |
| A non-obvious design choice (library, trade-off, rejected alternative) | Append an entry to the [[Decision-Log]] |
| Finished/descoped milestone items | [[MVP]] / [[Future-Ideas]] |
| New recurring terminology | [[Glossary]] |

## How to update

1. **Docs describe intent + contracts**, code is authoritative for implementation detail. Don't paste code into docs; describe shapes and behavior.
2. Keep the Obsidian conventions: frontmatter tags, `[[wikilinks]]` between related pages, callouts (`> [!note]`) for emphasis.
3. If a doc says one thing and code needs another: **stop, update the doc first** (it's the design), then implement. If the change is significant, log it in the [[Decision-Log]].
4. New pages: create them in the right numbered folder and link them from [[Home]]'s Map of Content.
5. Never delete a decision from the [[Decision-Log]] — supersede it with a new entry.

## Definition of done (for any code task)

- [ ] Code works and is tested
- [ ] Every row of the table above that applies has been handled
- [ ] New decisions logged
- [ ] [[Home]] MoC updated if pages were added
