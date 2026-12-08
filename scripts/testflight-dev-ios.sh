#!/usr/bin/env bash
# Open Xcode on the "TimeHuddle Dev" TestFlight app (com.mieweb.timehuddledev → timecore-dev).
#
# The project itself still builds the production app. This asks for the dev identity from
# ios/testflight-dev.xcconfig through XCODE_XCCONFIG_FILE, which Xcode only reads when this
# command starts it. Build/archive/upload remain a separate, explicit action in Xcode.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

# An Xcode that is already running would ignore the variable and archive the production app.
if pgrep -x Xcode >/dev/null; then
  echo "ERROR: Xcode is already running. Quit it (Cmd+Q) and run this again." >&2
  echo "       Otherwise it would build the production app, not TimeHuddle Dev." >&2
  exit 1
fi

CAPACITOR=1 \
  VITE_PUBLIC_APP_URL=https://timehuddledev.os.mieweb.org \
  VITE_NATIVE_APP_SCHEME=timehuddledev \
  npx vite build --mode testflight

# Without .env.testflight (gitignored, so absent in a fresh worktree) the backend URL falls
# back to localhost and the app on a phone cannot connect.
if ! grep -rqF "https://timecore-dev.os.mieweb.org" dist --include='*.js'; then
  echo "ERROR: the build does not point at timecore-dev. Copy .env.testflight into $ROOT_DIR." >&2
  exit 1
fi
OTA_CHANNEL=testflight npx cap sync ios
python3 scripts/patch-ios-spm.py

XCODE="$(dirname "$(xcode-select -p)")/MacOS/Xcode"
echo "Opening Xcode as com.mieweb.timehuddledev (TimeHuddle Dev) ..."
XCODE_XCCONFIG_FILE="$ROOT_DIR/ios/testflight-dev.xcconfig" \
  "$XCODE" "$ROOT_DIR/ios/App/App.xcodeproj" >/dev/null 2>&1 &
