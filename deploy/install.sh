#!/usr/bin/env bash
# Shepherd agent installer — docs-shepherd/04-Operations/Agent-Installation.md
#
#   curl -fsSL https://shepherd.example.com/install.sh | sudo bash -s -- --token <enroll-token>
#
# Flags:
#   --token <t>    enrollment token (required for first install; optional for upgrades)
#   --server <url> Shepherd server (default: the server this script was downloaded from)
#   --enable-updates  let the agent apply OS updates (sudo rule + relaxed sandbox)
#   --enable-reboot   let the agent reboot this host (sudo rule + relaxed sandbox)
#   --uninstall    stop and remove the agent, its user, config, and spool
#
# Idempotent: re-running upgrades the binary and keeps the existing enrollment.
# Re-running without --enable-* keeps existing grants; with any, it replaces them.
set -euo pipefail

SERVER="" # stamped with your BASE_URL by scripts/build-agents.sh
TOKEN=""
UNINSTALL=0
ENABLE_UPDATES=0
ENABLE_REBOOT=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server) SERVER="${2%/}"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --enable-updates) ENABLE_UPDATES=1; shift ;;
    --enable-reboot) ENABLE_REBOOT=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "unknown argument: $1" >&2; exit 1 ;;
  esac
done

[[ $EUID -eq 0 ]] || { echo "error: run as root (sudo)" >&2; exit 1; }

BIN=/usr/local/bin/shepherd-agent
UNIT=/etc/systemd/system/shepherd-agent.service
CONF_DIR=/etc/shepherd
SPOOL_DIR=/var/lib/shepherd

SUDOERS_FILE=/etc/sudoers.d/shepherd-agent

if [[ $UNINSTALL -eq 1 ]]; then
  systemctl disable --now shepherd-agent 2>/dev/null || true
  rm -f "$UNIT" "$BIN" "$SUDOERS_FILE"
  rm -rf "$CONF_DIR" "$SPOOL_DIR"
  userdel shepherd 2>/dev/null || true
  systemctl daemon-reload
  echo "Shepherd agent removed."
  exit 0
fi

[[ -n "$SERVER" ]] || { echo "error: --server required" >&2; exit 1; }

case "$(uname -m)" in
  x86_64) ARCH=amd64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
  *) echo "error: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

echo "→ downloading agent (linux/$ARCH) from $SERVER"
curl -fsSL "$SERVER/releases/shepherd-agent-linux-$ARCH" -o "$BIN.tmp"
chmod 755 "$BIN.tmp"
mv "$BIN.tmp" "$BIN"

id shepherd >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin -d /nonexistent shepherd

DOCKER_GROUP_LINE=""
if [[ -S /var/run/docker.sock ]]; then
  DOCKER_GROUP_LINE="SupplementaryGroups=docker"
  echo "→ docker socket found; agent gets docker group access"
fi

mkdir -p "$CONF_DIR" "$SPOOL_DIR"
chown shepherd "$SPOOL_DIR"

if [[ -f "$CONF_DIR/agent.toml" ]]; then
  echo "→ existing enrollment found, keeping it (upgrade)"
else
  [[ -n "$TOKEN" ]] || { echo "error: --token required for first install" >&2; exit 1; }
  echo "→ enrolling with $SERVER"
  HTTP_CODE=$(curl -s -o /tmp/shepherd-enroll.json -w "%{http_code}" -X POST "$SERVER/api/v1/enroll" \
    -d "{\"enroll_token\":\"$TOKEN\",\"hostname\":\"$(hostname)\"}")
  if [[ "$HTTP_CODE" != "201" ]]; then
    echo "error: enrollment failed (HTTP $HTTP_CODE): $(cat /tmp/shepherd-enroll.json)" >&2
    rm -f /tmp/shepherd-enroll.json
    exit 1
  fi
  AGENT_ID=$(grep -o '"agent_id":"[^"]*"' /tmp/shepherd-enroll.json | cut -d'"' -f4)
  AGENT_TOKEN=$(grep -o '"agent_token":"[^"]*"' /tmp/shepherd-enroll.json | cut -d'"' -f4)
  rm -f /tmp/shepherd-enroll.json
  [[ -n "$AGENT_ID" && -n "$AGENT_TOKEN" ]] || { echo "error: malformed enrollment response" >&2; exit 1; }

  cat > "$CONF_DIR/agent.toml" <<EOF
server_url = "$SERVER"
agent_id = "$AGENT_ID"
agent_token = "$AGENT_TOKEN"
spool_dir = "$SPOOL_DIR"
EOF
  chmod 600 "$CONF_DIR/agent.toml"
  chown shepherd "$CONF_DIR/agent.toml"
fi

# Narrow sudoers rules — smallest-grant principle (D-018): package manager
# only with --enable-updates, shutdown only with --enable-reboot.
if [[ $ENABLE_UPDATES -eq 1 || $ENABLE_REBOOT -eq 1 ]]; then
  {
    [[ $ENABLE_UPDATES -eq 1 ]] && echo "shepherd ALL=(root) NOPASSWD: /usr/bin/apt-get, /usr/bin/dnf"
    [[ $ENABLE_REBOOT -eq 1 ]] && echo "shepherd ALL=(root) NOPASSWD: /usr/sbin/shutdown"
    true
  } > "$SUDOERS_FILE.tmp"
  chmod 0440 "$SUDOERS_FILE.tmp"
  if visudo -cf "$SUDOERS_FILE.tmp" >/dev/null; then
    mv "$SUDOERS_FILE.tmp" "$SUDOERS_FILE"
    echo "→ sudoers rules installed (updates: $ENABLE_UPDATES, reboot: $ENABLE_REBOOT)"
  else
    rm -f "$SUDOERS_FILE.tmp"
    echo "warning: sudoers validation failed — privileged jobs stay disabled" >&2
  fi
fi

# The sandbox must match the grants actually on disk (not just this run's flags:
# a flagless upgrade keeps the old sudoers file). sudo cannot work under
# NoNewPrivileges, and with User= systemd can also turn that on implicitly for
# the seccomp-based options — so any grant drops that whole set (D-020).
GRANT_UPDATES=0
GRANT_REBOOT=0
if [[ -f "$SUDOERS_FILE" ]]; then
  if grep -q '/usr/bin/apt-get' "$SUDOERS_FILE"; then GRANT_UPDATES=1; fi
  if grep -q '/usr/sbin/shutdown' "$SUDOERS_FILE"; then GRANT_REBOOT=1; fi
fi

SANDBOX="PrivateTmp=true
ProtectControlGroups=true"
if [[ $GRANT_UPDATES -eq 0 ]]; then
  # package managers write all over /usr, /etc, /boot, /var
  SANDBOX+="
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$SPOOL_DIR"
fi
if [[ $GRANT_UPDATES -eq 0 && $GRANT_REBOOT -eq 0 ]]; then
  SANDBOX+="
NoNewPrivileges=true
ProtectKernelTunables=true
ProtectKernelModules=true
RestrictSUIDSGID=true
RestrictRealtime=true
LockPersonality=true
MemoryDenyWriteExecute=true
CapabilityBoundingSet=
AmbientCapabilities="
else
  echo "→ sandbox relaxed so sudo works (updates: $GRANT_UPDATES, reboot: $GRANT_REBOOT)"
fi

cat > "$UNIT" <<EOF
[Unit]
Description=Shepherd monitoring agent
Documentation=$SERVER
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$BIN --config $CONF_DIR/agent.toml
Restart=always
RestartSec=5

User=shepherd
Group=shepherd
$DOCKER_GROUP_LINE

$SANDBOX

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable shepherd-agent >/dev/null 2>&1
# restart, not 'enable --now': --now doesn't restart an already-running
# service, which left upgrades running the old binary
systemctl restart shepherd-agent
sleep 2
if systemctl is-active --quiet shepherd-agent; then
  echo "✓ shepherd-agent $("$BIN" --version 2>/dev/null || echo '?') running — dashboard updates within ~30s"
else
  echo "✗ agent failed to start; inspect with: journalctl -u shepherd-agent -n 30" >&2
  exit 1
fi
