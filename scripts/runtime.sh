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
  python3 -c 'import sys; sys.exit(sys.version_info < (3, 6))' >/dev/null 2>&1 || die "python3 is required (3.6+)"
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
  if [[ ! -f $file ]]; then
    printf 'grokagatchi\n' > "$file"
  fi
  chmod 600 "$file"
}

safe_state_path() {
  local real path
  real=$(readlink -f -- "$GROKAGATCHI_STATE") || return 1
  [[ -n $real && $real != / && $real != *[[:cntrl:]]* && $real != "$(readlink -f -- "$HOME")" ]] || return 1
  [[ ! -L $GROKAGATCHI_STATE ]] || return 1
  GROKAGATCHI_STATE=$real
  for path in env install-marker bin lib run log tailscale; do
    [[ ! -L $real/$path ]] || return 1
  done
  for path in "$real"/{bin,lib,run,log,tailscale}/*; do
    [[ ! -L $path ]] || return 1
  done
}

state_is_ours() {
  local marker envf recorded
  safe_state_path || return 1
  marker=$(install_marker)
  envf=$(env_file)
  [[ -f $marker && -f $envf ]] || return 1
  printf 'grokagatchi\n' | cmp -s - "$marker" || return 1
  recorded=$(printf '%q' "$GROKAGATCHI_STATE")
  grep -Fxq -- "GROKAGATCHI_STATE=${recorded}" "$envf"
}

pid_file() {
  printf '%s/run/%s.pid' "$GROKAGATCHI_STATE" "$1"
}

read_pid() {
  local file pid
  file=$(pid_file "$1")
  if [[ -f $file && ! -L $file ]]; then
    pid=$(cat "$file")
    if [[ $pid =~ ^[1-9][0-9]{0,8}$ && $pid != 1 ]]; then
      printf '%s\n' "$pid"
    fi
  fi
}

pid_alive() {
  local pid=$1
  [[ -n $pid ]] && kill -0 "$pid" 2>/dev/null
}

# A PID file alone may be stale. Check the precise executable for each role.
managed_pid() {
  local role=$1 pid=$2 argv0 script extra
  [[ -n $pid && $pid == "$(read_pid "$role")" ]] || return 1
  case "$role" in
    server) pid_is_exe "$pid" "$SERVER_BIN" ;;
    tailscaled) pid_is_exe "$pid" "$TAILSCALED_BIN" ;;
    watchdog)
      [[ /proc/$pid/exe -ef $BASH ]] || return 1
      {
        IFS= read -r -d '' argv0 &&
        IFS= read -r -d '' script &&
        [[ $script == "$GROKAGATCHI_STATE/lib/watchdog.sh" ]] &&
        ! IFS= read -r -d '' extra
      } < "/proc/$pid/cmdline"
      ;;
    *) return 1 ;;
  esac
}

pid_is_exe() {
  local pid=$1
  local want=$2
  [[ -n $pid && -n $want && -d /proc/$pid ]] || return 1
  local exe
  exe=$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)
  [[ $exe == "$want" || $exe == "$want (deleted)" ]]
}

# Probe before changing an existing installation. Only inspect descriptors of
# the managed executable, including a healthy instance whose PID file was lost.
check_port() {
  local pid
  pid=$(read_pid server)
  python3 - "$BIND_PORT" "$pid" "$SERVER_BIN" <<'PYTHON'
import glob, os, socket, sys

port, recorded, binary = sys.argv[1:]
with socket.socket() as probe:
    probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        probe.bind(("127.0.0.1", int(port)))
    except OSError:
        pass
    else:
        sys.exit(0)

address = f"0100007F:{int(port):04X}"
with open("/proc/net/tcp") as table:
    sockets = {f"socket:[{row[9]}]" for row in map(str.split, table)
               if row[1] == address and row[3] == "0A"}

def owns_listener(pid):
    try:
        if os.readlink(f"/proc/{pid}/exe") not in (binary, binary + " (deleted)"):
            return False
        for fd in glob.glob(f"/proc/{pid}/fd/*"):
            try:
                if os.readlink(fd) in sockets:
                    return True
            except OSError:
                continue
    except OSError:
        pass
    return False

if recorded and owns_listener(recorded):
    print(recorded)
elif sockets:
    for path in glob.glob("/proc/[0-9]*"):
        if owns_listener(os.path.basename(path)):
            print(os.path.basename(path))
            break
    else:
        sys.exit(1)
else:
    sys.exit(1)
PYTHON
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
      exec 9>&-
      exec setsid "$@"
    ) >>"$log" 2>&1 </dev/null &
  else
    (
      exec 9>&-
      exec nohup "$@"
    ) >>"$log" 2>&1 </dev/null &
  fi
  printf '%s\n' "$!" > "$pidfile"
  disown "$!" 2>/dev/null || true
}

cap_log() {
  local file=$1 max=$2 size
  [[ -f $file && ! -L $file && ! -L $file.1 ]] || return 0
  size=$(stat -c %s -- "$file") || return 1
  [[ $max =~ ^[0-9]+$ ]] && (( size > 10#$max )) || return 0
  # Keep the inode used by the daemon's append descriptor.
  cp -- "$file" "$file.1" && chmod 600 "$file" "$file.1" && : > "$file"
}

stop_ours() {
  local role=$1 pid i
  pid=$(read_pid "$role")
  managed_pid "$role" "$pid" || return 0
  kill -TERM "$pid" 2>/dev/null || return 0
  for ((i = 0; i < 10; i++)); do
    managed_pid "$role" "$pid" || return 0
    sleep 0.2
  done
  managed_pid "$role" "$pid" || return 0
  kill -KILL "$pid" 2>/dev/null || true
}

health_body() {
  curl -q -fsS --noproxy "*" --max-time 5 "http://127.0.0.1:${BIND_PORT:?}/health" 2>/dev/null
}

health_ok() {
  local body
  body=$(health_body) || return 1
  [[ $body == *'"ok":true'* ]]
}

# Derive executable and socket paths locally. Saved settings are data, never shell.
runtime_paths() {
  SERVER_BIN="$GROKAGATCHI_STATE/bin/codex-live-server${GROK_BIN_EXT:-}"
  TAILSCALE_BIN="$GROKAGATCHI_STATE/bin/tailscale"
  TAILSCALED_BIN="$GROKAGATCHI_STATE/bin/tailscaled"
  TS_SOCKET="$GROKAGATCHI_STATE/tailscale/tailscaled.sock"
  TS_STATE="$GROKAGATCHI_STATE/tailscale/tailscaled.state"
  TS_STATEDIR="$GROKAGATCHI_STATE/tailscale/statedir"
  SERVE_TARGET="http://127.0.0.1:$BIND_PORT"
}

normalize_bind() {
  BIND=${BIND/#localhost:/127.0.0.1:}
  [[ $BIND =~ ^127\.0\.0\.1:([1-9][0-9]{0,4})$ ]] || return 1
  BIND_PORT=${BASH_REMATCH[1]}
  (( BIND_PORT <= 65535 ))
}

normalize_probe_peer() {
  [[ ${TS_PROBE_PEER:-} =~ ^[0-9a-fA-F:.]{2,45}$ ]] || TS_PROBE_PEER=
}

load_env() {
  local key value
  state_is_ours || return 1
  BIND= TUNNEL= HOSTNAME= WORKSPACE= CODEX_HOME=
  # read removes the backslash escapes produced by printf %q for printable paths.
  while IFS='=' read key value; do
    case $key in
      CODEX_HOME|WORKSPACE|BIND|HOSTNAME|TUNNEL|TS_PROBE_PEER) printf -v "$key" '%s' "$value" ;;
    esac
  done < "$(env_file)"
  normalize_probe_peer
  normalize_bind || return 1
  [[ $TUNNEL =~ ^[01]$ && $HOSTNAME =~ ^[a-z0-9-]{1,63}$ && -n $WORKSPACE && -n $CODEX_HOME ]] || return 1
  runtime_paths
}

write_env_if_changed() {
  local tmp file
  normalize_probe_peer
  file=$(env_file)
  mkdir -p "$(dirname "$file")"
  tmp=$(mktemp "$file.XXXXXX")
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
    if [[ -n $TS_PROBE_PEER ]]; then printf 'TS_PROBE_PEER=%q\n' "$TS_PROBE_PEER"; fi
    printf 'GROKAGATCHI_STATE=%q\n' "$GROKAGATCHI_STATE"
  } > "$tmp"
  if [[ -f $file ]] && cmp -s "$tmp" "$file"; then
    rm -f "$tmp"
    chmod 600 "$file"
    return 0
  fi
  stop_ours watchdog
  mv "$tmp" "$file"
  chmod 600 "$file"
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
if not re.fullmatch(r"https://login\.tailscale\.com/a/[A-Za-z0-9_-]+", auth):
    auth = ""
if not re.fullmatch(r"[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+\.ts\.net", dns) or not clean(dns):
    dns = ""
profile = profile_for(d.get("User") or {}, self.get("UserID"))
account = clean(profile.get("LoginName"))
current = d.get("CurrentTailnet") or {}
tailnet = clean(current.get("Name")) if isinstance(current, dict) else ""
sys.stdout.write(clean(d.get("BackendState")) + "\n")
sys.stdout.write(online + "\n")
sys.stdout.write(dns + "\n")
sys.stdout.write(auth + "\n")
sys.stdout.write(account + "\n")
sys.stdout.write(tailnet + "\n")
'
}

vm_fork_marker() {
  local marker
  marker=$(set -o pipefail
    dmesg 2>/dev/null | awk '/virtual machine fork/ {last=$0} END {print last}' 2>/dev/null) || return 0
  [[ -z $marker ]] || printf '%s\n' "$marker"
}

tailscale_metric() {
  local value
  local -a limit=()
  if command -v timeout >/dev/null 2>&1; then limit=(timeout 5); fi
  value=$(set -o pipefail
    "${limit[@]}" "$TAILSCALE_BIN" --socket="$TS_SOCKET" debug metrics 2>/dev/null |
      awk -v name="$1" '$1 == name && $2 ~ /^[0-9]+$/ {value=$2} END {print value}') || return 0
  [[ -z $value ]] || printf '%s\n' "$value"
}

parse_peer_online() {
  python3 -c '
import json, sys
for peer in (json.load(sys.stdin).get("Peer") or {}).values():
    if sys.argv[1] in (peer.get("TailscaleIPs") or []):
        print("true" if peer.get("Online") is True else "false")
        break
' "$1" 2>/dev/null || true
}

ping_peer() {
  local -a limit=()
  if command -v timeout >/dev/null 2>&1; then limit=(timeout 10); fi
  "${limit[@]}" "$TAILSCALE_BIN" --socket="$TS_SOCKET" ping --c 1 --until-direct=false --timeout 5s "$1" >/dev/null 2>&1
}

read_tailscale() {
  local raw parsed
  TS_PEER_ONLINE=""
  TS_BACKEND=""
  TS_ONLINE=""
  TS_DNS=""
  TS_AUTH=""
  TS_ACCOUNT=""
  TS_TAILNET=""
  [[ -n ${TAILSCALE_BIN:-} && -x $TAILSCALE_BIN ]] || return 1
  if command -v timeout >/dev/null 2>&1; then
    raw=$(timeout 5 "$TAILSCALE_BIN" --socket="$TS_SOCKET" status --json 2>/dev/null) || return 1
  else
    raw=$("$TAILSCALE_BIN" --socket="$TS_SOCKET" status --json 2>/dev/null) || return 1
  fi
  parsed=$(printf '%s' "$raw" | parse_tailscale_status 2>/dev/null) || return 1
  TS_BACKEND=$(printf '%s\n' "$parsed" | sed -n '1p')
  TS_ONLINE=$(printf '%s\n' "$parsed" | sed -n '2p')
  TS_DNS=$(printf '%s\n' "$parsed" | sed -n '3p')
  TS_AUTH=$(printf '%s\n' "$parsed" | sed -n '4p')
  TS_ACCOUNT=$(printf '%s\n' "$parsed" | sed -n '5p')
  TS_TAILNET=$(printf '%s\n' "$parsed" | sed -n '6p')
  if [[ $TS_BACKEND == Running && -n ${1:-} ]]; then
    TS_PEER_ONLINE=$(parse_peer_online "$1" <<< "$raw")
  fi
}

serve_points_at() {
  local want=$1
  local status
  if command -v timeout >/dev/null 2>&1; then
    status=$(timeout 5 "$TAILSCALE_BIN" --socket="$TS_SOCKET" serve status 2>/dev/null || true)
  else
    status=$("$TAILSCALE_BIN" --socket="$TS_SOCKET" serve status 2>/dev/null || true)
  fi
  awk -v target="$want" '$NF == target { found=1 } END { exit !found }' <<< "$status"
}

tighten_tailscale_socket() {
  local mode
  if [[ -f ${TS_STATE:-} && ! -L $TS_STATE && $(stat -c %a "$TS_STATE") != 600 ]]; then
    chmod 600 "$TS_STATE"
  fi
  [[ -S ${TS_SOCKET:-} && ! -L $TS_SOCKET ]] || return 0
  mode=$(stat -c %a "$TS_SOCKET" 2>/dev/null || true)
  [[ $mode == 600 ]] && return 0
  chmod 600 "$TS_SOCKET"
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
        if [[ -n $TS_DNS ]] && serve_points_at "$SERVE_TARGET"; then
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
