#!/usr/bin/env bash
# Cross-compile agent release binaries into the Worker's static assets and
# stage install.sh — run automatically by `npm run deploy` (server/package.json).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/server/public/releases"

CONFIG="$ROOT/server/wrangler.jsonc"
[[ -f "$CONFIG" ]] || { echo "error: server/wrangler.jsonc missing — copy wrangler.example.jsonc and fill it in (README.md)" >&2; exit 1; }
BASE_URL=$(sed -nE 's|^[[:space:]]*"BASE_URL":[[:space:]]*"(https://[A-Za-z0-9.:-]+)/?".*|\1|p' "$CONFIG")
if [[ -z "$BASE_URL" || "$BASE_URL" == *example.com ]]; then
  echo "error: set BASE_URL in server/wrangler.jsonc to your own https:// URL" >&2
  exit 1
fi
mkdir -p "$OUT"

cd "$ROOT/agent"
for arch in amd64 arm64; do
  echo "building linux/$arch…"
  CGO_ENABLED=0 GOOS=linux GOARCH=$arch go build -ldflags="-s -w" -o "$OUT/shepherd-agent-linux-$arch" ./cmd/shepherd-agent
done
# the served installer defaults to this deployment's own URL
sed "s|^SERVER=\"\".*|SERVER=\"$BASE_URL\"|" "$ROOT/deploy/install.sh" > "$ROOT/server/public/install.sh"
grep -qF "SERVER=\"$BASE_URL\"" "$ROOT/server/public/install.sh" || { echo "error: could not stamp install.sh" >&2; exit 1; }
echo "staged: $(ls "$OUT") + install.sh"
