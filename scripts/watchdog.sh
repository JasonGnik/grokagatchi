#!/usr/bin/env bash
# Keeps the loopback server up, and the tailnet control connection with it.
# Set TS_PROBE_PEER to a Tailscale peer IP when running install-server.sh to persist the optional ping probe.
set -euo pipefail

LIB=$(cd "$(dirname "$0")" && pwd)
GROKAGATCHI_STATE=$(cd "$LIB/.." && pwd)
export GROKAGATCHI_STATE
# shellcheck disable=SC1091
source "$LIB/runtime.sh"
load_env || exit 1

wlog() {
  printf '%(%Y-%m-%dT%H:%M:%S%z)T watchdog: %s\n' -1 "$*" >&2
}

sample_clock() {
  local uptime
  now=$(date +%s 2>/dev/null) || now=""
  if [[ ! $now =~ ^[0-9]+$ ]]; then printf -v now '%(%s)T' -1; fi
  up=""
  if read -r uptime _ 2>/dev/null < /proc/uptime; then
    up=${uptime%%.*}
  fi
}

reset_tracking() {
  tracked_pid=$1
  unreadable=0 offline=0 failures=0
  pending=""
  marker=$(vm_fork_marker)
  sample_clock
  last_wall=$now last_up=$up
  last_metric="" last_progress=$now
}

check_running() {
  local metric
  if [[ -n $pending ]]; then
    reason=$pending
    return
  fi

  metric=$(tailscale_metric controlclient_map_response_message)
  if [[ -n $metric ]]; then
    if [[ -n $last_metric ]] && (( 10#$metric > 10#$last_metric )); then
      last_progress=$now
    elif [[ -n $last_metric ]] && (( now - last_progress >= stale_secs )); then
      reason=control_stale
    fi
    last_metric=$metric
  else
    last_metric="" last_progress=$now
  fi

  if [[ -z $reason && $TS_PEER_ONLINE == true ]] && ! ping_peer "$TS_PROBE_PEER"; then
    failures=$((failures + 1))
    if (( failures >= 2 )); then reason=peer_unreachable; fi
  else
    failures=0
  fi
}

check_tailscaled() {
  local pid current resumed=0
  reason=""
  pid=$(read_pid tailscaled)
  if ! pid_alive "$pid" || ! pid_is_exe "$pid" "$TAILSCALED_BIN"; then
    reason=daemon_missing
    return
  fi
  if [[ $pid != "$tracked_pid" ]]; then reset_tracking "$pid"; fi
  current=$(vm_fork_marker)
  if [[ $pending == vm_resumed ]]; then
    reason=$pending
    return
  fi
  if [[ -n $current && $current != "$marker" ]]; then
    marker=$current
    resumed=1
  elif [[ -n $up && -n $last_up ]] && (( now - last_wall - (up - last_up) > clock_jump )); then
    pending=clock_jump
  fi
  if ! read_tailscale "${TS_PROBE_PEER:-}"; then
    if (( resumed )); then
      pending=vm_resumed reason=vm_resumed
      return
    fi
    offline=0 failures=0
    unreadable=$((unreadable + 1))
    if (( unreadable >= 2 )); then reason=status_unreadable; fi
    return
  fi
  unreadable=0
  if (( resumed )); then
    if [[ $TS_BACKEND != Running || $TS_ONLINE != true || $server_healthy != 1 ]] ||
       ! serve_points_at "$SERVE_TARGET"; then
      pending=vm_resumed reason=vm_resumed
      return
    fi
    wlog "resume: tailscaled healthy, kept"
  fi
  if [[ $TS_BACKEND == Running ]]; then
    check_running
  else
    failures=0 pending="" last_metric="" last_progress=$now
  fi
  if [[ $TS_BACKEND == NeedsLogin || $TS_BACKEND == NeedsMachineAuth ]]; then
    offline=0
  elif [[ $TS_ONLINE == true ]]; then
    offline=0
    if [[ -z $reason && $resumed == 0 ]]; then
      apply_serve "$SERVE_TARGET" || wlog "serve not applied"
    fi
  else
    offline=$((offline + 1))
    if (( offline >= 2 )) && [[ -z $reason ]]; then reason=self_offline; fi
  fi
}

handle_restart() {
  if [[ -z $reason ]]; then
    healthy=$((healthy + 1))
    if (( healthy >= 3 )); then gap=0 suppressed=0; fi
    return
  fi
  healthy=0
  if (( gap > 0 && now - last_restart < gap )); then
    if (( !suppressed )); then
      wlog "restart suppressed by backoff reason=$reason gap=${gap}s"
      suppressed=1
    fi
    return
  fi

  wlog "restarting tailscaled reason=$reason"
  stop_ours tailscaled
  start_tailscaled || wlog "tailscaled did not start"
  reset_tracking "$(read_pid tailscaled)"
  last_restart=$now suppressed=0
  gap=$((gap == 0 ? 30 : gap * 2))
  if (( gap > max_gap )); then gap=$max_gap; fi
}

seconds_or_default() {
  if [[ $1 =~ ^[0-9]+$ ]]; then printf '%s' "$((10#$1))"; else printf '%s' "$2"; fi
}

clock_jump=$(seconds_or_default "${TS_CLOCK_JUMP_SECS:-}" 30)
stale_secs=$(seconds_or_default "${TS_CONTROL_STALE_SECS:-}" 150)
max_gap=$(seconds_or_default "${TS_RESTART_MAX_GAP:-}" 900)
gap=0 suppressed=0 healthy=0 last_restart=0
health_misses=0
if [[ $TUNNEL == 1 ]]; then reset_tracking "$(read_pid tailscaled)"; fi
while true; do
  sleep "${WATCH_INTERVAL:-15}"
  for log in tailscaled server watchdog; do
    cap_log "$GROKAGATCHI_STATE/log/$log.log" "${GROKAGATCHI_LOG_MAX:-5242880}" || wlog "could not rotate $log.log"
  done
  # Restart only after two misses in a row, so one slow answer under load is not a restart.
  server_healthy=0
  if health_ok; then
    server_healthy=1
    health_misses=0
  else
    health_misses=$((health_misses + 1))
    if (( health_misses >= 2 )); then
      wlog "restarting server reason=health_failed misses=$health_misses"
      stop_ours server
      start_server || wlog "server did not start"
      health_misses=0
    else
      wlog "health check missed ($health_misses); waiting for the next check"
    fi
  fi
  if [[ $TUNNEL != 1 ]]; then continue; fi
  tighten_tailscale_socket || wlog "could not tighten socket permissions"
  sample_clock
  check_tailscaled
  last_wall=$now last_up=$up
  handle_restart
done
