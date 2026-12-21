#!/usr/bin/env bash
# Also sourced by install and uninstall to serialize watchdog changes.
lock_watchdog() {
  local run=$GROKAGATCHI_STATE/run
  mkdir -p "$run" || return 1
  # spawn_detached closes fd 9 before exec.
  exec 9>>"$run/ensure.lock" || return 1
  if command -v flock >/dev/null 2>&1; then
    flock -w 30 9 || return 1
  else
    # Boot hooks may have different PATHs. Coordinate with flock callers
    # and safely reclaim an empty mkdir lock left across a power loss.
    if command -v python3 >/dev/null 2>&1; then
      python3 -c 'import fcntl, signal
signal.alarm(30)
fcntl.flock(9, fcntl.LOCK_EX)' || return 1
      rmdir "$run/ensure.lock.d" 2>/dev/null || true
    fi
    mkdir "$run/ensure.lock.d" || return 1
    trap 'rmdir "$GROKAGATCHI_STATE/run/ensure.lock.d" 2>/dev/null || true' EXIT
  fi
  state_is_ours
}

watchdog_matches() {
  local pid=$1 script=$GROKAGATCHI_STATE/lib/watchdog.sh arg0 arg extra exe
  pid_alive "$pid" || return 1
  if [[ ! -d /proc/self ]]; then
    arg=$(ps -ww -p "$pid" -o command=) || return 1
    [[ $arg == "bash $script" || $arg == "$BASH $script" ]]
    return
  fi
  {
    IFS= read -r -d '' arg0 &&
      [[ $arg0 == bash || /proc/$pid/exe -ef $BASH ]] &&
      IFS= read -r -d '' arg &&
      ! IFS= read -r -d '' extra
  } 2>/dev/null < "/proc/$pid/cmdline" || return 1
  [[ $arg == "$script" || ( $arg != /* && /proc/$pid/cwd/$arg -ef $script ) ]] || return 1
  # A login shell and a boot hook may use different Bash installations.
  [[ /proc/$pid/exe -ef $BASH ]] && return 0
  exe=$(readlink "/proc/$pid/exe") || return 1
  [[ $exe == */bash || $exe == */"bash (deleted)" ]]
}

find_watchdog() {
  local pid entry
  pid=$(read_pid watchdog)
  watchdog_matches "$pid" && return 0
  if [[ -d /proc/self ]]; then
    for entry in /proc/[0-9]*; do
      [[ -r $entry/cmdline && -O $entry ]] || continue
      pid=${entry##*/}
      if watchdog_matches "$pid" 2>/dev/null; then
        printf '%s\n' "$pid" > "$(pid_file watchdog)"
        return 0
      fi
    done
  else
    while read -r pid; do
      if watchdog_matches "$pid"; then
        printf '%s\n' "$pid" > "$(pid_file watchdog)"
        return 0
      fi
    done < <(ps -U "$(id -u)" -o pid=)
  fi
  return 1
}

# The runtime stop helper only recognizes absolute paths on Linux.
stop_watchdog() {
  local pid i
  pid=$(read_pid watchdog)
  watchdog_matches "$pid" || return 0
  kill -TERM "$pid" 2>/dev/null || return 0
  for ((i=0; i<10; i++)); do
    watchdog_matches "$pid" || return 0
    sleep 0.2
  done
  if watchdog_matches "$pid"; then kill -KILL "$pid" 2>/dev/null || true; fi
}

start_watchdog() {
  local pid i
  spawn_detached "$(pid_file watchdog)" "$GROKAGATCHI_STATE/log/watchdog.log" \
    "$GROKAGATCHI_STATE/lib/watchdog.sh"
  pid=$(read_pid watchdog)
  # Do not unlock while the child still looks like setsid, nohup or env.
  for ((i=0; i<200; i++)); do
    watchdog_matches "$pid" && return 0
    pid_alive "$pid" || return 1
    sleep 0.05
  done
  return 1
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  umask 077
  exec 2>/dev/null
  lib=$(cd -P -- "$(dirname -- "$0")" && pwd) || exit 0
  GROKAGATCHI_STATE=${GROKAGATCHI_STATE:-${lib%/*}}
  # shellcheck disable=SC1091
  source "$lib/runtime.sh" || exit 0
  state_is_ours || exit 0
  lock_watchdog || exit 0
  find_watchdog && exit 0
  [[ -x $GROKAGATCHI_STATE/lib/watchdog.sh ]] || exit 0
  start_watchdog || exit 0
  printf '%s watchdog: ensure-running started the watchdog\n' "$(date +%Y-%m-%dT%H:%M:%S%z)" \
    >> "$GROKAGATCHI_STATE/log/watchdog.log"
fi
