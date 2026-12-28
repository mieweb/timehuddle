#!/usr/bin/env bash
# ios live reload: inspect existing services before any PM2 changes, reuse
# compatible endpoints, and give new processes names scoped to this folder.
# Then sync Capacitor and open Xcode; build/run remains a separate action.

set -euo pipefail

VITE_PORT=3000
BACKEND_PORT=3100
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

# ── 1. Detect LAN IP ──────────────────────────────────────────────────────────
IP=""
for iface in en0 en1 en2; do
  CANDIDATE=$(ipconfig getifaddr "$iface" 2>/dev/null || true)
  if [[ -n "$CANDIDATE" ]]; then
    IP="$CANDIDATE"
    break
  fi
done

if [[ -z "$IP" ]]; then
  echo "ERROR: Could not detect a LAN IP address." >&2
  echo "       Make sure you are connected to Wi-Fi and try again." >&2
  exit 1
fi

echo "🌐  Local IP      : $IP"
echo "⚡  Vite dev URL  : http://$IP:$VITE_PORT"
echo "🔧  Backend URL   : http://$IP:$BACKEND_PORT"
echo ""

# Inspect both roles before changing PM2. Existing processes in other folders
# are never replaced; incompatible same-folder services must be stopped explicitly.
PLAN=$(node "$ROOT_DIR/scripts/legacy-mobile-preflight.mjs" "$ROOT_DIR" "$IP" "$VITE_PORT" "$BACKEND_PORT" ios)
IFS=$'\t' read -r FRONTEND_NAME FRONTEND_ACTION BACKEND_NAME BACKEND_ACTION FRONTEND_ID BACKEND_ID <<< "$PLAN"
FRONTEND_TARGET="$FRONTEND_NAME"
if [[ "$FRONTEND_ID" != "-" ]]; then FRONTEND_TARGET="$FRONTEND_ID"; fi

# Meteor is started separately; the preflight rejects a conflicting endpoint.
if [[ "$BACKEND_ACTION" == "reuse" ]]; then
  echo "✅  Reusing Meteor at http://$IP:$BACKEND_PORT."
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
RETRIES=30
until curl -sf "http://$IP:$VITE_PORT" >/dev/null 2>&1; do
  RETRIES=$((RETRIES - 1))
  if [[ $RETRIES -le 0 ]]; then
    echo "ERROR: Vite did not start within 30 seconds." >&2
    echo "       Check logs with: pm2 logs $FRONTEND_TARGET" >&2
    exit 1
  fi
  sleep 1
done
echo "✅  Vite is ready."
echo ""

# A successful curl alone could be another checkout. Verify listener ownership
# after startup/restart, before putting these addresses into a native shell.
node "$ROOT_DIR/scripts/legacy-mobile-preflight.mjs" --verify "$ROOT_DIR" "$IP" "$VITE_PORT" "$BACKEND_PORT" ios

# ── 4. Sync Capacitor ─────────────────────────────────────────────────────────
echo "🔄  Syncing Capacitor (live-reload → http://$IP:$VITE_PORT)..."
CAPACITOR_SERVER_URL="http://$IP:$VITE_PORT" npx cap sync ios
python3 scripts/patch-ios-spm.py
echo ""

# ── 5. Open Xcode ─────────────────────────────────────────────────────────────
echo "🚀  Opening Xcode — build & run on your device from there."
npx cap open ios

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  Vite   → http://$IP:$VITE_PORT   (pm2: $FRONTEND_NAME)"
echo "  Meteor → http://$IP:$BACKEND_PORT ($BACKEND_ACTION)"
echo ""
echo "  pm2 logs $FRONTEND_TARGET   tail Vite output"
echo "  pm2 stop $FRONTEND_TARGET       stop this frontend"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
