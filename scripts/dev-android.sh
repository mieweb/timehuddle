#!/usr/bin/env bash
# android live reload: inspect existing services before any PM2 changes, reuse
# compatible endpoints, and give new processes names scoped to this folder.
# Then sync Capacitor and open Android Studio; build/run remains a separate action.

set -euo pipefail

VITE_PORT=3000
BACKEND_PORT=3100
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

# ── 1. Detect LAN IP ──────────────────────────────────────────────────────────
IP="${DEV_LAN_IP:-}"

# macOS: try en0/en1/en2 via ipconfig
if [[ -z "$IP" ]] && command -v ipconfig >/dev/null 2>&1; then
  for iface in en0 en1 en2; do
    CANDIDATE=$(ipconfig getifaddr "$iface" 2>/dev/null || true)
    if [[ -n "$CANDIDATE" ]]; then
      IP="$CANDIDATE"
      break
    fi
  done
fi

# Linux: try ip route, then hostname -I
if [[ -z "$IP" ]] && command -v ip >/dev/null 2>&1; then
  IP=$(ip route get 1.1.1.1 2>/dev/null | awk '/src/ { for(i=1;i<=NF;i++) if($i=="src") { print $(i+1); exit } }' || true)
fi

if [[ -z "$IP" ]] && command -v hostname >/dev/null 2>&1; then
  IP=$(hostname -I 2>/dev/null | awk '{print $1}' || true)
fi

if [[ -z "$IP" ]]; then
  echo "ERROR: Could not detect a LAN IP address." >&2
  echo "       Set DEV_LAN_IP=<your-ip> to override, or ensure Wi-Fi is connected." >&2
  exit 1
fi

echo "🌐  Local IP      : $IP"
echo "⚡  Vite dev URL  : http://$IP:$VITE_PORT"
echo "🔧  Backend URL   : http://$IP:$BACKEND_PORT"
echo ""

# Inspect both roles before changing PM2. Existing processes in other folders
# are never replaced; incompatible same-folder services must be stopped explicitly.
PLAN=$(node "$ROOT_DIR/scripts/legacy-mobile-preflight.mjs" "$ROOT_DIR" "$IP" "$VITE_PORT" "$BACKEND_PORT" android)
IFS=$'\t' read -r FRONTEND_NAME FRONTEND_ACTION BACKEND_NAME BACKEND_ACTION FRONTEND_ID BACKEND_ID <<< "$PLAN"
FRONTEND_TARGET="$FRONTEND_NAME"
if [[ "$FRONTEND_ID" != "-" ]]; then FRONTEND_TARGET="$FRONTEND_ID"; fi

# Reuse an existing backend on the expected endpoint; otherwise create only
# this folder's PM2 entry. Existing stopped records are restarted only by their inspected PM2 id.
if [[ "$BACKEND_ACTION" == "start" ]]; then
TEMP_EC=$(mktemp /tmp/timehuddle-backend-XXXXXX.json)
cat > "$TEMP_EC" << ECOSYSTEM
[{
  "name": "$BACKEND_NAME",
  "script": "npm",
  "args": "run start",
  "cwd": "$ROOT_DIR/meteor-backend",
  "watch": false,
  "autorestart": true,
  "max_restarts": 5,
  "env": {
    "NODE_ENV": "development",
    "FORCE_COLOR": "1",
    "TRUSTED_ORIGINS": "http://localhost:3000,http://$IP:$VITE_PORT",
    "BETTER_AUTH_URL": "http://$IP:$VITE_PORT"
  }
}]
ECOSYSTEM

pm2 start "$TEMP_EC" >/dev/null 2>&1
rm "$TEMP_EC"
echo "✅  $BACKEND_NAME running (TRUSTED_ORIGINS includes http://$IP:$VITE_PORT)."
echo ""
elif [[ "$BACKEND_ACTION" == "restart" ]]; then
  pm2 restart "$BACKEND_ID" >/dev/null
  echo "✅  Restarted $BACKEND_NAME in this folder."
else
  echo "✅  Reusing backend at http://$IP:$BACKEND_PORT."
fi

# ── Frontend ──────────────────────────────────────────────────────────────────
if [[ "$FRONTEND_ACTION" == "start" ]]; then
  echo "♻️   Registering $FRONTEND_NAME in PM2..."
TEMP_FE=$(mktemp /tmp/timehuddle-frontend-XXXXXX.json)
cat > "$TEMP_FE" << ECOSYSTEM
[{
  "name": "$FRONTEND_NAME",
  "script": "npm",
  "args": "run dev:mobile -- --strictPort --port $VITE_PORT",
  "cwd": "$ROOT_DIR",
  "watch": false,
  "autorestart": true,
  "max_restarts": 5,
  "env": {
    "NODE_ENV": "development",
    "FORCE_COLOR": "1",
    "CAPACITOR": "1",
    "VITE_TIMECORE_URL": "http://$IP:$BACKEND_PORT"
  }
}]
ECOSYSTEM

pm2 start "$TEMP_FE" >/dev/null 2>&1
rm "$TEMP_FE"
elif [[ "$FRONTEND_ACTION" == "restart" ]]; then
  pm2 restart "$FRONTEND_ID" >/dev/null
  echo "✅  Restarted $FRONTEND_NAME in this folder."
else
  echo "✅  Reusing frontend at http://$IP:$VITE_PORT."
fi

echo "⏳  Waiting for Vite to be ready at http://$IP:$VITE_PORT ..."
RETRIES=120
until curl -sf "http://$IP:$VITE_PORT" >/dev/null 2>&1 && curl -sf "http://$IP:$BACKEND_PORT/health" >/dev/null 2>&1; do
  RETRIES=$((RETRIES - 1))
  if [[ $RETRIES -le 0 ]]; then
    echo "ERROR: Mobile endpoints did not become ready within 120 seconds." >&2
    echo "       Check logs with: pm2 logs $FRONTEND_TARGET" >&2
    exit 1
  fi
  sleep 1
done
echo "✅  Vite is ready."
echo ""

# A successful curl alone could be another checkout. Verify listener ownership
# after startup/restart, before putting these addresses into a native shell.
node "$ROOT_DIR/scripts/legacy-mobile-preflight.mjs" --verify "$ROOT_DIR" "$IP" "$VITE_PORT" "$BACKEND_PORT" android

# ── 4. Sync Capacitor ─────────────────────────────────────────────────────────
echo "🔄  Syncing Capacitor (live-reload → http://$IP:$VITE_PORT)..."
CAPACITOR_SERVER_URL="http://$IP:$VITE_PORT" npx cap sync android
echo ""

# ── 5. Open Android Studio ────────────────────────────────────────────────────
echo "🚀  Opening Android Studio — build & run on your device from there."
npx cap open android

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  Vite  → http://$IP:$VITE_PORT   (pm2: $FRONTEND_NAME)"
echo "  API   → http://$IP:$BACKEND_PORT ($BACKEND_ACTION)"
echo ""
echo "  pm2 logs $FRONTEND_TARGET   tail Vite output"
echo "  pm2 stop $FRONTEND_TARGET       stop this frontend"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
