#!/usr/bin/env bash
# Stop the server, tailscaled, and the watchdog, then remove the state
# directory. Safe to run twice. Does not touch CODEX_HOME or the repo.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC1091
source "$ROOT/runtime.sh"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --state-dir)
      [[ $# -ge 2 ]] || die "--state-dir needs a directory"
      export GROKAGATCHI_STATE=$2
      shift 2
      ;;
    -h|--help)
      printf 'usage: scripts/uninstall.sh [--state-dir DIR]\n'
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

if [[ ! -d $GROKAGATCHI_STATE ]]; then
  say "nothing to remove"
  exit 0
fi

if ! state_is_ours; then
  die "refusing to remove ${GROKAGATCHI_STATE}; no install marker from this script"
fi

load_env || die "refusing to remove invalid installation"
# shellcheck disable=SC1091
source "$ROOT/ensure-running.sh"
# shellcheck disable=SC1091
source "$ROOT/autostart.sh"
lock_watchdog || die "could not lock watchdog"
remove_autostart
find_watchdog && stop_watchdog

if [[ $TUNNEL == 1 && -S $TS_SOCKET ]] && managed_pid tailscaled "$(read_pid tailscaled)"; then
  if command -v timeout >/dev/null 2>&1; then
    timeout 10 "$TAILSCALE_BIN" --socket="$TS_SOCKET" logout >/dev/null 2>&1 || true
  else
    "$TAILSCALE_BIN" --socket="$TS_SOCKET" logout >/dev/null 2>&1 || true
  fi
fi

stop_ours server
stop_ours tailscaled
state_is_ours || die "refusing to remove state without install marker"
rm -rf -- "$GROKAGATCHI_STATE"
say "removed ${GROKAGATCHI_STATE}"
