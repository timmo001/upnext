#!/usr/bin/env bash
# The development panel's stand-in for omarchy-plugin/service.sh, which starts
# and stops the Pitchfork daemon and leaves the installed service alone.

set -euo pipefail

repo_dir="$(realpath "$(dirname "${BASH_SOURCE[0]}")/../..")"

case "${1:-}" in
  status)
    active=inactive
    socket=false
    if [[ -S "${2:?}" ]]; then
      active=active
      socket=true
    fi
    printf '{"active":"%s","sub":"","masked":false,"login":false,"socket":%s}\n' \
      "$active" "$socket"
    ;;
  start) mise -C "$repo_dir" run serve:daemon ;;
  stop) mise -C "$repo_dir" run serve:daemon:stop ;;
  *)
    echo "Start at login belongs to the installed service" >&2
    exit 1
    ;;
esac
