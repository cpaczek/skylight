#!/usr/bin/env bash
# Nightly self-update, run by skylight-update.timer. Fast-forwards the checkout
# to origin/<branch> (default: release), reinstalls deps, rebuilds, restarts the
# server. Config and data are never touched. A failed build is rolled back to
# the previous commit so the ceiling keeps working.
#
#   SKYLIGHT_BRANCH   branch to follow (default release)
#   APPDIR            checkout (default ~/skylight)
# Turn it off:  sudo systemctl disable --now skylight-update.timer
set -euo pipefail

APPDIR="${APPDIR:-$HOME/skylight}"
BRANCH="${SKYLIGHT_BRANCH:-release}"
cd "$APPDIR"
[ -d .git ] || { echo "not a git checkout; nothing to update"; exit 0; }
export CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0

git fetch -q origin "$BRANCH" || { echo "fetch failed; try again tomorrow"; exit 0; }
LOCAL="$(git rev-parse HEAD)"
REMOTE="$(git rev-parse "origin/$BRANCH")"
if [ "$LOCAL" = "$REMOTE" ]; then
  echo "up to date ($(git rev-parse --short HEAD))"
  exit 0
fi
if ! git merge -q --ff-only "origin/$BRANCH"; then
  echo "local changes block a fast-forward; leaving as is"
  exit 0
fi
echo "updating $(git rev-parse --short "$LOCAL") -> $(git rev-parse --short "$REMOTE")"

MEM_KB="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || true)"
MEM_KB="${MEM_KB:-0}"
LOW_RAM=0
if [ "$MEM_KB" -gt 0 ] && [ "$MEM_KB" -le 1572864 ]; then
  LOW_RAM=1
  export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=384"
fi

UID_NUM="$(id -u)"
export DISPLAY="${DISPLAY:-:0}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$UID_NUM}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"

can_relaunch_kiosk() {
  [ -x "$HOME/.local/bin/skylight-kiosk.sh" ] || return 1
  if [ -n "${INVOCATION_ID:-}" ]; then
    # Under a Type=oneshot systemd service, background children in the unit's
    # cgroup are killed when this script exits. Only pause Chromium if we can
    # detach its relaunch into the user's systemd slice.
    command -v systemd-run >/dev/null 2>&1 && systemd-run --user --quiet --wait /bin/true 2>/dev/null
  else
    return 0
  fi
}

stop_kiosk() {
  pkill -f "[.]kiosk-profile" 2>/dev/null || true
  for _ in 1 2 3 4 5; do
    pgrep -f "[.]kiosk-profile" >/dev/null 2>&1 || break
    sleep 1
  done
}

start_kiosk() {
  if [ -n "${INVOCATION_ID:-}" ]; then
    systemd-run --user --quiet --collect --no-block \
      --setenv="DISPLAY=$DISPLAY" \
      --setenv="XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" \
      "$HOME/.local/bin/skylight-kiosk.sh" || true
  else
    setsid "$HOME/.local/bin/skylight-kiosk.sh" </dev/null >"$HOME/kiosk.log" 2>&1 &
  fi
}

KIOSK_STOPPED_EARLY=0
if [ "$LOW_RAM" -eq 1 ] && pgrep -f "[.]kiosk-profile" >/dev/null 2>&1 && can_relaunch_kiosk; then
  # On <= 1.5 GB Pis, free ~350-420 MB before running Vite/esbuild so the
  # nightly update does not OOM-kill the build or Chromium.
  echo "low-RAM Pi detected; pausing kiosk during build"
  stop_kiosk
  KIOSK_STOPPED_EARLY=1
fi

if pnpm install && pnpm build; then
  sudo systemctl restart skylight-server
  systemctl is-active --quiet skylight-tracker && sudo systemctl restart skylight-tracker || true
  if [ "$KIOSK_STOPPED_EARLY" -eq 1 ]; then
    start_kiosk
  fi
  echo "updated to $(git rev-parse --short HEAD)"
else
  echo "install/build failed; rolling back to $(git rev-parse --short "$LOCAL")"
  git reset -q --hard "$LOCAL"
  pnpm install >/dev/null 2>&1 || true
  pnpm build >/dev/null 2>&1 || true
  if [ "$KIOSK_STOPPED_EARLY" -eq 1 ]; then
    start_kiosk
  fi
  exit 1
fi
