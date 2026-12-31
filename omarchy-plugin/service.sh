#!/usr/bin/env bash
# Reads and changes the Up Next user service for the panel, which has to work
# while the daemon is stopped.
#
# Usage: service.sh status [socket] | start | stop | login-on | login-off

set -euo pipefail

unit="${UPNEXT_UNIT:-upnext.service}"
target="${UPNEXT_TARGET:-graphical-session.target}"
config="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
# A link to /dev/null here masks only the target's dependency on the unit, so
# it still starts by hand. It wins over the package's link in /etc.
login_off="$config/$target.wants/$unit"

property() {
  systemctl --user show "$1" --property="$2" --value
}

unmask_unit() {
  [[ "$(property "$unit" LoadState)" == masked ]] || return 0
  systemctl --user unmask "$unit"
  systemctl --user unmask --runtime "$unit"
}

switch_login_off() {
  mkdir -p "$(dirname "$login_off")"
  ln -sfn /dev/null "$login_off"
  # Older releases were wanted by default.target.
  rm -f "$config/default.target.wants/$unit"
  systemctl --user daemon-reload
}

case "${1:-}" in
  status)
    # The daemon can also be run by hand, which only its socket shows.
    socket="${2:-${UPNEXT_SOCK:-${XDG_RUNTIME_DIR:-}/upnext/upnext.sock}}"
    declare -A state=()
    while IFS='=' read -r key value; do
      state[$key]="$value"
    done < <(systemctl --user show "$unit" --property=LoadState,ActiveState,SubState)
    masked=false
    [[ "${state[LoadState]-}" != masked ]] || masked=true
    login=false
    if [[ "$masked" == false && " $(property "$target" Wants) " == *" $unit "* ]]; then
      login=true
    fi
    listening=false
    [[ ! -S "$socket" ]] || listening=true
    printf '{"active":"%s","sub":"%s","masked":%s,"login":%s,"socket":%s}\n' \
      "${state[ActiveState]-}" "${state[SubState]-}" \
      "$masked" "$login" "$listening"
    ;;
  start)
    # A masked unit doesn't start at login. Removing the mask to start it now
    # mustn't change that.
    [[ "$(property "$unit" LoadState)" != masked ]] || switch_login_off
    unmask_unit
    systemctl --user reset-failed "$unit" 2>/dev/null || true
    # Returns once the start is queued, so the panel can follow it.
    systemctl --user start --no-block "$unit"
    ;;
  stop)
    systemctl --user stop "$unit"
    ;;
  login-on)
    unmask_unit
    if [[ "$(readlink "$login_off" || true)" == /dev/null ]]; then
      rm "$login_off"
    fi
    systemctl --user enable "$unit"
    systemctl --user daemon-reload
    ;;
  login-off)
    switch_login_off
    ;;
  *)
    echo "usage: ${0##*/} status [socket] | start | stop | login-on | login-off" >&2
    exit 2
    ;;
esac
