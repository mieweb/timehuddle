#!/usr/bin/env bash
# Open Xcode on the "TimeHuddle Dev" TestFlight app (com.mieweb.timehuddledev → timecore-dev).
#
# The project itself builds the production app, and the Xcode 27 window ignores
# XCODE_XCCONFIG_FILE. So this writes the Dev identity from ios/testflight-dev.xcconfig into
# project.pbxproj for this archive only; undo it afterwards and never commit it. Build, archive
# and upload remain a separate, explicit action in Xcode.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

PBXPROJ=ios/App/App.xcodeproj/project.pbxproj
XCCONFIG=ios/testflight-dev.xcconfig

# An Xcode that is already open keeps the project it loaded, the production identity.
if pgrep -x Xcode >/dev/null; then
  echo "ERROR: Xcode is already running. Quit it (Cmd+Q) and run this again." >&2
  exit 1
fi

dev_setting() { sed -n "s/^$1 = //p" "$XCCONFIG"; }
DEV_BUNDLE_ID="$(dev_setting PRODUCT_BUNDLE_IDENTIFIER)"
DEV_NAME="$(dev_setting TIMEHUDDLE_DISPLAY_NAME)"
DEV_SCHEME="$(dev_setting TIMEHUDDLE_URL_SCHEME)"

CAPACITOR=1 \
  VITE_PUBLIC_APP_URL=https://timehuddledev.os.mieweb.org \
  VITE_NATIVE_APP_SCHEME="$DEV_SCHEME" \
  npx vite build --mode testflight

# Without .env.testflight (gitignored, so absent in a fresh worktree) the backend URL falls
# back to localhost and the app on a phone cannot connect.
if ! grep -rqF "https://timecore-dev.os.mieweb.org" dist --include='*.js'; then
  echo "ERROR: the build does not point at timecore-dev. Copy .env.testflight into $ROOT_DIR." >&2
  exit 1
fi
OTA_CHANNEL=testflight npx cap sync ios
python3 scripts/patch-ios-spm.py

sed -i '' \
  -e "s/PRODUCT_BUNDLE_IDENTIFIER = com.mieweb.timehuddle;/PRODUCT_BUNDLE_IDENTIFIER = $DEV_BUNDLE_ID;/" \
  -e "s/TIMEHUDDLE_DISPLAY_NAME = TimeHuddle;/TIMEHUDDLE_DISPLAY_NAME = \"$DEV_NAME\";/" \
  -e "s/TIMEHUDDLE_URL_SCHEME = timehuddle;/TIMEHUDDLE_URL_SCHEME = $DEV_SCHEME;/" \
  "$PBXPROJ"
# Debug and Release each carry the three settings.
if [ "$(grep -cE "PRODUCT_BUNDLE_IDENTIFIER = $DEV_BUNDLE_ID;|TIMEHUDDLE_URL_SCHEME = $DEV_SCHEME;" "$PBXPROJ")" -ne 4 ]; then
  echo "ERROR: could not set the Dev identity in $PBXPROJ; archiving would build the production app." >&2
  exit 1
fi

echo "Opening Xcode as $DEV_BUNDLE_ID ($DEV_NAME) ..."
open "$ROOT_DIR/ios/App/App.xcodeproj"
echo "After uploading, undo the identity change: git checkout -- $PBXPROJ (never commit it)."
