set -e
BIN=$(command -v sumi 2>/dev/null || true)
if [ -z "$BIN" ] && [ -x "$HOME/.sumi/bin/sumi" ]; then BIN="$HOME/.sumi/bin/sumi"; fi
if [ -z "$BIN" ]; then
  fail() { echo "${ERR_PREFIX}$1" >&2; exit 1; }
  [ "$3" != 0 ] || fail "Sumi is not installed on this computer."
  case $(uname -s) in
    Darwin) OS=apple-darwin ;;
    Linux) OS=unknown-linux-gnu ;;
    *) fail "Unsupported operating system." ;;
  esac
  case $(uname -m) in
    arm64|aarch64) ARCH=aarch64 ;;
    x86_64|amd64) ARCH=x86_64 ;;
    *) fail "Unsupported processor architecture." ;;
  esac
  RELEASES=https://github.com/abcdlsj/sumi/releases
  version() {
    JSON=$(curl -fsSL --connect-timeout 8 --max-time 15 "$1") || return 1
    V=$(printf '%s\n' "$JSON" | sed -nE 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"v?([0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.]+)?)".*/\1/p' | head -n 1)
    [ -n "$V" ] || return 1
    printf '%s' "$V"
  }
  VER=$(version "$RELEASES/latest/download/latest.json" version) ||
    VER=$(version https://api.github.com/repos/abcdlsj/sumi/releases/latest tag_name) ||
    fail "Could not get the latest Sumi version. Check access to GitHub and retry."
  DIR="$HOME/.sumi/releases/v$VER"
  mkdir -p "$DIR" "$HOME/.sumi/bin"
  TMP=$(mktemp "$DIR/sumi.XXXXXX")
  trap 'rm -f "$TMP"' EXIT
  if ! curl -fsSL --connect-timeout 8 --speed-limit 1 --speed-time 30 "$RELEASES/download/v$VER/sumi-$VER-$ARCH-$OS" -o "$TMP" || [ ! -s "$TMP" ]; then
    fail "Could not download Sumi $VER for $ARCH-$OS. Check access to GitHub and retry."
  fi
  chmod 0755 "$TMP"
  mv -f "$TMP" "$DIR/sumi"
  trap - EXIT
  BIN="$HOME/.sumi/bin/sumi"
  ln -sfn "$DIR/sumi" "$BIN"
  INSTALLED=1
fi
