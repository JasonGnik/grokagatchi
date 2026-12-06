#!/usr/bin/env bash
# Keeps the loopback server up, and the tailnet control connection with it.
# /health failure restarts the server on the next pass.
# Self.Online false on two passes restarts tailscaled, unless the node is
# still waiting for the one-time login. That wait is not an outage.
set -euo pipefail

LIB=$(cd "$(dirname "$0")" && pwd)
GROKAGATCHI_STATE=$(cd "$LIB/.." && pwd)
export GROKAGATCHI_STATE
# shellcheck disable=SC1091
source "$LIB/runtime.sh"
load_env || exit 1

offline=0
while true; do
  sleep 15
  if ! health_ok; then
    say "watchdog: health failed, restarting server"
    stop_ours "$(read_pid server)"
    start_server || say "watchdog: server did not start"
  fi
  if [[ ${TUNNEL:-0} != 1 ]]; then
    continue
  fi
  tighten_tailscale_socket
  pid=$(read_pid tailscaled)
  if ! pid_alive "$pid" || ! pid_is_exe "$pid" "$TAILSCALED_BIN"; then
    say "watchdog: starting tailscaled"
    start_tailscaled || say "watchdog: tailscaled did not start"
    offline=0
    continue
  fi
  if ! read_tailscale; then
    offline=$((offline + 1))
  elif [[ $TS_BACKEND == NeedsLogin || $TS_BACKEND == NeedsMachineAuth ]]; then
    offline=0
  elif [[ $TS_ONLINE == true ]]; then
    offline=0
    apply_serve "$SERVE_TARGET" || say "watchdog: serve not applied"
  else
    offline=$((offline + 1))
  fi
  if [[ $offline -ge 2 ]]; then
    say "watchdog: tailscale offline twice, restarting tailscaled"
    stop_ours "$pid"
    start_tailscaled || say "watchdog: tailscaled did not start"
    offline=0
  fi
done
