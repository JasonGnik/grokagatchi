#!/usr/bin/env bash
# Proof for install-server.sh. Serves a prebuilt binary on a loopback URL,
# runs the installer with --no-tunnel as an unprivileged user would, checks
# /health, checks that a second run does not restart anything, refuses a
# public bind, refuses a bad checksum and an http release base, and checks
# uninstall twice.
#
#   GROKAGATCHI_PREBUILT=/path/to/codex-live-server bash scripts/smoke-install.sh
#
# The script uses a fresh HOME under /tmp. It does not log in to Tailscale.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
PREBUILT=${GROKAGATCHI_PREBUILT:?set GROKAGATCHI_PREBUILT to a codex-live-server binary}
[[ -f $PREBUILT ]] || {
  printf 'smoke: missing binary %s\n' "$PREBUILT" >&2
  exit 1
}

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

HOME=$(mktemp -d)
export HOME
export PATH="/usr/bin:/bin:${PATH}"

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

# Missing python3 must fail before a server exists. The rest of PATH stays,
# so the script can still find dirname and the other tools it uses first.
nopy="${HOME}/nopy-bin"
mkdir -p "$nopy"
shopt -s nullglob
for bin in /bin/* /usr/bin/*; do
  name=${bin##*/}
  case "$name" in
    python*|pip*) continue ;;
  esac
  [[ -e $nopy/$name ]] && continue
  ln -s "$bin" "$nopy/$name"
done
shopt -u nullglob
if PATH="$nopy" command -v python3 >/dev/null 2>&1; then
  printf 'smoke: python3 is still on the stripped PATH\n' >&2
  exit 1
fi
nopy_port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')
nopy_state="${HOME}/nopy-state"
set +e
PATH="$nopy" /usr/bin/bash "$ROOT/scripts/install-server.sh" \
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

# Sibling directories and a command line that merely mentions the state path
# are not this install. The real server and watchdog are.
mkdir -p "${state}-old" "${state}2"
printf '#!/bin/bash\nsleep 120\n' > "${state}-old/hold.sh"
printf '#!/bin/bash\nsleep 120\n' > "${state}2/hold.sh"
chmod +x "${state}-old/hold.sh" "${state}2/hold.sh"
"${state}-old/hold.sh" &
old_pid=$!
"${state}2/hold.sh" &
sib_pid=$!
bash -c "sleep 120 # ${state}" &
mention_pid=$!
set +e
/usr/bin/bash -c '
  source "$1"
  export GROKAGATCHI_STATE="$2"
  pid_under_state "$3" && exit 10
  pid_under_state "$4" && exit 11
  pid_under_state "$5" && exit 12
  pid_under_state "$6" || exit 13
  pid_under_state "$7" || exit 14
' _ "$ROOT/scripts/runtime.sh" "$state" "$old_pid" "$sib_pid" "$mention_pid" "$pid1" "$wd1"
code=$?
set -e
kill "$old_pid" "$sib_pid" "$mention_pid" 2>/dev/null || true
wait "$old_pid" "$sib_pid" "$mention_pid" 2>/dev/null || true
[[ $code -eq 0 ]]

sock="${HOME}/sockdir/tailscaled.sock"
mkdir -p "${HOME}/sockdir"
python3 -c 'import os, socket, sys
s = socket.socket(socket.AF_UNIX)
s.bind(sys.argv[1])
os.chmod(sys.argv[1], 0o777)
' "$sock"
[[ $(stat -c %a "$sock") == 777 ]]
/usr/bin/bash -c '
  source "$1"
  TS_SOCKET="$2"
  tighten_tailscale_socket
' _ "$ROOT/scripts/runtime.sh" "$sock"
[[ $(stat -c %a "$sock") == 600 ]]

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
printf 'GROKAGATCHI_STATE=%s\nBIND=127.0.0.1:1\nTUNNEL=0\n' "${HOME}/foreign" > "${HOME}/foreign/env"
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

set +e
bash "$ROOT/scripts/uninstall.sh" --state-dir / >"${HOME}/root.out" 2>"${HOME}/root.err"
code=$?
set -e
[[ $code -ne 0 ]]
grep -q 'refusing to remove' "${HOME}/root.err"
[[ -d /usr ]]

bash "$ROOT/scripts/uninstall.sh"
[[ ! -d $state ]]
[[ -f ${HOME}/.codex/keep ]]
bash "$ROOT/scripts/uninstall.sh"
if curl -fsS --max-time 2 "http://127.0.0.1:${server_port}/health" >/dev/null 2>&1; then
  printf 'smoke: server still answering after uninstall\n' >&2
  exit 1
fi

printf 'smoke: health ok, rerun was a no-op, public bind refused, bad checksum refused\n'
rm -rf "$HOME"
