#!/usr/bin/env bash
# Read-only status of the installed server and its tailnet serve.
# Prints the same lines as a finished install-server.sh, including
# account= and tailnet= (the login name and tailnet name, never keys)
# and RELAY_TO_HUMAN when a login URL or a tailnet URL is available.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC1091
source "$ROOT/runtime.sh"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --state-dir)
      [[ $# -ge 2 ]] || die "--state-dir needs a directory"
      export GROKAGATCHI_STATE=$2
      shift 2
      ;;
    -h|--help)
      printf 'usage: scripts/status.sh [--state-dir DIR]\n'
      exit 0
      ;;
    *) die "unknown argument: $1" ;;
  esac
done

require_curl
require_python
if ! load_env; then
  printf 'health=down\n'
  printf 'tunnel=missing\n'
  exit 1
fi
print_status
