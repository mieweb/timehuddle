#!/usr/bin/env bash
# phone.sh — build, install and inspect TimeHuddle on a USB/Wi-Fi paired iPhone,
# with a per-device lock so concurrent agent sessions never share a phone.
#
#   phone.sh devices                 list connected physical iPhones/iPads
#   phone.sh acquire [--wait SECS]   take the device lock (re-entrant for the owner)
#   phone.sh status                  who holds the lock
#   phone.sh deploy [dev|prod]       web build → cap sync → xcodebuild → install → launch
#   phone.sh launch                  relaunch the installed app
#   phone.sh shot [PATH.png]         screenshot (no screen sharing; camera/mic stay free)
#   phone.sh touch                   renew the lock; fails if this session lost it
#   phone.sh release [--force]       free this session's locks (Device Hub stays open);
#                                    --force or IPHONE_DEVICE frees that one device
#
# Env:
#   IPHONE_DEVICE      UDID or device name; default = the only connected physical device
#   PHONE_LOCK_OWNER   lock owner token; default = $CLAUDE_CODE_SESSION_ID (pass the
#                      main session's token to a subagent so it acts under the same lock)
#
# The lock lives in /Users/Shared so every macOS user and every worktree on this Mac
# sees the same one. A lock is stale when its owner process (the agent session's PID,
# captured once at acquire and kept on every renewal) has exited or it has not been
# touched for STALE_MINUTES; a stale lock may be taken over, and a watchdog started
# at acquire frees it once the owner exits. Xcode MCP taps and typing never run this
# script, so the agent calls `phone.sh touch` around them to keep the lock fresh.
# Every change to a lock file happens under a short per-device flock guard, and each
# lock carries a generation token so a watchdog only ever frees the lock it was
# started for. Device Hub is never quit: the user keeps it open. Screen sharing ends
# when the agent ends its Xcode MCP DeviceInteraction session (or the session's
# mcpbridge process exits with it).

set -euo pipefail

BUNDLE_ID="com.mieweb.timehuddle"
LOCK_DIR="/Users/Shared/timehuddle/device-locks"
STALE_MINUTES=30
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
ROOT_DIR="$(cd "$(dirname "$SELF")/../../../.." && pwd)"
REENTRANT=0
OWNER="${PHONE_LOCK_OWNER:-${CLAUDE_CODE_SESSION_ID:-$USER-$PPID}}"

die() { echo "phone.sh: $*" >&2; exit 1; }
now() { date +%s; }

# ── Device resolution ─────────────────────────────────────────────────────────
list_devices() {
  # udid<TAB>name<TAB>tunnelState for physical iOS/iPadOS devices
  xcrun devicectl list devices -j - 2>/dev/null | python3 -I -c '
import json, sys
for d in json.load(sys.stdin)["result"]["devices"]:
    h, c, p = d["hardwareProperties"], d["connectionProperties"], d["deviceProperties"]
    if h.get("reality") == "physical" and h.get("platform") in ("iOS", "iPadOS"):
        print("\t".join([h.get("udid", ""), p.get("name", ""), c.get("tunnelState", "")]))
'
}

resolve_device() {
  local rows match
  rows="$(list_devices)"
  if [[ -n "${IPHONE_DEVICE:-}" ]]; then
    match="$(printf '%s\n' "$rows" | awk -F'\t' -v w="$IPHONE_DEVICE" '$1==w || $2==w' | head -1)"
    [[ -n "$match" ]] || die "IPHONE_DEVICE='$IPHONE_DEVICE' is not a paired physical device. Run: phone.sh devices"
  else
    local connected; connected="$(printf '%s\n' "$rows" | awk -F'\t' '$3=="connected"')"
    # status/release still work on a sleeping phone: fall back to the paired device.
    [[ -n "$connected" || "${1:-}" == "any" ]] && rows="${connected:-$rows}" || rows=""
    [[ -n "$rows" ]] || die "no connected iPhone. Unlock it, keep it on the same Wi-Fi or plug it in, then retry."
    [[ "$(printf '%s\n' "$rows" | wc -l | tr -d ' ')" == 1 ]] ||
      die "several devices connected; set IPHONE_DEVICE to one of:"$'\n'"$rows"
    match="$rows"
  fi
  DEVICE_UDID="$(cut -f1 <<<"$match")"
  DEVICE_NAME="$(cut -f2 <<<"$match")"
  LOCK_FILE="$LOCK_DIR/$DEVICE_UDID.lock"
}

# ── Lock ──────────────────────────────────────────────────────────────────────
# The agent session's PID: CLAUDE_PID, else the nearest `claude` ancestor, else the
# caller. Read only when a lock is first taken, never on renewal.
session_pid() {
  [[ -n "${CLAUDE_PID:-}" ]] && { echo "$CLAUDE_PID"; return; }
  local p="$PPID" comm
  while [[ -n "$p" ]] && (( p > 1 )); do
    comm="$(ps -o comm= -p "$p" 2>/dev/null)" || break
    [[ "${comm##*/}" == claude ]] && { echo "$p"; return; }
    p="$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')" || break
  done
  echo "$PPID"
}

# A per-device guard serializes acquire, renew and release, so two sessions can't both
# take over the same stale lock or delete each other's. It is a kernel flock(2) on fd 9:
# python3 takes it on the descriptor this shell opened, and it stays held until the
# shell closes fd 9 (guard_drop) or exits. A killed holder frees it with no stale guard
# left behind, so no waiter ever has to guess that a guard is abandoned and remove it.
GUARD_FD_OPEN=0
guard_take() {
  local guard="$LOCK_FILE.flock"
  [[ -e "$guard" ]] || { : >>"$guard" && chmod 666 "$guard"; } 2>/dev/null || true
  exec 9>>"$guard" || die "cannot open the lock guard $guard"
  GUARD_FD_OPEN=1
  python3 -I -c '
import fcntl, sys, time
deadline = time.monotonic() + 30
while True:
    try:
        fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except BlockingIOError:
        if time.monotonic() > deadline:
            sys.exit(1)
        time.sleep(0.1)
' || die "timed out waiting for the lock guard on $DEVICE_NAME"
}
guard_drop() { (( GUARD_FD_OPEN )) && exec 9>&-; GUARD_FD_OPEN=0; }

lock_get() { [[ -f "$LOCK_FILE" ]] && sed -n "s/^$1=//p" "$LOCK_FILE" | head -1; }
# Lock files are world-writable, and Bash arithmetic runs command substitutions inside
# array subscripts, so a numeric field reaches $(( )) or ps only as plain digits.
lock_num() {
  local v; v="$(lock_get "$1")"
  [[ "$v" =~ ^[0-9]{1,12}$ ]] && echo "$v" || true
}

lock_is_stale() {
  local pid touched
  pid="$(lock_num pid)"; touched="$(lock_num touched)"
  # ps, not kill -0: kill -0 fails on another macOS user's live process.
  [[ -n "$pid" ]] && ! ps -p "$pid" >/dev/null 2>&1 && return 0
  # Every lock this script writes has a numeric `touched`; one without is malformed.
  [[ -z "$touched" ]] && return 0
  (( $(now) - touched > STALE_MINUTES * 60 )) && return 0
  return 1
}

lock_describe() {
  echo "  owner:   $(lock_get owner) (user $(lock_get user), pid $(lock_num pid))"
  echo "  tree:    $(lock_get tree) [$(lock_get branch)]"
  local acquired touched
  acquired="$(lock_num acquired)"; touched="$(lock_num touched)"
  echo "  since:   $(date -r "${acquired:-0}" '+%H:%M:%S'), last used $(( ($(now) - ${touched:-0}) / 60 )) min ago"
}

lock_write() {
  local acquired="$1" pid="$2" gen="$3" tmp
  tmp="$(mktemp "$LOCK_DIR/.tmp.XXXXXX")"
  cat >"$tmp" <<EOF
owner=$OWNER
user=$USER
pid=$pid
gen=$gen
tree=$ROOT_DIR
branch=$(git -C "$ROOT_DIR" branch --show-current 2>/dev/null || echo '?')
device=$DEVICE_NAME
acquired=$acquired
touched=$(now)
EOF
  chmod 666 "$tmp"
  printf '%s' "$tmp"
}

# Refresh `touched`, keeping the owner PID and generation captured at acquire, so a
# subagent acting under PHONE_LOCK_OWNER never rebinds the lock to its own process.
# Call with the guard held.
lock_renew() {
  local tmp
  tmp="$(lock_write "$(lock_num acquired)" "$(lock_num pid)" "$(lock_get gen)")"
  mv -f "$tmp" "$LOCK_FILE"
}

try_acquire() {
  mkdir -p "$LOCK_DIR" 2>/dev/null && chmod 777 "$LOCK_DIR" 2>/dev/null || true
  local tmp rc=1
  guard_take
  if [[ -f "$LOCK_FILE" && "$(lock_get owner)" == "$OWNER" ]]; then
    lock_renew; REENTRANT=1; rc=0
  else
    if [[ -f "$LOCK_FILE" ]] && lock_is_stale; then
      echo "Taking over a stale lock on $DEVICE_NAME:"; lock_describe
      rm -f "$LOCK_FILE"
    fi
    tmp="$(lock_write "$(now)" "$(session_pid)" "$(now)-$$-$RANDOM")"
    # ln is atomic and fails if the target exists: a second line of defence behind the guard.
    if ln "$tmp" "$LOCK_FILE" 2>/dev/null; then rc=0; fi
    rm -f "$tmp"
  fi
  guard_drop
  return "$rc"
}

require_lock() {
  resolve_device
  guard_take
  [[ -f "$LOCK_FILE" && "$(lock_get owner)" == "$OWNER" ]] ||
    die "this session does not hold the lock on $DEVICE_NAME. Run: phone.sh acquire"
  lock_renew
  guard_drop
}

start_watchdog() {
  # Detached: releases the phone once the owner process exits or the lock goes stale.
  # It only ever frees the lock generation it was started for (see _reap).
  nohup bash -c '
    lock="$1"; owner="$2"; gen="$3"; self="$4"
    while sleep 30; do
      "$self" _reap "$lock" "$owner" "$gen" && exit 0
    done' _ "$LOCK_FILE" "$OWNER" "$(lock_get gen)" "$SELF" >/dev/null 2>&1 &
  disown || true
}

# ── Build / install ──────────────────────────────────────────────────────────
deploy() {
  local env="${1:-dev}" mode backend app_url
  case "$env" in
    # Not "testflight"/"production": src/lib/ota.ts maps those modes to an OTA channel
    # and its forced-update gate would swap a published bundle in over this build.
    dev)  mode=device-dev; backend=https://timecore-dev.os.mieweb.org;  app_url=https://timehuddledev.os.mieweb.org ;;
    prod) mode=device-prod; backend=https://timecore-prod.os.mieweb.org; app_url=https://huddle.os.mieweb.org ;;
    *) die "env must be dev or prod (local live reload: npm run dev:ios)" ;;
  esac
  require_lock
  cd "$ROOT_DIR"
  # shellcheck disable=SC1091
  [[ -s "$HOME/.nvm/nvm.sh" ]] && { source "$HOME/.nvm/nvm.sh" >/dev/null; nvm use >/dev/null; }
  echo "▸ Web build ($env → $backend) from $(git branch --show-current) @ $(git rev-parse --short HEAD)"
  CAPACITOR=1 VITE_TIMECORE_URL="$backend" VITE_PUBLIC_APP_URL="$app_url" \
    npx vite build --mode "$mode" --logLevel warn
  # OTA_CHANNEL=local turns the native updater off and the device-* mode above turns
  # the web forced-update gate off, so the phone keeps running this exact build.
  # An exported CAPACITOR_SERVER_URL (live reload) would make capacitor.config.ts point
  # the app at that server instead of this dist/; empty turns it off.
  CAPACITOR_SERVER_URL= OTA_CHANNEL=local npx cap sync ios >/dev/null
  python3 scripts/patch-ios-spm.py
  # A build number of its own (CFBundleVersion 13 → 13.<epoch>). The updater only
  # drops a downloaded OTA bundle and boots the built-in one when the build number
  # changes, so without this a bundle a TestFlight install fetched keeps running
  # over every debug build installed after it.
  local base_build build_number
  base_build="$(sed -n 's/.*CURRENT_PROJECT_VERSION = \([0-9]*\);.*/\1/p' \
    ios/App/App.xcodeproj/project.pbxproj | head -1)"
  build_number="${base_build:-1}.$(date +%s)"
  echo "▸ Xcode build $build_number for $DEVICE_NAME"
  local log; log="$(mktemp -t phone-xcodebuild).log"
  if ! xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug \
      -destination "id=$DEVICE_UDID" -derivedDataPath ios/App/build/device \
      -allowProvisioningUpdates CURRENT_PROJECT_VERSION="$build_number" build >"$log" 2>&1; then
    # Best effort: no `error:` line (or head closing the pipe) must not skip the log path.
    { grep -E "error:" "$log" | head -20 >&2; } || true
    die "xcodebuild failed; full log: $log"
  fi
  require_lock
  echo "▸ Install"
  xcrun devicectl device install app -d "$DEVICE_UDID" -q \
    ios/App/build/device/Build/Products/Debug-iphoneos/App.app
  launch
}

launch() {
  require_lock
  xcrun devicectl device process launch -d "$DEVICE_UDID" --terminate-existing -q "$BUNDLE_ID"
  echo "▸ Launched $BUNDLE_ID on $DEVICE_NAME"
}

# ── Commands ──────────────────────────────────────────────────────────────────
cmd="${1:-status}"; shift || true
case "$cmd" in
  devices)
    list_devices | awk -F'\t' '{printf "%-28s %-26s %s\n", $2, $1, $3}' ;;
  acquire)
    wait_s=0; [[ "${1:-}" == "--wait" ]] && wait_s="${2:-0}"
    resolve_device
    deadline=$(( $(now) + wait_s ))
    until try_acquire; do
      if (( $(now) >= deadline )); then
        echo "BUSY: $DEVICE_NAME is in use by another session:" >&2; lock_describe >&2
        exit 3
      fi
      sleep 10
    done
    (( REENTRANT )) || start_watchdog
    echo "Locked $DEVICE_NAME ($DEVICE_UDID) for owner $OWNER" ;;
  status)
    resolve_device any
    if [[ -f "$LOCK_FILE" ]]; then
      echo "$DEVICE_NAME is LOCKED$(lock_is_stale && echo ' (stale)'):"; lock_describe
    else
      echo "$DEVICE_NAME is free."
    fi
    ;;
  deploy) deploy "${1:-dev}" ;;
  launch) launch ;;
  touch)
    require_lock
    echo "Renewed the lock on $DEVICE_NAME." ;;
  shot)
    require_lock
    out="${1:-${TMPDIR:-/tmp}/iphone-$(date +%H%M%S).png}"
    xcrun devicectl device capture screenshot -d "$DEVICE_UDID" --destination "$out" -q
    echo "$out" ;;
  release)
    if [[ -z "${IPHONE_DEVICE:-}" && "${1:-}" != "--force" ]]; then
      # Free every lock this owner holds, found by owner rather than by which phone is
      # connected now: the phone it locked may have dropped off while another appeared.
      released=0
      for LOCK_FILE in "$LOCK_DIR"/*.lock; do
        [[ -f "$LOCK_FILE" ]] || continue
        DEVICE_NAME="$(basename "$LOCK_FILE" .lock)"
        guard_take
        if [[ -f "$LOCK_FILE" && "$(lock_get owner)" == "$OWNER" ]]; then
          DEVICE_NAME="$(lock_get device)"; rm -f "$LOCK_FILE"
          echo "Released $DEVICE_NAME."; released=1
        fi
        guard_drop
      done
      (( released )) || echo "This session holds no device lock."
      exit 0
    fi
    resolve_device any
    guard_take
    if [[ -f "$LOCK_FILE" && "$(lock_get owner)" != "$OWNER" && "${1:-}" != "--force" ]]; then
      guard_drop
      echo "Not releasing: the lock belongs to another session:" >&2; lock_describe >&2; exit 3
    fi
    rm -f "$LOCK_FILE"
    guard_drop
    echo "Released $DEVICE_NAME." ;;
  _reap)
    # Watchdog step. Exit 0 = done watching (lock freed, gone, or now someone else's);
    # exit 1 = this generation is still live, check again later.
    LOCK_FILE="$1"; DEVICE_NAME="$(basename "$1" .lock)"
    guard_take
    if [[ -f "$LOCK_FILE" && "$(lock_get owner)" == "$2" && "$(lock_get gen)" == "$3" ]]; then
      if lock_is_stale; then rm -f "$LOCK_FILE"; else guard_drop; exit 1; fi
    fi
    guard_drop ;;
  *) sed -n '2,30p' "$0"; exit 2 ;;
esac
