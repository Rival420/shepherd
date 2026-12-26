---
tags: [operations, agent]
---

# Agent Installation

Goal: enrolling a new VPS takes **under a minute**.

## Quick install

From the dashboard: *"Add VPS"* → generates an enrollment token and shows a copy-paste one-liner:

```
curl -fsSL https://shepherd.example.com/install.sh | sudo bash -s -- \
  --server https://shepherd.example.com \
  --token <enroll-token>
```

The script (source of truth: `deploy/install.sh`, published at `/install.sh` by the deploy build step, which fills in your own `BASE_URL` as the default server; binaries at `/releases/shepherd-agent-linux-{amd64,arm64}` — both paths are Access-bypassed public assets):

1. Detects arch (amd64/arm64) and downloads the matching agent binary to `/usr/local/bin/shepherd-agent` (atomic replace — rerunning upgrades in place)
2. Creates system user `shepherd` (adds `SupplementaryGroups=docker` to the unit only when the socket exists)
3. Calls `POST /enroll` → writes `/etc/shepherd/agent.toml` (mode 0600) with `agent_id` + `agent_token` — see [[Security]]; an existing config is kept (upgrade path)
4. Narrow sudoers rules only for the flags you pass: `--enable-updates` (package manager — `updates.apply`, [[Update-Management]]) and/or `--enable-reboot` (`shutdown` — `system.reboot`, [[Milestone-6]]/D-018). Rerunning without either flag keeps existing grants; passing any flag replaces them with exactly the ones passed
5. Generates + enables the systemd unit; its sandbox is relaxed only as far as the installed grants need (see [[Security]], D-020)
6. First check-in → the VPS appears in the dashboard within ~30 s

## Agent config file

`/etc/shepherd/agent.toml`:

```toml
server_url = "https://shepherd.example.com"
agent_id   = "a_01J2X..."
agent_token = "shp_..."          # secret — 0600

# optional
poll_interval_s = 30              # server may override per check-in
spool_dir = "/var/lib/shepherd"   # unreported-results spool
# allow_raw_commands = false      # future, see Security — server can never flip this
```

## Verifying

```
systemctl status shepherd-agent
journalctl -u shepherd-agent -f
```

Dashboard shows the agent green with `last_seen` a few seconds old.

## Removing a VPS

1. Dashboard → agent → *Revoke* (kills the token immediately)
2. On the VPS: `curl -fsSL https://shepherd.example.com/install.sh | sudo bash -s -- --uninstall` (stops unit, removes user, binary, config, spool, sudoers rule)

## Upgrading the agent

v1: rerun the install one-liner (idempotent; keeps existing enrollment if the config file is present). Self-update is in [[Future-Ideas]].

> [!note] Installs from before D-020
> Remote updates and reboots failed with `sudo: The "no new privileges" flag is set`. Rerun the installer once on each such VPS; existing grants are kept and the unit is regenerated.

Related: [[Agent]] · [[Security]] · [[Deployment]]
