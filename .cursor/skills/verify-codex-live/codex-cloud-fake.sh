#!/bin/sh
# Prints the committed Codex cloud fixture. Any other arguments fail closed.
if [ "$1" = "cloud" ] && [ "$2" = "list" ] && [ "$3" = "--json" ]; then
  cat "${CODEX_CLOUD_FIXTURE:?}"
  exit 0
fi
echo "codex cloud fake: unexpected arguments" >&2
exit 2
