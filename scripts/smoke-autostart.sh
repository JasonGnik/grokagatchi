#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} != --isolated ]]; then
  exec env -i PATH=/usr/bin:/bin GROKAGATCHI_PREBUILT="${GROKAGATCHI_PREBUILT:-}" bash "$0" --isolated
fi
ROOT=$(cd "$(dirname "$0")" && pwd)
HOME=$(mktemp -d)
export HOME
trap 'rm -rf -- "$HOME"' EXIT
export TMPDIR="$HOME" WORKSPACE="$HOME/workspace" PROC_ROOT="$HOME/proc" CODEX_CLOUD=off
export WATCH_INTERVAL=2 PATH="$HOME/tools:$PATH"
state="$HOME/custom state"
GROKAGATCHI_STATE=$state
mkdir -p "$WORKSPACE" "$PROC_ROOT/1" "$HOME/tools" "$state"/{lib,bin,run,log} "$HOME/.config/autostart"
# shellcheck disable=SC1091
source "$ROOT/runtime.sh"
# shellcheck disable=SC1091
source "$ROOT/autostart.sh"
# shellcheck disable=SC1091
source "$ROOT/ensure-running.sh"

BIND=127.0.0.1:12345
if [[ -n $GROKAGATCHI_PREBUILT ]]; then
  BIND=$(python3 -c 'import socket
s=socket.socket()
s.bind(("127.0.0.1", 0))
print("127.0.0.1:%d" % s.getsockname()[1])')
fi
HOSTNAME=smoke TUNNEL=0 CODEX_HOME=$HOME/.codex
normalize_bind
runtime_paths
hook_paths
watchdog=$state/lib/watchdog.sh
enabled=${unit%/*}/default.target.wants/${unit##*/}

stop_stack() {
  find_watchdog && stop_watchdog
  stop_ours server
  stop_ours tailscaled
}
cleanup() {
  stop_stack
  rm -rf -- "$HOME"
}
trap cleanup EXIT

cat > "$HOME/tools/systemctl" <<'SH'
#!/bin/bash
set -eu
[[ $1 == --user ]]
dir=$HOME/.config/systemd/user
case $2 in
  show-environment|daemon-reload|disable) ;;
  enable)
    mkdir -p "$dir/default.target.wants"
    ln -sf "$dir/$3" "$dir/default.target.wants/$3" ;;
  *) exit 1 ;;
esac
SH
cat > "$HOME/tools/crontab" <<'SH'
#!/bin/bash
case $1 in
  -l) cat "$HOME/table" ;;
  -) cat > "$HOME/table" ;;
  *) exit 1 ;;
esac
SH
cat > "$HOME/tools/launchctl" <<'SH'
#!/bin/bash
case $1 in
  list) test -f "$HOME/loaded" ;;
  load) touch "$HOME/loaded" ;;
  unload) rm "$HOME/loaded" ;;
esac
SH
chmod +x "$HOME/tools/"*
printf '@reboot /bin/true\n# keep this line\n' > "$HOME/original"
cp "$HOME/original" "$HOME/table"
other=$HOME/.config/autostart/other.desktop
echo keep > "$other"

cp "$ROOT"/{runtime,watchdog,ensure-running}.sh "$state/lib/"
"$starter"
[[ ! -e $state/run/watchdog.pid ]]
write_install_marker
write_env_if_changed
if [[ -n $GROKAGATCHI_PREBUILT ]]; then
  export WATCH_INTERVAL=0.4
  install -m755 "$GROKAGATCHI_PREBUILT" "$SERVER_BIN"
  rm "$starter"
  installer=(bash "$ROOT/install-server.sh" --state-dir "$state" --no-tunnel)
  "${installer[@]}" --no-autostart
  [[ ! -e $unit && ! -e $desktop ]]
  original=$(read_pid watchdog)
  "${installer[@]}"
  "${installer[@]}"
  "$starter"
  [[ -n $original && $(read_pid watchdog) == "$original" ]]
  stop_stack
else
  GROK_OS=linux
  register_autostart
  register_autostart
fi
GROK_OS=darwin
register_autostart
register_autostart
[[ -f $HOME/loaded && -f $plist && -L $enabled ]]
python3 - "$plist" "$starter" <<'PY'
import plistlib, sys
with open(sys.argv[1], 'rb') as f:
    job=plistlib.load(f)
assert job['RunAtLoad'] and job['ProgramArguments']==[sys.argv[2]]
PY
grep -Fxq 'Type=oneshot' "$unit"
grep -Fxq 'RemainAfterExit=yes' "$unit"
grep -Fxq "Exec=\"$starter\"" "$desktop"
[[ $(grep -Fc "@reboot '$starter' # grokagatchi-server" "$HOME/table") == 1 ]]
hook=$(sed -n 's/^ExecStart="\(.*\)"$/\1/p' "$unit")
[[ $hook == "$starter" ]]
echo 'smoke: systemd, XDG, cron and LaunchAgent registration passed'

parallel_start() {
  local jobs=() i
  for i in {1..5}; do "$starter" & jobs+=("$!"); done
  for i in "${jobs[@]}"; do wait "$i"; done
}

assert_one() {
  python3 - "$watchdog" "$(read_pid watchdog)" <<'PY'
import glob, os, sys, time
expected = [b'bash', os.fsencode(sys.argv[1]), b'']
# Bash briefly forks subshells with identical argv during a health check.
for _ in range(30):
    found = []
    for path in glob.glob('/proc/[0-9]*/cmdline'):
        try:
            with open(path, 'rb') as f:
                if f.read().split(b'\0') == expected:
                    found.append(path.split('/')[2])
        except OSError:
            pass
    if found == [sys.argv[2]]:
        break
    time.sleep(.03)
else:
    sys.exit(f'unexpected watchdog PIDs {found}, recorded {sys.argv[2]}')
PY
  [[ $(grep -Ec '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}[+-][0-9]{4} watchdog: ensure-running started the watchdog$' "$state/log/watchdog.log") == "$1" ]]
}

cd "$HOME"
parallel_start
assert_one 1
first=$(read_pid watchdog)
if [[ -n $GROKAGATCHI_PREBUILT ]]; then
  wait_health
  managed_pid server "$(read_pid server)"
  echo 'smoke: watchdog started the real server and /health passed'
else
  echo 'smoke: no prebuilt supplied, checking watchdog processes only'
fi
"$starter"
rm "$state/run/watchdog.pid"
parallel_start
assert_one 1
[[ $(read_pid watchdog) == "$first" ]]
echo 'smoke: parallel cold starts and live watchdog adoption passed'

stop_stack
printf '99999999\n' > "$state/run/watchdog.pid"
"$hook"
assert_one 2
[[ $(read_pid watchdog) != "$first" ]]
echo 'smoke: reboot with stale PID via systemd ExecStart passed'

stop_stack
(
  cd "$state"
  exec bash lib/watchdog.sh
) >> "$state/log/watchdog.log" 2>&1 &
manual=$!
sleep 0.1
"$starter"
[[ $(read_pid watchdog) == "$manual" ]]
stop_stack
wait "$manual" || true
echo 'smoke: relative watchdog path recognized'

# Force the mkdir branch and simulate a lock left by a power failure.
mkdir "$HOME/minimal" "$state/run/ensure.lock.d"
for tool in bash dirname readlink grep cmp cat mkdir rmdir python3 sleep date setsid; do
  ln -s "$(command -v "$tool")" "$HOME/minimal/$tool"
done
PATH=$HOME/minimal parallel_start
assert_one 3
[[ ! -d $state/run/ensure.lock.d ]]
echo 'smoke: concurrent mkdir fallback passed'

bash "$ROOT/uninstall.sh" --state-dir "$state"
bash "$ROOT/uninstall.sh" --state-dir "$state"
[[ ! -e $state && ! -e $unit && ! -L $enabled && ! -e $desktop && ! -e $plist && ! -e $HOME/loaded ]]
cmp "$HOME/original" "$HOME/table"
grep -Fxq keep "$other"
echo 'smoke: repeated uninstall preserved unrelated cron and desktop entries'
