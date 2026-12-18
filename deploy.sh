#!/bin/sh
# Deploy the leanback proxy to the Raspberry Pi and rebuild the container.
#
#   ./deploy.sh                    # eddie@192.168.1.69
#   ./deploy.sh eddie@192.168.1.69
#   LEANBACK_PORT=8600 ./deploy.sh # listen on a different host port
#
# The proxy is stateless: there is no data/ directory to preserve. UMP media is
# relayed through this container, so the Pi does carry the video bytes.
set -eu

TARGET="${1:-eddie@192.168.1.69}"
HOST="${TARGET#*@}"
DEST="/mnt/ssd1/leanback-proxy"
PORT="${LEANBACK_PORT:-8500}"
SRC="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

echo "==> source: $SRC"
echo "==> target: $TARGET:$DEST"

rsync -av --delete \
  --exclude '.git/' \
  --exclude 'node_modules/' \
  --exclude '.DS_Store' \
  --exclude '.env' \
  --exclude 'certs/' \
  --exclude 'data/' \
  --exclude '*.log' \
  --exclude '*.pid' \
  "$SRC/" "$TARGET:$DEST/"

echo "==> rebuilding container (first build pulls node:22-bookworm-slim)"
ssh "$TARGET" "cd '$DEST' && LEANBACK_PORT='$PORT' docker compose up -d --build leanback-proxy"

echo "==> waiting for health"
i=0
while [ "$i" -lt 20 ]; do
  i=$((i + 1))
  sleep 3
  # Try HTTPS first (-k: the cert is for the domain, not this LAN IP), then HTTP.
  if out=$(curl -fsSk --max-time 5 "https://$HOST:$PORT/__tt/health" 2>/dev/null) || \
     out=$(curl -fsS  --max-time 5 "http://$HOST:$PORT/__tt/health" 2>/dev/null); then
    echo "$out"
    echo "==> deployed"
    echo "    TV (HTTP):  http://$HOST:$PORT/tv"
    echo "    TV (HTTPS): https://<your-cert-domain>:$PORT/tv  (use this one for sign-in/history)"
    exit 0
  fi
done

echo "!! health check never came up; check: ssh $TARGET 'docker logs --tail 80 leanback-proxy'" >&2
exit 1
