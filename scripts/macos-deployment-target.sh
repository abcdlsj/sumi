#!/usr/bin/env bash
# Prints the macOS deployment target that this repo's Go toolchain actually stamps
# into binaries, for one GOARCH. On the packaging path this is the only source of the
# number: the cgo link flags, the bundle's LSMinimumSystemVersion, the Mach-O minos
# assertion and the update manifest's min_os all read it from here.
#
# (desktop/Info.plist keeps a fallback LSMinimumSystemVersion for builds that bypass
# this path -- plain `wails build`, ad-hoc local runs. That copy is deliberate and is
# overwritten with this value on every packaged bundle.)
#
# Why not just hardcode "13.0": the value belongs to Go, not to us. It is
# `macOS = macVersionFlag{13, 0, 0}` in $(go env GOROOT)/src/cmd/link/internal/ld/macho.go,
# bumped across Go releases. Hardcoding it here would let a future Go (say 14.0)
# silently ship a bundle that claims 13.0 while the runtime needs 14.0 -- and the
# release assertion, also hardcoded to 13.0, would stay green. So we ask Go.
#
# A pure-Go build is the probe: with CGO_ENABLED=0 there is no external linker to
# override the load command, so the minos we read is exactly Go's own default.
# (cgo builds downgrade it to whatever the #cgo directives / external linker say,
# which is the bug PR #13 fixed by passing -mmacosx-version-min explicitly.)
#
# usage: macos-deployment-target.sh [--goarch arm64|amd64]
# stdout: the version, e.g. "13.0"  (nothing else)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
goarch="$(go env GOARCH)"

while [ $# -gt 0 ]; do
  case "$1" in
    --goarch) goarch="$2"; shift 2 ;;
    -h|--help) echo "usage: $0 [--goarch arm64|amd64]" >&2; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

case "$goarch" in
  arm64|amd64) ;;
  *) echo "unsupported goarch: $goarch" >&2; exit 2 ;;
esac

probe_dir="$(mktemp -d)"
trap 'rm -rf "$probe_dir"' EXIT
probe="$probe_dir/probe"

# /bin/echo keeps this independent of whatever `go build` prints on stdout.
if ! ( cd "$root" && env CGO_ENABLED=0 GOOS=darwin GOARCH="$goarch" \
       go build -trimpath -o "$probe" ./cmd/sumi ) >/dev/null; then
  echo "failed to build the pure-Go probe for darwin/$goarch" >&2
  exit 1
fi

build="$(xcrun vtool -show-build "$probe")"
target="$(printf '%s\n' "$build" | awk '/^ *minos /{print $2; exit}')"
if [ -z "$target" ]; then
  # Only pre-macOS-11 linkers emit the legacy command; say so instead of a blank.
  legacy="$(printf '%s\n' "$build" | awk '/LC_VERSION_MIN_MACOSX/{f=1; next} f && /^ *version /{print $2; exit}')"
  echo "probe reports the legacy LC_VERSION_MIN_MACOSX ${legacy:-unknown}, not a minos" >&2
  echo "refusing to derive a deployment target: the probe must report LC_BUILD_VERSION minos" >&2
  exit 1
fi

printf '%s\n' "$target"
