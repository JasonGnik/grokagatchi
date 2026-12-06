# shellcheck shell=bash
# Process, health, and tailnet helpers shared by the setup scripts.
# This file does not detect the operating system or the CPU.

if [[ -z ${GROKAGATCHI_STATE:-} ]]; then
  GROKAGATCHI_STATE=${HOME}/.grokagatchi
fi

say() {
  printf '%s\n' "$*" >&2
}

die() {
  printf 'install: %s\n' "$*" >&2
  exit 1
}

require_curl() {
  command -v curl >/dev/null 2>&1 || die "curl is required"
}

require_python() {
  command -v python3 >/dev/null 2>&1 || die "python3 is required to read tailscale status"
}

env_file() {
  printf '%s/env' "$GROKAGATCHI_STATE"
}

install_marker() {
  printf '%s/install-marker' "$GROKAGATCHI_STATE"
}

write_install_marker() {
  local file
  file=$(install_marker)
  if [[ -f $file ]] && [[ $(tr -d '[:space:]' < "$file") == grokagatchi ]]; then
    return 0
  fi
  mkdir -p "$(dirname "$file")"
  printf 'grokagatchi\n' > "$file"
  chmod 644 "$file"
}

# True only for a directory this installer created. / and $HOME never qualify.
state_is_ours() {
  local real home_real marker envf recorded
  real=$(readlink -f "$GROKAGATCHI_STATE" 2>/dev/null || true)
  home_real=$(readlink -f "${HOME:-}" 2>/dev/null || true)
  [[ -n $real && $real != / ]] || return 1
  [[ -z $home_real || $real != "$home_real" ]] || return 1
  marker=$(install_marker)
  envf=$(env_file)
  [[ -f $marker && -f $envf ]] || return 1
  [[ $(tr -d '[:space:]' < "$marker") == grokagatchi ]] || return 1
  recorded=$(printf '%q' "$GROKAGATCHI_STATE")
  grep -F -q -- "GROKAGATCHI_STATE=${recorded}" "$envf"
}

pid_file() {
  printf '%s/run/%s.pid' "$GROKAGATCHI_STATE" "$1"
}

read_pid() {
  local file
  file=$(pid_file "$1")
  if [[ -f $file ]]; then
    tr -cd '0-9' < "$file"
  fi
}

pid_alive() {
  local pid=$1
  [[ -n $pid ]] && kill -0 "$pid" 2>/dev/null
}

pid_cmdline() {
  local pid=$1
  [[ -r /proc/$pid/cmdline ]] || return 1
  tr '\0' ' ' < "/proc/$pid/cmdline"
}

pid_cmdline_has() {
  local pid=$1
  local needle=$2
  local cmd
  cmd=$(pid_cmdline "$pid" 2>/dev/null || true)
  [[ -n $cmd && $cmd == *"$needle"* ]]
}

# A process belongs to this install when its executable or its command line
# sits inside "$GROKAGATCHI_STATE/". A sibling such as state2 or
# ~/.grokagatchi-old must not match.
pid_under_state() {
  local pid=$1
  local state exe cmd
  state=${GROKAGATCHI_STATE%/}
  [[ -n $state && -n $pid && -d /proc/$pid ]] || return 1
  exe=$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)
  exe=${exe%" (deleted)"}
  if [[ -n $exe && $exe == "$state/"* ]]; then
    return 0
  fi
  cmd=$(pid_cmdline "$pid" 2>/dev/null || true)
  [[ -n $cmd && $cmd == *"$state/"* ]]
}

pid_is_exe() {
  local pid=$1
  local want=$2
  [[ -n $pid && -n $want && -d /proc/$pid ]] || return 1
  local exe
  exe=$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)
  [[ $exe == "$want" || $exe == "$want (deleted)" ]]
}

listener_pid() {
  local port=$1
  [[ -r /proc/net/tcp ]] || return 1
  local hex inode fd target pid
  hex=$(printf '%04X' "$port")
  inode=$(awk -v suffix=":${hex}" 'BEGIN{IGNORECASE=1} $4 == "0A" && toupper($2) ~ suffix"$" {print $10; exit}' /proc/net/tcp /proc/net/tcp6 2>/dev/null || true)
  [[ -n ${inode:-} && $inode != 0 ]] || return 1
  shopt -s nullglob
  for fd in /proc/[0-9]*/fd/*; do
    target=$(readlink "$fd" 2>/dev/null || true)
    if [[ $target == "socket:[$inode]" ]]; then
      pid=${fd#/proc/}
      pid=${pid%%/*}
      printf '%s\n' "$pid"
      shopt -u nullglob
      return 0
    fi
  done
  shopt -u nullglob
  return 1
}

spawn_detached() {
  local pidfile=$1
  local log=$2
  shift 2
  mkdir -p "$(dirname "$pidfile")" "$(dirname "$log")"
  # Close the install lock (fd 9) so a child does not keep it after this script exits.
  # exec replaces the subshell, so $! is the detached process.
  if command -v setsid >/dev/null 2>&1; then
    (
      exec 9>&- 2>/dev/null || true
      exec setsid "$@"
    ) >>"$log" 2>&1 </dev/null &
  else
    (
      exec 9>&- 2>/dev/null || true
      exec nohup "$@"
    ) >>"$log" 2>&1 </dev/null &
  fi
  printf '%s\n' "$!" > "$pidfile"
  disown "$!" 2>/dev/null || true
}

stop_pid() {
  local pid=$1
  local i
  pid_alive "$pid" || return 0
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  for ((i = 0; i < 10; i++)); do
    pid_alive "$pid" || return 0
    sleep 0.2
  done
  kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
}

stop_ours() {
  local pid=$1
  if pid_under_state "$pid"; then
    stop_pid "$pid"
  fi
}

health_body() {
  curl -fsS --max-time 2 "http://${BIND_HOST:-127.0.0.1}:${BIND_PORT:-8787}/health" 2>/dev/null
}

health_ok() {
  local body
  body=$(health_body) || return 1
  [[ $body == *'"ok":true'* ]]
}

load_env() {
  local file
  file=$(env_file)
  [[ -f $file ]] || return 1
  set -a
  # shellcheck disable=SC1090
  source "$file"
  set +a
  BIND_HOST=${BIND%%:*}
  BIND_PORT=${BIND##*:}
}

write_env_if_changed() {
  local tmp file
  file=$(env_file)
  mkdir -p "$(dirname "$file")"
  tmp=$(mktemp)
  {
    printf 'CODEX_HOME=%q\n' "$CODEX_HOME"
    printf 'WORKSPACE=%q\n' "$WORKSPACE"
    printf 'BIND=%q\n' "$BIND"
    printf 'SERVER_BIN=%q\n' "$SERVER_BIN"
    printf 'TAILSCALE_BIN=%q\n' "${TAILSCALE_BIN:-}"
    printf 'TAILSCALED_BIN=%q\n' "${TAILSCALED_BIN:-}"
    printf 'TS_SOCKET=%q\n' "${TS_SOCKET:-}"
    printf 'TS_STATE=%q\n' "${TS_STATE:-}"
    printf 'TS_STATEDIR=%q\n' "${TS_STATEDIR:-}"
    printf 'SERVE_TARGET=%q\n' "$SERVE_TARGET"
    printf 'HOSTNAME=%q\n' "$HOSTNAME"
    printf 'TUNNEL=%q\n' "$TUNNEL"
    printf 'GROKAGATCHI_STATE=%q\n' "$GROKAGATCHI_STATE"
  } > "$tmp"
  if [[ -f $file ]] && cmp -s "$tmp" "$file"; then
    rm -f "$tmp"
    return 0
  fi
  mv "$tmp" "$file"
  chmod 644 "$file"
}

copy_if_changed() {
  local src=$1
  local dest=$2
  if [[ -f $dest ]] && cmp -s "$src" "$dest"; then
    return 0
  fi
  mkdir -p "$(dirname "$dest")"
  cp "$src" "$dest"
  chmod 755 "$dest"
}

# Six lines from one Tailscale status document: backend, online, dns, auth,
# account (User LoginName for this node), tailnet (CurrentTailnet Name).
# Login names and tailnet names only. Keys and other fields are dropped.
parse_tailscale_status() {
  python3 -c '
import json, re, sys
NAME = re.compile(r"^[A-Za-z0-9._+@-]{1,200}$")

def clean(value):
    text = str(value or "").strip()
    if not NAME.fullmatch(text):
        return ""
    lowered = text.lower()
    if "tskey" in lowered or "nodekey" in lowered:
        return ""
    return text

def profile_for(users, uid):
    if not isinstance(users, dict):
        return {}
    if uid is not None:
        found = users.get(str(uid))
        if isinstance(found, dict):
            return found
    if len(users) == 1:
        only = next(iter(users.values()))
        if isinstance(only, dict):
            return only
    return {}

d = json.load(sys.stdin)
self = d.get("Self") or {}
dns = str(self.get("DNSName") or "").rstrip(".")
online = "true" if self.get("Online") is True else "false"
auth = str(d.get("AuthURL") or "")
if not auth.startswith("https://login.tailscale.com/"):
    auth = ""
if dns and not dns.endswith(".ts.net"):
    dns = ""
profile = profile_for(d.get("User") or {}, self.get("UserID"))
account = clean(profile.get("LoginName"))
current = d.get("CurrentTailnet") or {}
tailnet = clean(current.get("Name")) if isinstance(current, dict) else ""
sys.stdout.write(str(d.get("BackendState") or "") + "\n")
sys.stdout.write(online + "\n")
sys.stdout.write(dns + "\n")
sys.stdout.write(auth + "\n")
sys.stdout.write(account + "\n")
sys.stdout.write(tailnet + "\n")
'
}

read_tailscale() {
  local raw parsed
  TS_BACKEND=""
  TS_ONLINE=""
  TS_DNS=""
  TS_AUTH=""
  TS_ACCOUNT=""
  TS_TAILNET=""
  require_python
  [[ -n ${TAILSCALE_BIN:-} && -x $TAILSCALE_BIN ]] || return 1
  if command -v timeout >/dev/null 2>&1; then
    raw=$(timeout 5 "$TAILSCALE_BIN" --socket="$TS_SOCKET" status --json 2>/dev/null) || return 1
  else
    raw=$("$TAILSCALE_BIN" --socket="$TS_SOCKET" status --json 2>/dev/null) || return 1
  fi
  parsed=$(printf '%s' "$raw" | parse_tailscale_status) || return 1
  TS_BACKEND=$(printf '%s\n' "$parsed" | sed -n '1p')
  TS_ONLINE=$(printf '%s\n' "$parsed" | sed -n '2p')
  TS_DNS=$(printf '%s\n' "$parsed" | sed -n '3p')
  TS_AUTH=$(printf '%s\n' "$parsed" | sed -n '4p')
  TS_ACCOUNT=$(printf '%s\n' "$parsed" | sed -n '5p')
  TS_TAILNET=$(printf '%s\n' "$parsed" | sed -n '6p')
}

serve_points_at() {
  local want=$1
  local status
  if command -v timeout >/dev/null 2>&1; then
    status=$(timeout 5 "$TAILSCALE_BIN" --socket="$TS_SOCKET" serve status 2>/dev/null || true)
  else
    status=$("$TAILSCALE_BIN" --socket="$TS_SOCKET" serve status 2>/dev/null || true)
  fi
  printf '%s\n' "$status" | grep -F -q -- "$want"
}

tighten_tailscale_socket() {
  local mode
  [[ -S ${TS_SOCKET:-} ]] || return 0
  mode=$(stat -c %a "$TS_SOCKET" 2>/dev/null || true)
  [[ $mode == 600 ]] && return 0
  chmod 600 "$TS_SOCKET" 2>/dev/null || true
}

apply_serve() {
  local want=$1
  local log
  if serve_points_at "$want"; then
    return 0
  fi
  log="${GROKAGATCHI_STATE}/log/tailscale-serve.log"
  mkdir -p "$(dirname "$log")"
  if command -v timeout >/dev/null 2>&1; then
    timeout 20 "$TAILSCALE_BIN" --socket="$TS_SOCKET" serve --bg "$want" >>"$log" 2>&1
  else
    "$TAILSCALE_BIN" --socket="$TS_SOCKET" serve --bg "$want" >>"$log" 2>&1
  fi
}

start_server() {
  local log
  log="$GROKAGATCHI_STATE/log/server.log"
  export CODEX_HOME WORKSPACE BIND
  spawn_detached "$(pid_file server)" "$log" "$SERVER_BIN"
}

start_tailscaled() {
  mkdir -p "$(dirname "$TS_SOCKET")" "$TS_STATEDIR" "$GROKAGATCHI_STATE/log"
  spawn_detached "$(pid_file tailscaled)" "$GROKAGATCHI_STATE/log/tailscaled.log" \
    "$TAILSCALED_BIN" \
    --tun=userspace-networking \
    --state="$TS_STATE" \
    --socket="$TS_SOCKET" \
    --statedir="$TS_STATEDIR"
}

wait_health() {
  local i
  for ((i = 0; i < 40; i++)); do
    if health_ok; then
      return 0
    fi
    sleep 0.25
  done
  return 1
}

print_status() {
  local health=down
  local server_pid watchdog_pid tailscaled_pid
  if [[ -n ${BIND:-} ]]; then
    BIND_HOST=${BIND%%:*}
    BIND_PORT=${BIND##*:}
  fi
  if health_ok; then
    health=ok
  fi
  server_pid=$(read_pid server)
  watchdog_pid=$(read_pid watchdog)
  tailscaled_pid=$(read_pid tailscaled)
  printf 'health=%s\n' "$health"
  printf 'server_pid=%s\n' "$server_pid"
  printf 'watchdog_pid=%s\n' "$watchdog_pid"
  printf 'tailscaled_pid=%s\n' "$tailscaled_pid"
  printf 'bind=%s\n' "${BIND:-}"
  if [[ ${TUNNEL:-0} != 1 ]]; then
    printf 'tunnel=skipped\n'
    [[ $health == ok ]]
    return
  fi
  if ! read_tailscale; then
    printf 'tunnel=down\n'
    [[ $health == ok ]]
    return
  fi
  if [[ -n $TS_ACCOUNT ]]; then
    printf 'account=%s\n' "$TS_ACCOUNT"
  fi
  if [[ -n $TS_TAILNET ]]; then
    printf 'tailnet=%s\n' "$TS_TAILNET"
  fi
  case $TS_BACKEND in
    Running)
      if [[ $TS_ONLINE == true ]]; then
        printf 'tunnel=online\n'
        if [[ -n $TS_DNS ]]; then
          printf 'RELAY_TO_HUMAN tailnet_url https://%s\n' "$TS_DNS"
        fi
      else
        printf 'tunnel=offline\n'
      fi
      ;;
    NeedsLogin|NeedsMachineAuth)
      printf 'tunnel=needs_login\n'
      if [[ -n $TS_AUTH ]]; then
        printf 'RELAY_TO_HUMAN login_url %s\n' "$TS_AUTH"
      fi
      ;;
    *)
      printf 'tunnel=%s\n' "${TS_BACKEND:-down}"
      ;;
  esac
  [[ $health == ok ]]
}
