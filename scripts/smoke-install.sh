#!/usr/bin/env bash
# Proof for install-server.sh. Serves a prebuilt binary on a loopback URL,
# runs the installer with --no-tunnel as an unprivileged user would, checks
# /health, checks that a second run does not restart anything, refuses a
# public bind, refuses a bad checksum and an http release base, and checks
# uninstall twice.
#
#   GROKAGATCHI_PREBUILT=/path/to/codex-live-server bash scripts/smoke-install.sh
#
#   bash scripts/smoke-install.sh --watchdog-only  # no network or prebuilt required
#
# The script uses a fresh HOME under /tmp. It does not log in to Tailscale.
set -euo pipefail
if [[ ${1:-} != --isolated ]]; then
  exec env -i PATH=/usr/bin:/bin GROKAGATCHI_PREBUILT="${GROKAGATCHI_PREBUILT:-}" bash "$0" --isolated "$@"
fi
HOME=$(mktemp -d)
export HOME
export TMPDIR="$HOME" WORKSPACE="$HOME/workspace" PROC_ROOT="$HOME/proc" CODEX_CLOUD=off
mkdir -p "$WORKSPACE" "$PROC_ROOT/1"
# HOME alone does not isolate the user's crontab or systemd manager.
mkdir "$HOME/hooks"
ln -s /bin/false "$HOME/hooks/systemctl"
ln -s /bin/false "$HOME/hooks/crontab"
export PATH="$HOME/hooks:$PATH"

ROOT=$(cd "$(dirname "$0")/.." && pwd)
if [[ ${2:-} != --watchdog-only ]]; then
  PREBUILT=${GROKAGATCHI_PREBUILT:?set GROKAGATCHI_PREBUILT to a codex-live-server binary}
  [[ -f $PREBUILT ]] || {
    printf 'smoke: missing binary %s\n' "$PREBUILT" >&2
    exit 1
  }
fi

# shellcheck disable=SC1091
source "$ROOT/scripts/platform.sh"
detect_platform

# Login name and tailnet name only. Keys in the same document must not come out.
identity_json='{"BackendState":"Running","AuthURL":"https://login.tailscale.com/a/example","Self":{"Online":true,"DNSName":"grokagatchi.tail1234.ts.net.","UserID":7,"PublicKey":"nodekey:do-not-print","TailscaleIPs":["100.64.0.1"]},"User":{"7":{"LoginName":"ada@example.com","DisplayName":"Ada Lovelace"}},"CurrentTailnet":{"Name":"example.com"}}'
identity=$(printf '%s' "$identity_json" | bash -c 'source "$1"; parse_tailscale_status' _ "$ROOT/scripts/runtime.sh")
nth() { printf '%s\n' "$1" | sed -n "$2p"; }
[[ "$(nth "$identity" 1)" == "Running" ]]
[[ "$(nth "$identity" 2)" == "true" ]]
[[ "$(nth "$identity" 3)" == "grokagatchi.tail1234.ts.net" ]]
[[ "$(nth "$identity" 4)" == "https://login.tailscale.com/a/example" ]]
[[ "$(nth "$identity" 5)" == "ada@example.com" ]]
[[ "$(nth "$identity" 6)" == "example.com" ]]
if printf '%s\n' "$identity" | grep -E -q 'nodekey|do-not-print|100\.64\.0\.1|Lovelace|PublicKey'; then
  printf 'smoke: tailscale status leaked a field other than the login name\n' >&2
  exit 1
fi
dropped_json='{"BackendState":"NeedsLogin","AuthURL":"https://evil.example/a/x","Self":{"Online":false,"DNSName":"not-a-tailnet","UserID":1},"User":{"1":{"LoginName":"tskey-auth-abc"}},"CurrentTailnet":{"Name":"ok.example"}}'
dropped=$(printf '%s' "$dropped_json" | bash -c 'source "$1"; parse_tailscale_status' _ "$ROOT/scripts/runtime.sh")
[[ "$(nth "$dropped" 1)" == "NeedsLogin" ]]
[[ "$(nth "$dropped" 2)" == "false" ]]
[[ -z "$(nth "$dropped" 3)" ]]
[[ -z "$(nth "$dropped" 4)" ]]
[[ -z "$(nth "$dropped" 5)" ]]
[[ "$(nth "$dropped" 6)" == "ok.example" ]]

# Exercise the real watchdog and process ownership checks without a listener.
watchdog_smoke() (
  export HOME="$HOME/watchdog-home"
  export GROKAGATCHI_STATE="$HOME/.grokagatchi"
  local state=$GROKAGATCHI_STATE log=$HOME/child.log daemon wd
  mkdir -p "$state"/{bin,lib,log,run}
  cp "$ROOT"/scripts/{runtime,watchdog}.sh "$state/lib/"
  # shellcheck disable=SC1091
  source "$state/lib/runtime.sh"
  BIND=127.0.0.1:12345 HOSTNAME=smoke TUNNEL=1 CODEX_HOME=$HOME/.codex
  normalize_bind
  runtime_paths
  write_install_marker
  write_env_if_changed
  if grep -q '^TS_PROBE_PEER=' "$(env_file)"; then exit 1; fi
  TS_PROBE_PEER=100.64.0.2
  load_env
  [[ $TS_PROBE_PEER == 100.64.0.2 ]]
  write_env_if_changed
  TS_PROBE_PEER=::1
  load_env
  [[ $TS_PROBE_PEER == 100.64.0.2 ]]
  sed -i 's/^TS_PROBE_PEER=.*/TS_PROBE_PEER=bad-peer/' "$(env_file)"
  load_env
  [[ -z $TS_PROBE_PEER ]]
  write_env_if_changed

  spawn_detached "$HOME/child.pid" "$log" bash -c 'echo out; echo err >&2'
  for ((i=0; i<40; i++)); do
    grep -qx err "$log" && break
    sleep 0.05
  done
  [[ $(cat "$log") == $'out\nerr' ]]
  cap_log "$log" 100
  [[ $(cat "$log") == $'out\nerr' && ! -e $log.1 ]]
  exec 8>>"$log"
  cap_log "$log" 3
  [[ ! -s $log && $(cat "$log.1") == $'out\nerr' ]]
  [[ $(stat -c %a "$log") == 600 && $(stat -c %a "$log.1") == 600 ]]
  echo appended >&8
  exec 8>&-
  [[ $(cat "$log") == appended ]]

  local peers='{"Peer":{"nodekey:secret":{"TailscaleIPs":["::1","100.64.0.2"],"Online":true},"nodekey:hidden":{"TailscaleIPs":["100.64.0.3"],"Online":false}}}'
  [[ $(parse_peer_online 100.64.0.2 <<< "$peers") == true ]]
  [[ $(parse_peer_online 100.64.0.3 <<< "$peers") == false ]]
  [[ -z $(parse_peer_online 100.64.0.4 <<< "$peers") ]]

  export PATH="$state/bin:$PATH"
  printf '#!/bin/bash\ncat "$HOME/marker"\n' > "$state/bin/dmesg"
  printf '%s\n' '#!/bin/bash' "echo '{\"ok\":true}'" > "$state/bin/curl"
  # Substitute only the daemon arguments so /proc/PID/exe is a real managed binary.
  cp /bin/sleep "$TAILSCALED_BIN"
  cat > "$state/bin/setsid" <<'EOF'
#!/bin/bash
echo start >> "$HOME/starts"
exec "$1" 60
EOF
  printf '%s\n' "$identity_json" > "$HOME/status.json"
  cat > "$TAILSCALE_BIN" <<'EOF'
#!/bin/bash
[[ $1 == "--socket=$HOME/.grokagatchi/tailscale/tailscaled.sock" ]] || exit 1
case "$2 $3" in
  'status --json') touch "$HOME/polled"; cat "$HOME/status.json" ;;
  'serve status') [[ ! -f $HOME/broken ]] && echo http://127.0.0.1:12345 ;;
  'debug metrics')
    echo controlclient_map_response_message_other 99
    echo controlclient_map_response_message 42
    [[ -f $HOME/metrics-ok ]] ;;
  *) exit 1 ;;
esac
EOF
  chmod 700 "$state/bin/"*
  local marker value
  marker=$(vm_fork_marker)
  [[ -z $marker ]]
  value=$(tailscale_metric controlclient_map_response_message)
  [[ -z $value ]]
  touch "$HOME/metrics-ok"
  [[ $(tailscale_metric controlclient_map_response_message) == 42 ]]

  "$TAILSCALED_BIN" 60 &
  daemon=$!
  printf '%s\n' "$daemon" > "$(pid_file tailscaled)"
  log=$state/log/watchdog.log
  WATCH_INTERVAL=1 TS_CONTROL_STALE_SECS=60 bash "$state/lib/watchdog.sh" >>"$log" 2>&1 &
  wd=$!
  trap 'kill "$wd" 2>/dev/null || true; wait "$wd" 2>/dev/null || true; stop_ours tailscaled' EXIT
  for ((i=0; i<60; i++)); do
    [[ -f $HOME/polled ]] && break
    sleep 0.1
  done
  [[ -f $HOME/polled ]]
  echo 'virtual machine fork 1' > "$HOME/marker"
  for ((i=0; i<60; i++)); do
    grep -q 'resume: tailscaled healthy, kept' "$log" && break
    sleep 0.1
  done
  sleep 1.3
  [[ $(grep -c 'resume: tailscaled healthy, kept' "$log") == 1 ]]
  [[ $(read_pid tailscaled) == "$daemon" && ! -f $HOME/starts ]]
  touch "$HOME/broken"
  echo 'virtual machine fork 2' > "$HOME/marker"
  for ((i=0; i<60; i++)); do
    [[ -s $HOME/starts ]] && break
    sleep 0.1
  done
  grep -q 'restarting tailscaled reason=vm_resumed' "$log"
  [[ $(cat "$HOME/starts") == start ]]
  kill "$wd"
  wait "$wd" || true
  rm "$HOME/broken" "$HOME/starts"
  daemon=$(read_pid tailscaled)
  WATCH_INTERVAL=1 TS_CONTROL_STALE_SECS=3 bash "$state/lib/watchdog.sh" >>"$log" 2>&1 &
  wd=$!
  trap 'kill "$wd" 2>/dev/null || true; wait "$wd" 2>/dev/null || true; stop_ours tailscaled' EXIT
  for ((i=0; i<120; i++)); do
    kill -0 "$wd"
    grep -q 'suppressed.*reason=control_stale' "$log" && break
    sleep 0.1
  done
  sleep 1.5
  kill -0 "$wd"
  [[ $(read_pid tailscaled) != "$daemon" ]]
  managed_pid tailscaled "$(read_pid tailscaled)"
  [[ $(cat "$HOME/starts") == start ]]
  [[ $(grep -c 'restarting tailscaled reason=control_stale' "$log") == 1 ]]
  [[ $(grep -c 'suppressed.*reason=control_stale' "$log") == 1 ]]
  if grep -Eq 'nodekey|do-not-print|PublicKey|BackendState' "$log"; then exit 1; fi
)

watchdog_smoke
printf 'smoke: daemon logs, rotation, probes, stale control restart and backoff passed\n'
if [[ ${2:-} == --watchdog-only ]]; then
  rm -rf "$HOME"
  exit 0
fi

release_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
server_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
export GROK_ASSET
export GROKAGATCHI_PREBUILT="$PREBUILT"
export SMOKE_RELEASE_PORT=$release_port
export SMOKE_CERT="${HOME}/cert.pem"
export SMOKE_KEY="${HOME}/key.pem"
export SMOKE_SENTINEL="${HOME}/tamper-ran"
openssl req -x509 -newkey rsa:2048 \
  -keyout "$SMOKE_KEY" -out "$SMOKE_CERT" \
  -days 1 -nodes \
  -subj "/CN=127.0.0.1" \
  -addext "subjectAltName=IP:127.0.0.1" \
  >/dev/null 2>&1
export SSL_CERT_FILE="$SMOKE_CERT"
export CURL_CA_BUNDLE="$SMOKE_CERT"

cat > "${HOME}/release.py" <<'PY'
import hashlib
import os
import shlex
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

asset = os.environ["GROK_ASSET"]
port = int(os.environ["SMOKE_RELEASE_PORT"])
blob = open(os.environ["GROKAGATCHI_PREBUILT"], "rb").read()
digest = hashlib.sha256(blob).hexdigest()
good_sums = f"{digest}  {asset}\n".encode()
sentinel = os.environ["SMOKE_SENTINEL"]
bad_blob = ("#!/bin/sh\ntouch " + shlex.quote(sentinel) + "\nprintf 'tampered\\n'\n").encode()
bad_sums = f"{'0' * 64}  {asset}\n".encode()

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        name = path.rsplit("/", 1)[-1]
        bad = path.startswith("/bad/")
        if bad and name == asset:
            body = bad_blob
        elif bad and name == "SHA256SUMS":
            body = bad_sums
        elif not bad and name == asset:
            body = blob
        elif not bad and name == "SHA256SUMS":
            body = good_sums
        else:
            self.send_response(404)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        return

httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(os.environ["SMOKE_CERT"], os.environ["SMOKE_KEY"])
httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
httpd.serve_forever()
PY
python3 "${HOME}/release.py" &
release_pid=$!
cleanup() {
  local code=$?
  if [[ $code -ne 0 ]]; then
    printf 'smoke: failed, output kept in %s\n' "$HOME" >&2
    bash "$ROOT/scripts/uninstall.sh" >/dev/null 2>&1 || true
  fi
  kill "$release_pid" 2>/dev/null || true
}
trap cleanup EXIT

ready=0
for ((i = 0; i < 50; i++)); do
  if curl -fsS "https://127.0.0.1:${release_port}/SHA256SUMS" -o /dev/null 2>/dev/null \
    && curl -fsS "https://127.0.0.1:${release_port}/${GROK_ASSET}" -o /dev/null 2>/dev/null; then
    ready=1
    break
  fi
  sleep 0.1
done
[[ $ready -eq 1 ]] || {
  printf 'smoke: fake release server did not start\n' >&2
  exit 1
}

install=(bash "$ROOT/scripts/install-server.sh" --no-tunnel --bind "127.0.0.1:${server_port}" --release-base "https://127.0.0.1:${release_port}")

mkdir -p "${HOME}/.codex"
printf 'keep\n' > "${HOME}/.codex/keep"

"${install[@]}" >"${HOME}/first.out" 2>"${HOME}/first.err"
grep -q 'health=ok' "${HOME}/first.out"
grep -q 'tunnel=skipped' "${HOME}/first.out"
if grep -q 'RELAY_TO_HUMAN' "${HOME}/first.out"; then
  printf 'smoke: --no-tunnel printed a relay line\n' >&2
  cat "${HOME}/first.out" >&2
  exit 1
fi
grep -q 'installed release binary' "${HOME}/first.err"
if grep -q 'building with cargo' "${HOME}/first.err"; then
  printf 'smoke: download fell through to cargo\n' >&2
  exit 1
fi

state="${HOME}/.grokagatchi"
[[ $(stat -c %a "$state") == 700 ]]
[[ $(stat -c %a "$state/env") == 600 ]]
curl -fsS "http://127.0.0.1:${server_port}/summary" | python3 -c '
import json, sys
summary = json.load(sys.stdin)
schema = json.load(open(sys.argv[1]))["definitions"]["Summary"]
assert summary["schema_version"] == 6
assert set(schema["required"]) <= summary.keys()
assert isinstance(summary["agents"], list)
' "$ROOT/crates/codex-live-types/schema.json"
curl -fsS "http://127.0.0.1:${server_port}/health" | grep -q '"ok":true'
pid1=$(tr -cd '0-9' < "${state}/run/server.pid")
wd1=$(tr -cd '0-9' < "${state}/run/watchdog.pid")
kill -0 "$pid1"
kill -0 "$wd1"
tr '\0' ' ' < "/proc/${pid1}/cmdline" | grep -q 'codex-live-server'
tr '\0' ' ' < "/proc/${wd1}/cmdline" | grep -q 'watchdog.sh'

start_of() {
  local stat
  stat=$(cat "/proc/$1/stat")
  stat=${stat#*) }
  awk '{print $20}' <<<"$stat"
}
start1=$(start_of "$pid1")
wd_start1=$(start_of "$wd1")
mtime1=$(stat -c %Y "${state}/bin/codex-live-server${GROK_BIN_EXT}")
sum_pre=$(sha256sum "$PREBUILT" | awk '{print $1}')
sum_got=$(sha256sum "${state}/bin/codex-live-server${GROK_BIN_EXT}" | awk '{print $1}')
[[ $sum_pre == "$sum_got" ]]

"${install[@]}" >"${HOME}/second.out" 2>"${HOME}/second.err"
pid2=$(tr -cd '0-9' < "${state}/run/server.pid")
wd2=$(tr -cd '0-9' < "${state}/run/watchdog.pid")
[[ $pid1 == "$pid2" ]]
[[ $wd1 == "$wd2" ]]
[[ $start1 == "$(start_of "$pid2")" ]]
[[ $wd_start1 == "$(start_of "$wd2")" ]]
[[ $mtime1 == "$(stat -c %Y "${state}/bin/codex-live-server${GROK_BIN_EXT}")" ]]
grep -q 'server binary already installed' "${HOME}/second.err"
grep -q 'server already healthy' "${HOME}/second.err"
grep -q 'watchdog already running' "${HOME}/second.err"
if grep -q 'downloading ' "${HOME}/second.err"; then
  printf 'smoke: rerun downloaded again\n' >&2
  exit 1
fi
if grep -q 'starting server' "${HOME}/second.err"; then
  printf 'smoke: rerun started the server again\n' >&2
  exit 1
fi
if grep -q 'starting watchdog' "${HOME}/second.err"; then
  printf 'smoke: rerun started the watchdog again\n' >&2
  exit 1
fi
curl -fsS "http://127.0.0.1:${server_port}/health" | grep -q '"ok":true'

bash "$ROOT/scripts/status.sh" >"${HOME}/status.out"
grep -q 'health=ok' "${HOME}/status.out"
grep -q 'tunnel=skipped' "${HOME}/status.out"
grep -q "server_pid=${pid1}" "${HOME}/status.out"
if grep -q '^account=' "${HOME}/status.out"; then
  printf 'smoke: --no-tunnel printed an account\n' >&2
  exit 1
fi
[[ -f ${state}/install-marker ]]
grep -q '^grokagatchi$' "${state}/install-marker"

# A later plain run must keep the saved --no-tunnel and say how to turn it on.
bash "$ROOT/scripts/install-server.sh" >"${HOME}/plain.out" 2>"${HOME}/plain.err"
grep -q 'tunnel=skipped' "${HOME}/plain.out"
grep -q 'pass --tunnel' "${HOME}/plain.err"
[[ $pid1 == "$(tr -cd '0-9' < "${state}/run/server.pid")" ]]
if grep -q 'pkgs.tailscale.com' "${HOME}/plain.err"; then
  printf 'smoke: plain rerun tried to start tailscale\n' >&2
  exit 1
fi
[[ ! -e ${state}/run/tailscaled.pid ]]

# Missing python3 must fail even without a tunnel, before state creation.
nopy="${HOME}/nopy-bin"
mkdir -p "$nopy"
ln -s /usr/bin/dirname "$nopy/dirname"
if PATH="$nopy" command -v python3 >/dev/null 2>&1; then
  printf 'smoke: python3 is still on the stripped PATH\n' >&2
  exit 1
fi
nopy_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
nopy_state="${HOME}/nopy-state"
set +e
PATH="$nopy" /usr/bin/bash "$ROOT/scripts/install-server.sh" --no-tunnel \
  --state-dir "$nopy_state" \
  --bind "127.0.0.1:${nopy_port}" \
  --release-base "https://127.0.0.1:${release_port}" \
  >"${HOME}/nopy.out" 2>"${HOME}/nopy.err"
code=$?
set -e
[[ $code -ne 0 ]]
grep -q 'python3 is required' "${HOME}/nopy.err"
[[ ! -e $nopy_state ]]
if curl -fsS --max-time 1 "http://127.0.0.1:${nopy_port}/health" >/dev/null 2>&1; then
  printf 'smoke: missing python3 left a server running\n' >&2
  exit 1
fi

# --tunnel overrides the saved skip. A curl that cannot fetch Tailscale must
# not start tailscaled, and the server that is already healthy stays up.
mkdir -p "${HOME}/fakebin"
cat > "${HOME}/fakebin/curl" << 'EOF'
#!/bin/bash
for arg in "$@"; do
  case "$arg" in
    *pkgs.tailscale.com*|*tailscale*.tgz)
      printf 'smoke-curl blocked %s\n' "$arg" >&2
      exit 1
      ;;
  esac
done
exec /usr/bin/curl "$@"
EOF
chmod +x "${HOME}/fakebin/curl"
set +e
PATH="${HOME}/fakebin:${PATH}" bash "$ROOT/scripts/install-server.sh" --tunnel \
  --bind "127.0.0.1:${server_port}" \
  --release-base "https://127.0.0.1:${release_port}" \
  >"${HOME}/tunnel.out" 2>"${HOME}/tunnel.err"
code=$?
set -e
[[ $code -ne 0 ]]
grep -q 'could not download tailscale' "${HOME}/tunnel.err"
grep -q '^TUNNEL=1$' "${state}/env"
[[ $pid1 == "$(tr -cd '0-9' < "${state}/run/server.pid")" ]]
curl -fsS "http://127.0.0.1:${server_port}/health" | grep -q '"ok":true'
[[ ! -e ${state}/run/tailscaled.pid ]]

# Model an existing private daemon and its CLI entirely inside the fake home.
"${install[@]}" > "$HOME/reset.out" 2> "$HOME/reset.err"
sock="$state/tailscale/tailscaled.sock"
mkdir -p "$state/tailscale"
python3 -c 'import os, socket, sys
s = socket.socket(socket.AF_UNIX)
s.bind(sys.argv[1])
os.chmod(sys.argv[1], 0o777)
' "$sock"
[[ $(stat -c %a "$sock") == 777 ]]
touch "$state/tailscale/tailscaled.state"
chmod 644 "$state/tailscale/tailscaled.state"
cp /bin/sleep "$state/bin/tailscaled"
"$state/bin/tailscaled" 90 &
daemon=$!
printf '%s\n' "$daemon" > "$state/run/tailscaled.pid"
printf '%s\n' "$identity_json" > "$HOME/status.json"
cat > "$state/bin/tailscale" <<'EOF'
#!/bin/bash
[[ $1 == "--socket=$HOME/.grokagatchi/tailscale/tailscaled.sock" ]] || exit 1
case $2 in
  status) cat "$HOME/status.json" ;;
  serve)
    if [[ $3 == status ]]; then cat "$HOME/serve"; else echo "$4" >> "$HOME/serve"; fi ;;
  *) exit 1 ;;
esac
EOF
chmod 700 "$state/bin/tailscale"
for pass in first second; do
  PATH="$HOME/fakebin:$PATH" bash "$ROOT/scripts/install-server.sh" --tunnel \
    > "$HOME/$pass.tunnel.out" 2> "$HOME/$pass.tunnel.err"
  grep -qx 'tunnel=online' "$HOME/$pass.tunnel.out"
  [[ $(cat "$state/run/server.pid") == "$pid1" ]]
done
grep -q 'watchdog already running' "$HOME/second.tunnel.err"
[[ $(cat "$HOME/serve") == "http://127.0.0.1:$server_port" ]]
[[ $(stat -c %a "$sock") == 600 && $(stat -c %a "$state/tailscale/tailscaled.state") == 600 ]]
bash "$ROOT/scripts/status.sh" > "$HOME/online.out" 2>&1
grep -qx 'account=ada@example.com' "$HOME/online.out"
grep -qx 'RELAY_TO_HUMAN tailnet_url https://grokagatchi.tail1234.ts.net' "$HOME/online.out"
if grep -Eq 'nodekey|do-not-print|100\.64\.0\.1|Lovelace|PublicKey|login\.tailscale' "$HOME/online.out"; then
  exit 1
fi
"${install[@]}" > "$HOME/skip.out" 2> "$HOME/skip.err"
grep -qx 'tunnel=skipped' "$HOME/skip.out"
if kill -0 "$daemon" 2>/dev/null; then exit 1; fi

# The release listener occupies another loopback port and must stay reachable.
taken="$HOME/taken"
if "${install[@]}" --state-dir "$taken" --bind "127.0.0.1:$release_port" > "$HOME/taken.out" 2> "$HOME/taken.err"; then
  exit 1
fi
grep -q 'already in use' "$HOME/taken.err"
kill -0 "$release_pid"
[[ ! -e $taken ]]
curl -fsS "https://127.0.0.1:$release_port/SHA256SUMS" -o /dev/null

# A command line containing even the exact managed paths is not ownership.
python3 -c 'import time; time.sleep(30)' "$state/bin/codex-live-server" "$state/lib/watchdog.sh" &
mention_pid=$!
printf '%s\n' "$mention_pid" > "$state/run/server.pid"
bash -c 'source "$1"; load_env; stop_ours server' _ "$ROOT/scripts/runtime.sh"
printf '%s\n' "$pid1" > "$state/run/server.pid"
kill -0 "$mention_pid"
kill "$mention_pid"
wait "$mention_pid" 2>/dev/null || true

set +e
bash "$ROOT/scripts/install-server.sh" --no-tunnel --bind "0.0.0.0:${server_port}" >"${HOME}/bad.out" 2>"${HOME}/bad.err"
code=$?
set -e
[[ $code -ne 0 ]]
grep -q 'refusing bind' "${HOME}/bad.err"
[[ $pid1 == "$(tr -cd '0-9' < "${state}/run/server.pid")" ]]
curl -fsS "http://127.0.0.1:${server_port}/health" | grep -q '"ok":true'

# A bad SHA256SUMS must refuse before chmod or exec, and must not fall through to cargo.
bad_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
bad_state="${HOME}/bad-state"
rm -f "$SMOKE_SENTINEL"
set +e
bash "$ROOT/scripts/install-server.sh" --no-tunnel \
  --bind "127.0.0.1:${bad_port}" \
  --state-dir "$bad_state" \
  --release-base "https://127.0.0.1:${release_port}/bad" \
  >"${HOME}/badsum.out" 2>"${HOME}/badsum.err"
code=$?
set -e
[[ $code -ne 0 ]]
grep -q 'checksum mismatch' "${HOME}/badsum.err"
[[ ! -e $SMOKE_SENTINEL ]]
[[ ! -e ${bad_state}/bin/codex-live-server${GROK_BIN_EXT} ]]
if grep -q 'installed release binary' "${HOME}/badsum.err"; then
  printf 'smoke: bad checksum installed the binary\n' >&2
  exit 1
fi
if grep -q 'building with cargo' "${HOME}/badsum.err"; then
  printf 'smoke: bad checksum fell through to cargo\n' >&2
  exit 1
fi
if curl -fsS --max-time 1 "http://127.0.0.1:${bad_port}/health" >/dev/null 2>&1; then
  printf 'smoke: bad checksum left a server running\n' >&2
  exit 1
fi

# An http release base is refused before any download, including loopback.
http_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
http_state="${HOME}/http-state"
set +e
bash "$ROOT/scripts/install-server.sh" --no-tunnel \
  --bind "127.0.0.1:${http_port}" \
  --state-dir "$http_state" \
  --release-base "http://127.0.0.1:${release_port}" \
  >"${HOME}/http.out" 2>"${HOME}/http.err"
code=$?
set -e
[[ $code -ne 0 ]]
grep -q 'refusing http release base' "${HOME}/http.err"
[[ ! -e $http_state ]]
[[ $pid1 == "$(tr -cd '0-9' < "${state}/run/server.pid")" ]]

mkdir -p "${HOME}/foreign"
touch "$HOME/foreign/keep"
if "${install[@]}" --state-dir "$HOME/foreign" 2>"$HOME/claim.err"; then exit 1; fi
grep -q 'nonempty state directory' "$HOME/claim.err"
[[ ! -e $HOME/foreign/install-marker ]]
printf 'GROKAGATCHI_STATE=%s\nBIND=127.0.0.1:%s\nTUNNEL=0\n' "${HOME}/foreign" "$server_port" > "${HOME}/foreign/env"
set +e
bash "$ROOT/scripts/uninstall.sh" --state-dir "${HOME}/foreign" >"${HOME}/foreign.out" 2>"${HOME}/foreign.err"
code=$?
set -e
[[ $code -ne 0 ]]
grep -q 'refusing to remove' "${HOME}/foreign.err"
[[ -f ${HOME}/foreign/env ]]

set +e
bash "$ROOT/scripts/uninstall.sh" --state-dir "$HOME" >"${HOME}/home.out" 2>"${HOME}/home.err"
code=$?
set -e
[[ $code -ne 0 ]]
grep -q 'refusing to remove' "${HOME}/home.err"
[[ -f ${HOME}/.codex/keep ]]
[[ -d $state ]]

mv "$state/install-marker" "$HOME/marker"
if bash "$ROOT/scripts/uninstall.sh" 2>"$HOME/marker.err"; then exit 1; fi
grep -q 'refusing to remove' "$HOME/marker.err"
kill -0 "$pid1"
ln -s "$HOME/marker" "$state/install-marker"
if bash "$ROOT/scripts/uninstall.sh" 2>"$HOME/link.err"; then exit 1; fi
rm "$state/install-marker"
mv "$HOME/marker" "$state/install-marker"
printf 'GROKAGATCHI_STATE=%s\ntouch %s\n' "$HOME/foreign" "$HOME/sourced" >> "$state/env"
bash "$ROOT/scripts/uninstall.sh"
[[ ! -d $state && -f $HOME/foreign/env && ! -e $HOME/sourced ]]
[[ -f ${HOME}/.codex/keep ]]
bash "$ROOT/scripts/uninstall.sh"
if curl -fsS --max-time 2 "http://127.0.0.1:${server_port}/health" >/dev/null 2>&1; then
  printf 'smoke: server still answering after uninstall\n' >&2
  exit 1
fi

printf 'smoke: health + summary v6, rerun, status, tunnel flags, permissions, occupied port, bind + checksum refusals, guarded uninstall passed\n'
rm -rf "$HOME"
