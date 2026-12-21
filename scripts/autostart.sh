# shellcheck shell=bash
# Sourced after runtime.sh. Use one per-user hook name and identify its
# installation so removing an old state directory leaves a newer one alone.
hook_paths() {
  starter=$GROKAGATCHI_STATE/lib/ensure-running.sh
  unit=$HOME/.config/systemd/user/grokagatchi-server.service
  desktop=$HOME/.config/autostart/grokagatchi-server.desktop
  label=org.grokagatchi.server
  plist=$HOME/Library/LaunchAgents/$label.plist
}

write_hook() {
  local file=$1 tmp
  mkdir -p "${file%/*}" || return 1
  tmp=$(mktemp "$file.XXXXXX") || return 1
  if [[ ! -d $file ]] && cat > "$tmp" && [[ -s $tmp ]]; then
    if [[ -f $file && ! -L $file ]] && cmp -s "$tmp" "$file"; then
      rm -f "$tmp"
      return 0
    fi
    mv -f "$tmp" "$file" && return 0
  fi
  rm -f "$tmp"
  return 1
}

update_cron() (
  local tmp line quoted
  tmp=$(mktemp -d) || return 1
  trap 'rm -rf -- "$tmp"' EXIT
  if ! LC_ALL=C crontab -l > "$tmp/old" 2>"$tmp/error"; then
    # Don't overwrite a table that we couldn't read.
    [[ ! -s $tmp/old ]] && { [[ ! -s $tmp/error ]] || grep -qi 'no crontab' "$tmp/error"; } || return 1
  fi
  quoted=${starter//\'/\'\\\'\'}
  quoted=${quoted//%/\\%}
  line="@reboot '$quoted' # grokagatchi-server"
  if [[ $1 == add ]]; then
    grep -Fxq -- "$line" "$tmp/old" && return 0
    awk '{print}' "$tmp/old" > "$tmp/new" || return 1
    printf '%s\n' "$line" >> "$tmp/new" || return 1
  else
    grep -Fxq -- "$line" "$tmp/old" || return 0
    grep -Fxv -- "$line" "$tmp/old" > "$tmp/new" || [[ $? == 1 ]] || return 1
  fi
  crontab - < "$tmp/new"
)

register_autostart() {
  local registered="" cmd
  hook_paths
  if [[ $GROK_OS == linux ]]; then
    if systemctl --user show-environment >/dev/null 2>&1; then
      cmd=${starter//\\/\\\\}
      cmd=${cmd//\"/\\\"}
      cmd=${cmd//%/%%}
      if write_hook "$unit" <<EOF_UNIT
# $starter
[Unit]
Description=Start the Grokagatchi server watchdog

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart="$cmd"

[Install]
WantedBy=default.target
EOF_UNIT
      then
        systemctl --user daemon-reload || say "autostart: systemd reload failed"
        if systemctl --user enable "${unit##*/}"; then
          registered+=" systemd"
        else
          say "autostart: systemd enable failed"
        fi
      fi
    fi
    # Desktop entries unescape backslashes once before parsing Exec.
    cmd=${starter//\\/\\\\\\\\}
    cmd=${cmd//\"/\\\\\"}
    cmd=${cmd//\$/\\\\\$}
    cmd=${cmd//\`/\\\\\`}
    cmd=${cmd//%/%%}
    if write_hook "$desktop" <<EOF_DESKTOP
# $starter
[Desktop Entry]
Type=Application
Name=Grokagatchi Server
Exec="$cmd"
EOF_DESKTOP
    then
      registered+=" XDG"
    fi
  elif [[ $GROK_OS == darwin ]]; then
    if python3 - "$label" "$starter" <<'PY' | write_hook "$plist"
import plistlib, sys
plistlib.dump(dict(Label=sys.argv[1], ProgramArguments=[sys.argv[2]],
                   RunAtLoad=True, AbandonProcessGroup=True), sys.stdout.buffer)
PY
    then
      registered+=" LaunchAgent"
      if command -v launchctl >/dev/null; then
        launchctl list "$label" >/dev/null 2>&1 || launchctl load "$plist" || say "autostart: launchctl load failed"
      fi
    fi
  fi
  if command -v crontab >/dev/null; then
    if update_cron add; then registered+=" cron"; else say "autostart: crontab update failed"; fi
  fi
  say "autostart:${registered:- none available}"
}

remove_autostart() {
  hook_paths
  if [[ -f $unit ]] && grep -Fxq -- "# $starter" "$unit"; then
    systemctl --user disable "${unit##*/}" >/dev/null 2>&1 || true
    rm -f -- "${unit%/*}/default.target.wants/${unit##*/}" "$unit"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  if [[ -f $desktop ]] && grep -Fxq -- "# $starter" "$desktop"; then
    rm -f -- "$desktop"
  fi
  if [[ -f $plist ]] && python3 - "$plist" "$starter" <<'PY'
import plistlib, sys
with open(sys.argv[1], 'rb') as f:
    sys.exit(plistlib.load(f).get('ProgramArguments') != [sys.argv[2]])
PY
  then
    launchctl unload "$plist" >/dev/null 2>&1 || true
    rm -f -- "$plist"
  fi
  if command -v crontab >/dev/null; then
    update_cron remove || say "autostart: could not remove cron hook"
  fi
}
