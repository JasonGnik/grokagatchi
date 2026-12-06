# shellcheck shell=bash
# The only OS and CPU detection in the setup scripts.
# Call detect_platform. Everything else reads the variables below.
#
#   GROK_OS       linux | darwin | windows
#   GROK_ARCH     x86_64 | aarch64
#   GROK_TARGET   rustc target triple (the release asset's suffix)
#   GROK_BIN_EXT  empty, or .exe
#   GROK_TS_ARCH  amd64 | arm64  (official Tailscale static tarball)
#   GROK_ASSET    codex-live-server-<target>[.exe]

if ! declare -F die >/dev/null 2>&1; then
  die() {
    printf 'install: %s\n' "$*" >&2
    exit 1
  }
fi

detect_platform() {
  local os arch
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Linux) GROK_OS=linux ;;
    Darwin) GROK_OS=darwin ;;
    MINGW*|MSYS*|CYGWIN*) GROK_OS=windows ;;
    *)
      die "unsupported operating system: ${os}"
      ;;
  esac
  case "$arch" in
    x86_64|amd64) GROK_ARCH=x86_64 ;;
    aarch64|arm64) GROK_ARCH=aarch64 ;;
    *)
      die "unsupported CPU: ${arch}"
      ;;
  esac
  case "$GROK_OS" in
    linux) GROK_TARGET="${GROK_ARCH}-unknown-linux-gnu" ;;
    darwin) GROK_TARGET="${GROK_ARCH}-apple-darwin" ;;
    windows) GROK_TARGET="${GROK_ARCH}-pc-windows-msvc" ;;
  esac
  if [[ $GROK_OS == windows ]]; then
    GROK_BIN_EXT=.exe
  else
    GROK_BIN_EXT=
  fi
  # shellcheck disable=SC2034
  case "$GROK_ARCH" in
    x86_64) GROK_TS_ARCH=amd64 ;;
    aarch64) GROK_TS_ARCH=arm64 ;;
  esac
  # Callers of detect_platform read these. They are the platform API.
  # shellcheck disable=SC2034
  GROK_ASSET="codex-live-server-${GROK_TARGET}${GROK_BIN_EXT}"
}
