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

load_env || true

if [[ ${TUNNEL:-0} == 1 && -n ${TAILSCALE_BIN:-} && -S ${TS_SOCKET:-/nonexistent} ]]; then
  if command -v timeout >/dev/null 2>&1; then
    timeout 10 "$TAILSCALE_BIN" --socket="$TS_SOCKET" logout >/dev/null 2>&1 || true
  else
    "$TAILSCALE_BIN" --socket="$TS_SOCKET" logout >/dev/null 2>&1 || true
  fi
fi

stop_ours "$(read_pid watchdog)"
stop_ours "$(read_pid server)"
stop_ours "$(read_pid tailscaled)"
if [[ -n ${BIND_PORT:-} ]]; then
  stop_ours "$(listener_pid "$BIND_PORT" || true)"
fi

rm -rf "$GROKAGATCHI_STATE"
say "removed ${GROKAGATCHI_STATE}"
