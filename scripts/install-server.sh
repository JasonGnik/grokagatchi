#!/usr/bin/env bash
# Install and run codex-live-server on this machine, then a userspace Tailscale
# serve that is reachable only on the tailnet.
#
# State machine. Each step leaves the machine in the desired state and does
# nothing when it is already there. A rerun with the same flags does not
# restart a process, rewrite a binary, or call `tailscale serve`.
#
#   detect_platform          scripts/platform.sh is the only OS/CPU check
#   validate bind            127.0.0.1 only
#   ensure binary            keep a binary that runs; else download the
#                            release asset, check SHA256SUMS, then install;
#                            else cargo build --release --locked
#   ensure server            our pid + /health ok -> leave
#                            /health ok from our binary -> adopt the pid
#                            our binary, health failed -> restart
#                            another process on the port -> stop and say so
#   ensure tailscale bins    pinned official static tarball, checked against
#                            the matching .sha256, Linux only (skipped with
#                            --no-tunnel)
#   ensure tailscaled        userspace networking, same state file
#   ensure login             Running -> do not call `tailscale up`
#                            --force-reauth -> `tailscale up --force-reauth`
#                            even when already Running, then relay the new URL
#                            NeedsLogin with a URL already -> relay that URL
#                            otherwise `tailscale up` once, then relay the URL
#   ensure serve             only when Running and Online, and only when
#                            serve is not already pointed at this port
#   ensure watchdog          leave it when the script on disk matches and
#                            the pid is alive
#
# The watchdog restarts the server when /health fails. It restarts tailscaled
# when Self.Online is false on two passes, and it does not do that while the
# node is waiting for the human to open the login URL.
#
# stdout is status lines plus, when they exist:
#   account=<login name>          tailnet=<tailnet name>
#   RELAY_TO_HUMAN login_url <https://login.tailscale.com/...>
#   RELAY_TO_HUMAN tailnet_url <https://host.tailnet.ts.net>
# Progress goes to stderr. This script never reads credential files.

set -euo pipefail
umask 077

ROOT=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck disable=SC1091
source "$ROOT/scripts/runtime.sh"
# shellcheck disable=SC1091
source "$ROOT/scripts/platform.sh"
# shellcheck disable=SC1091
source "$ROOT/scripts/ensure-running.sh"
# shellcheck disable=SC1091
source "$ROOT/scripts/autostart.sh"
require_python

usage() {
  cat <<'EOF'
usage: scripts/install-server.sh [options]

  --no-autostart    skip boot hook registration
  --no-tunnel       start the server and the watchdog, skip Tailscale
  --tunnel          start Tailscale even when an earlier run saved --no-tunnel
  --hostname NAME   tailnet machine name (default grokagatchi)
  --bind ADDR       loopback address (default 127.0.0.1:8787)
  --state-dir DIR   install state (default ~/.grokagatchi)
  --workspace DIR   WORKSPACE passed to the server (default /workspace)
  --codex-home DIR  CODEX_HOME passed to the server (default ~/.codex)
  --version TAG     release tag to download (default latest)
  --release-base URL
                    https directory URL that contains the release asset
                    and SHA256SUMS. An http URL is refused.
  --update          replace the binaries even when they already run
  --force-reauth    sign in to Tailscale again even when already logged in

A second run with the same options is a no-op when the server is healthy.
--force-reauth is the exception: it asks Tailscale for a new login URL.
EOF
}

BIND="${GROKAGATCHI_BIND:-${BIND:-127.0.0.1:8787}}"
HOSTNAME="${GROKAGATCHI_HOSTNAME:-grokagatchi}"
TUNNEL=1
AUTOSTART=1
UPDATE=0
FORCE_REAUTH=0
VERSION="${GROKAGATCHI_VERSION:-latest}"
RELEASE_BASE="${GROKAGATCHI_RELEASE_BASE:-}"
WORKSPACE="${WORKSPACE:-/workspace}"
CODEX_HOME="${CODEX_HOME:-${HOME}/.codex}"
BIND_SET=0
HOSTNAME_SET=0
TUNNEL_SET=0
CODEX_SET=0
WORKSPACE_SET=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hostname|--bind|--state-dir|--workspace|--codex-home|--version|--release-base)
      [[ -n ${2:-} && $2 != --* && $2 != *[[:cntrl:]]* ]] || die "$1 needs a value" ;;
  esac
  case "$1" in
    --no-autostart) AUTOSTART=0; shift ;;
    --no-tunnel) TUNNEL=0; TUNNEL_SET=1; shift ;;
    --tunnel) TUNNEL=1; TUNNEL_SET=1; shift ;;
    --update) UPDATE=1; shift ;;
    --force-reauth) FORCE_REAUTH=1; shift ;;
    --hostname)
      HOSTNAME=$2
      HOSTNAME_SET=1
      shift 2
      ;;
    --bind)
      BIND=$2
      BIND_SET=1
      shift 2
      ;;
    --state-dir)
      GROKAGATCHI_STATE=$2
      shift 2
      ;;
    --workspace)
      WORKSPACE=$2
      WORKSPACE_SET=1
      shift 2
      ;;
    --codex-home)
      CODEX_HOME=$2
      CODEX_SET=1
      shift 2
      ;;
    --version)
      VERSION=$2
      shift 2
      ;;
    --release-base)
      RELEASE_BASE=$2
      shift 2
      ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[[ $VERSION == latest || $VERSION =~ ^v[A-Za-z0-9._-]+$ ]] || die "version must be latest or a v* tag"
if [[ -n $RELEASE_BASE ]]; then
  python3 - "$RELEASE_BASE" <<'URL'
import re, sys, urllib.parse
url = sys.argv[1]
if url.lower().startswith("http:"):
    sys.exit("refusing http release base; use https://")
try:
    base = urllib.parse.urlsplit(url)
    valid = (base.scheme == "https" and base.hostname and base.port != 0
             and base.username is None and not re.search(r"[\s?#{}\\]", url))
except ValueError:
    valid = False
if not valid:
    sys.exit("release base must be an https directory URL without credentials")
URL
fi
safe_state_path || die "refusing state directory $GROKAGATCHI_STATE"
if [[ -d $GROKAGATCHI_STATE && -n $(ls -A -- "$GROKAGATCHI_STATE") ]]; then
  state_is_ours || die "refusing nonempty state directory without a valid install marker"
fi

want_bind=$BIND
want_host=$HOSTNAME
want_tunnel=$TUNNEL
probe_peer_set=${TS_PROBE_PEER+x}
want_probe_peer=${TS_PROBE_PEER:-}
want_codex=$CODEX_HOME
want_workspace=$WORKSPACE
if [[ -f $(env_file) ]]; then
  load_env || die "could not read $(env_file)"
  if [[ $BIND_SET -eq 1 ]]; then BIND=$want_bind; fi
  if [[ $HOSTNAME_SET -eq 1 ]]; then HOSTNAME=$want_host; fi
  if [[ $TUNNEL_SET -eq 1 ]]; then TUNNEL=$want_tunnel; fi
  if [[ $probe_peer_set == x ]]; then TS_PROBE_PEER=$want_probe_peer; fi
  if [[ $CODEX_SET -eq 1 ]]; then CODEX_HOME=$want_codex; fi
  if [[ $WORKSPACE_SET -eq 1 ]]; then WORKSPACE=$want_workspace; fi
fi

# Official static build. The .sha256 URL is this exact version.
# Assigned after load_env so a saved env file cannot unpin it.
TAILSCALE_VERSION=1.106.4

sanitize_hostname() {
  local cleaned
  cleaned=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-' | sed 's/^-*//; s/-*$//; s/-\{2,\}/-/g')
  cleaned=${cleaned:0:63}
  cleaned=${cleaned%-}
  if [[ -z $cleaned ]]; then
    cleaned=grokagatchi
  fi
  printf '%s' "$cleaned"
}

[[ $TUNNEL == 1 || $FORCE_REAUTH == 0 ]] || die "--force-reauth requires --tunnel"
normalize_bind || die "refusing bind; use 127.0.0.1 with a port from 1 to 65535"
HOSTNAME=$(sanitize_hostname "$HOSTNAME")
detect_platform
require_curl
if [[ $TUNNEL -eq 1 ]]; then
  command -v tar >/dev/null 2>&1 || die "tar is required to unpack tailscale"
fi

runtime_paths
listener=$(check_port) || die "port $BIND is already in use. Leave it, or re-run with --bind 127.0.0.1:<other>."
mkdir -p "${GROKAGATCHI_STATE}/bin" "${GROKAGATCHI_STATE}/run" "${GROKAGATCHI_STATE}/log"
chmod 700 "$GROKAGATCHI_STATE"
exec 9>"${GROKAGATCHI_STATE}/run/lock"
if command -v flock >/dev/null 2>&1; then
  flock -n 9 || die "another install is already running"
fi

release_url() {
  if [[ -n $RELEASE_BASE ]]; then
    printf '%s/%s\n' "${RELEASE_BASE%/}" "$GROK_ASSET"
    return
  fi
  if [[ $VERSION == latest ]]; then
    printf 'https://github.com/JasonGnik/grokagatchi/releases/latest/download/%s\n' "$GROK_ASSET"
  else
    printf 'https://github.com/JasonGnik/grokagatchi/releases/download/%s/%s\n' "$VERSION" "$GROK_ASSET"
  fi
}

release_sums_url() {
  if [[ -n $RELEASE_BASE ]]; then
    printf '%s/SHA256SUMS\n' "${RELEASE_BASE%/}"
    return
  fi
  if [[ $VERSION == latest ]]; then
    printf 'https://github.com/JasonGnik/grokagatchi/releases/latest/download/SHA256SUMS\n'
  else
    printf 'https://github.com/JasonGnik/grokagatchi/releases/download/%s/SHA256SUMS\n' "$VERSION"
  fi
}

curl_https() {
  local dest=$1
  local url=$2
  local max_time=$3
  curl -q -g -fsSL --proto '=https' --proto-redir '=https' \
    --retry 3 --retry-delay 1 --max-time "$max_time" \
    -o "$dest" "$url"
}

file_sha256() {
  local file=$1
  local line
  if command -v sha256sum >/dev/null 2>&1; then
    line=$(sha256sum -- "$file")
  elif command -v shasum >/dev/null 2>&1; then
    line=$(shasum -a 256 -- "$file")
  else
    die "sha256sum is required to verify downloads"
  fi
  printf '%s\n' "$line" | awk 'NR==1 { print tolower($1) }'
}

# Print the lowercase hash for name. A file that is only a 64-hex line is
# accepted when allow_bare is 1, which is the Tailscale .sha256 format.
read_sha256() {
  local sums=$1
  local name=$2
  local allow_bare=$3
  awk -v name="$name" -v bare="$allow_bare" '
    function hex(s) { return length(s) == 64 && tolower(s) ~ /^[0-9a-f]+$/ }
    {
      gsub(/\r/, "")
      if ($0 ~ /^[[:space:]]*(#|$)/) next
      if (NF >= 2 && hex($1)) {
        file = $2
        sub(/^\*/, "", file)
        if (file == name) {
          print tolower($1)
          found = 1
          exit
        }
      } else if (bare == "1" && NF == 1 && hex($1)) {
        print tolower($1)
        found = 1
        exit
      }
    }
    END { if (!found) exit 1 }
  ' "$sums"
}

# Checksum first. Callers chmod and exec only after this returns 0.
sha256_ok() {
  local file=$1
  local sums=$2
  local name=$3
  local allow_bare=$4
  local want got
  want=$(read_sha256 "$sums" "$name" "$allow_bare") || return 1
  [[ $want =~ ^[0-9a-f]{64}$ ]] || return 1
  got=$(file_sha256 "$file") || return 1
  [[ $got == "$want" ]]
}

install_cargo_build() {
  local url=$1
  local built
  if ! command -v cargo >/dev/null 2>&1; then
    die "no release binary at ${url} and cargo is not installed. Install Rust 1.85+ and re-run."
  fi
  (cd "$ROOT" && cargo build --release --locked -p codex-live-server)
  built="${ROOT}/target/release/codex-live-server${GROK_BIN_EXT}"
  [[ -f $built ]] || die "cargo did not produce ${built}"
  cp "$built" "$SERVER_BIN.new"
  mv "$SERVER_BIN.new" "$SERVER_BIN"
  chmod 755 "$SERVER_BIN"
  say "installed cargo build"
}

ensure_binary() {
  if [[ $UPDATE -eq 0 && -x $SERVER_BIN ]] && "$SERVER_BIN" --version >/dev/null 2>&1; then
    say "server binary already installed"
    return 0
  fi
  local url sums_url tmp sums
  url=$(release_url)
  sums_url=$(release_sums_url)
  tmp=$(mktemp "$SERVER_BIN.XXXXXX")
  sums=$(mktemp)
  say "downloading ${url}"
  if ! curl_https "$tmp" "$url" 120; then
    rm -f "$tmp" "$sums"
    say "no release binary at ${url}; building with cargo"
    install_cargo_build "$url"
    return 0
  fi
  say "downloading ${sums_url}"
  if ! curl_https "$sums" "$sums_url" 60; then
    rm -f "$tmp" "$sums"
    die "refusing ${GROK_ASSET}: SHA256SUMS is missing at ${sums_url}"
  fi
  # Check SHA256SUMS before chmod or exec. A bad checksum is a refusal, not a cargo fallback.
  if ! sha256_ok "$tmp" "$sums" "$GROK_ASSET" 0; then
    rm -f "$tmp" "$sums"
    die "checksum mismatch for ${GROK_ASSET}"
  fi
  rm -f "$sums"
  chmod 755 "$tmp"
  if "$tmp" --version >/dev/null 2>&1; then
    mv "$tmp" "$SERVER_BIN"
    chmod 755 "$SERVER_BIN"
    say "installed release binary"
    return 0
  fi
  rm -f "$tmp"
  say "downloaded file did not run; building with cargo"
  install_cargo_build "$url"
}

ensure_server() {
  local pid
  pid=$(read_pid server)
  if [[ -n $listener ]]; then
    if ! pid_is_exe "$listener" "$SERVER_BIN"; then
      die "port ${BIND} is already in use by another process. Leave it, or re-run with --bind 127.0.0.1:<other>."
    fi
    if [[ $listener != "$pid" ]]; then
      health_ok || die "unmanaged listener on $BIND"
      printf '%s\n' "$listener" > "$(pid_file server)"
      say "adopted running server"
      return 0
    fi
    if [[ $UPDATE == 0 ]] && health_ok; then
      say "server already healthy"
      return 0
    fi
  elif health_ok; then
    die "port $BIND is already in use"
  fi
  stop_ours server
  say "starting server on ${BIND}"
  start_server
  if ! wait_health; then
    die "server did not become healthy on ${BIND}"
  fi
}

ensure_tailscale_bins() {
  if [[ $GROK_OS != linux ]]; then
    die "the official Tailscale static build this script installs is Linux-only. Re-run with --no-tunnel here, and run the full install on the Linux computer where the agents run."
  fi
  if [[ $UPDATE -eq 0 && -x $TAILSCALE_BIN && -x $TAILSCALED_BIN ]]; then
    say "tailscale binaries already installed"
    return 0
  fi
  local url sum_url tmp bin daemon tarball
  tarball="tailscale_${TAILSCALE_VERSION}_${GROK_TS_ARCH}.tgz"
  url="https://pkgs.tailscale.com/stable/${tarball}"
  sum_url="https://pkgs.tailscale.com/stable/tailscale_${TAILSCALE_VERSION}_${GROK_TS_ARCH}.tgz.sha256"
  tmp=$(mktemp -d)
  say "downloading ${url}"
  if ! curl_https "${tmp}/tailscale.tgz" "$url" 180; then
    rm -rf "$tmp"
    die "could not download tailscale"
  fi
  if ! curl_https "${tmp}/tailscale.tgz.sha256" "$sum_url" 60; then
    rm -rf "$tmp"
    die "could not download tailscale"
  fi
  if ! sha256_ok "${tmp}/tailscale.tgz" "${tmp}/tailscale.tgz.sha256" "$tarball" 1; then
    rm -rf "$tmp"
    die "checksum mismatch for ${tarball}"
  fi
  tar -xzf "${tmp}/tailscale.tgz" -C "$tmp"
  bin=$(find "$tmp" -type f -name tailscale -print -quit)
  daemon=$(find "$tmp" -type f -name tailscaled -print -quit)
  if [[ -z $bin || -z $daemon ]]; then
    rm -rf "$tmp"
    die "tailscale tarball did not contain the binaries"
  fi
  stop_ours tailscaled
  cp "$bin" "$TAILSCALE_BIN"
  cp "$daemon" "$TAILSCALED_BIN"
  chmod 755 "$TAILSCALE_BIN" "$TAILSCALED_BIN"
  rm -rf "$tmp"
  say "installed tailscale static binaries"
}

wait_tailscale() {
  local i
  for ((i = 0; i < 40; i++)); do
    if read_tailscale; then
      return 0
    fi
    sleep 0.25
  done
  return 1
}

ensure_tailscaled() {
  local pid
  pid=$(read_pid tailscaled)
  if pid_alive "$pid" && pid_is_exe "$pid" "$TAILSCALED_BIN" && read_tailscale; then
    tighten_tailscale_socket
    say "tailscaled already running"
    return 0
  fi
  if pid_alive "$pid"; then
    say "restarting tailscaled that is not answering"
    stop_ours tailscaled
  fi
  say "starting tailscaled (userspace)"
  start_tailscaled
  wait_tailscale || die "tailscaled did not open its socket"
  tighten_tailscale_socket
}

login_url_from_file() {
  local file=$1
  local found
  found=$(grep -oE 'https://login\.tailscale\.com/a/[A-Za-z0-9_-]+' "$file" || true)
  printf '%s' "${found%%$'\n'*}"
}

tailscale_up() {
  local up_log extra=()
  if [[ $FORCE_REAUTH -eq 1 ]]; then
    extra+=(--force-reauth)
  fi
  up_log=$(mktemp)
  if command -v timeout >/dev/null 2>&1; then
    timeout 20 "$TAILSCALE_BIN" --socket="$TS_SOCKET" up \
      --hostname="$HOSTNAME" \
      --timeout=15s \
      --accept-dns=false \
      "${extra[@]}" >"$up_log" 2>&1 || true
  else
    "$TAILSCALE_BIN" --socket="$TS_SOCKET" up \
      --hostname="$HOSTNAME" \
      --timeout=15s \
      --accept-dns=false \
      "${extra[@]}" >"$up_log" 2>&1 || true
  fi
  if ! read_tailscale; then
    rm -f "$up_log"
    die "tailscaled stopped during login"
  fi
  if [[ -z $TS_AUTH ]]; then
    TS_AUTH=$(login_url_from_file "$up_log")
  fi
  rm -f "$up_log"
  if [[ $TS_BACKEND != Running && -z $TS_AUTH ]]; then
    die "tailscale did not offer a login URL"
  fi
}

ensure_login_and_serve() {
  read_tailscale || die "tailscaled is not answering"
  if [[ $FORCE_REAUTH -eq 1 ]]; then
    say "forcing a new tailscale login"
    tailscale_up
  elif [[ $TS_BACKEND == Running ]]; then
    say "tailscale is logged in"
  elif [[ $TS_BACKEND == NeedsLogin || $TS_BACKEND == NeedsMachineAuth ]] && [[ -n $TS_AUTH ]]; then
    say "tailscale is waiting for the one-time login"
  else
    say "starting tailscale login"
    tailscale_up
  fi
  if [[ $TS_BACKEND == Running && $TS_ONLINE == true ]]; then
    if apply_serve "$SERVE_TARGET"; then
      say "tailnet serve points at ${SERVE_TARGET}"
    else
      say "tailscale serve did not stick yet; run this script again after the tailnet finishes signing in"
    fi
  fi
}

# Keep the parent install lock while fd 9 in this subshell guards starts.
ensure_watchdog() (
  lock_watchdog || die "could not lock watchdog"
  local dest_rt dest_wd pid changed=0
  dest_rt="${GROKAGATCHI_STATE}/lib/runtime.sh"
  dest_wd="${GROKAGATCHI_STATE}/lib/watchdog.sh"
  if [[ ! -f $dest_rt || ! -f $dest_wd ]] \
    || ! cmp -s "$ROOT/scripts/runtime.sh" "$dest_rt" \
    || ! cmp -s "$ROOT/scripts/watchdog.sh" "$dest_wd"; then
    changed=1
  fi
  copy_if_changed "$ROOT/scripts/runtime.sh" "$dest_rt"
  copy_if_changed "$ROOT/scripts/watchdog.sh" "$dest_wd"
  if find_watchdog && [[ $changed -eq 0 ]]; then
    say "watchdog already running"
    return 0
  fi
  stop_watchdog
  say "starting watchdog"
  start_watchdog || die "watchdog did not start"
  sleep 0.2
  pid=$(read_pid watchdog)
  pid_alive "$pid" || die "watchdog exited immediately"
)

write_env_if_changed
write_install_marker
ensure_binary
ensure_server
if [[ $TUNNEL -eq 1 ]]; then
  ensure_tailscale_bins
  ensure_tailscaled
  ensure_login_and_serve
else
  stop_ours tailscaled
  if [[ $TUNNEL_SET -eq 0 ]]; then
    say "tunnel skipped; pass --tunnel to start Tailscale on a later run"
  else
    say "tunnel skipped"
  fi
fi
ensure_watchdog
print_status
if [[ $AUTOSTART == 1 ]]; then
  copy_if_changed "$ROOT/scripts/ensure-running.sh" "$GROKAGATCHI_STATE/lib/ensure-running.sh"
  register_autostart
fi
