#!/usr/bin/env bash
# Packages the Wails desktop shell into a Sumi.app bundle for one architecture.
# Kept as a script so local builds and CI produce byte-identical bundles.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
version=""
goarch="$(go env GOARCH)"
out="$root/bin/Sumi.app"
zip=""

usage() {
  echo "usage: $0 --version <semver> [--goarch arm64|amd64] [--out <path>/Sumi.app] [--zip <path>.zip]" >&2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="$2"; shift 2 ;;
    --goarch) goarch="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --zip) zip="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; exit 2 ;;
  esac
done

if [ -z "$version" ]; then
  usage
  exit 2
fi

# The macOS deployment target belongs to Go, not to us: the linker stamps pure-Go
# objects with macOS = macVersionFlag{13, 0, 0} (cmd/link/internal/ld/macho.go), and
# the Go runtime requires that version or newer. Ask the toolchain instead of
# hardcoding it -- see scripts/macos-deployment-target.sh for why that matters.
#
# The Wails cgo files we link carry `-mmacosx-version-min=10.13` in their own cgo
# directives, so a plain cgo link emits an LC_BUILD_VERSION *downgraded* to whatever
# the external linker defaults to (11.0 arm64 / legacy LC_VERSION_MIN_MACOSX 10.13
# amd64). That lies about the real requirement. Pass the target explicitly so the
# load command, Info.plist's LSMinimumSystemVersion and the manifest's min_os agree.
case "$goarch" in
  arm64) cc=""; arch_flags="" ;;
  # Go cross-compiles darwin/amd64 from an arm64 runner by targeting the host SDK with -arch.
  amd64) cc="clang -arch x86_64"; arch_flags=" -arch x86_64" ;;
  *) echo "unsupported goarch: $goarch" >&2; exit 2 ;;
esac

minimum_macos="$("$root/scripts/macos-deployment-target.sh" --goarch "$goarch")"
case "$minimum_macos" in
  [0-9]*.[0-9]*) ;;
  *) echo "derived an unusable macOS deployment target: '$minimum_macos'" >&2; exit 1 ;;
esac

binary="$root/bin/sumi-desktop-$goarch"
ldflags="-X github.com/abcdlsj/sumi/internal/version.Version=$version"

echo "building desktop shell (goarch=$goarch version=$version)" >&2
(
  cd "$root/desktop"
  # shellcheck disable=SC2086
  env GOARCH="$goarch" CGO_ENABLED=1 ${cc:+CC="$cc"} \
    CGO_CFLAGS="${arch_flags# } -mmacosx-version-min=$minimum_macos" \
    CGO_LDFLAGS="${arch_flags# } -mmacosx-version-min=$minimum_macos -framework UniformTypeIdentifiers" \
    go build -tags production -trimpath -ldflags "$ldflags" -o "$binary" .
)

staging="$out.staging"
rm -rf "$staging"
mkdir -p "$staging/Contents/MacOS" "$staging/Contents/Resources"
cp "$binary" "$staging/Contents/MacOS/Sumi"

# Meeting recorder helper (Swift; needs Apple Silicon + macOS 14.2). Only the arm64 slice
# ships it; the desktop shell reports meeting recording as unavailable when it is absent.
# SUMI_SKIP_LISTEN=1 skips it for quick local shell builds.
if [ "$goarch" = "arm64" ] && [ -z "${SUMI_SKIP_LISTEN:-}" ]; then
  echo "building meeting recorder helper (sumi-listen)" >&2
  listen_bin="$(cd "$root/desktop/listen" && swift build -c release --arch arm64 --show-bin-path)/sumi-listen"
  (cd "$root/desktop/listen" && swift build -c release --arch arm64 >&2)
  cp "$listen_bin" "$staging/Contents/MacOS/sumi-listen"
fi
cp "$root/desktop/Info.plist" "$staging/Contents/Info.plist"
plutil -replace CFBundleVersion -string "$version" "$staging/Contents/Info.plist"
plutil -replace CFBundleShortVersionString -string "$version" "$staging/Contents/Info.plist"
# Same treatment for the deployment target: the template in desktop/Info.plist keeps
# a fallback value (LaunchServices reads a *missing* LSMinimumSystemVersion as "no
# restriction", so it must never be absent), but every bundle we ship gets the value
# the toolchain actually stamped into the binary.
plist_minos="$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "$staging/Contents/Info.plist" 2>/dev/null || true)"
if [ "$plist_minos" != "$minimum_macos" ]; then
  echo "desktop/Info.plist says LSMinimumSystemVersion='${plist_minos:-<absent>}', Go stamps '$minimum_macos'; using the toolchain value" >&2
  plutil -replace LSMinimumSystemVersion -string "$minimum_macos" "$staging/Contents/Info.plist"
fi
cp "$root/desktop/AppIcon.icns" "$staging/Contents/Resources/AppIcon.icns"
# Signing identity precedence:
#   1. Explicit APPLE_SIGNING_IDENTITY ("-" forces ad-hoc signing).
#   2. Non-CI local builds auto-detect "abcdlsj Local Dev" in login.keychain-db
#      so macOS TCC permissions persist across rebuilds and in-app updates.
#   3. Fallback to ad-hoc signing ("-").
keychain="${HOME}/Library/Keychains/login.keychain-db"
sign_id="${APPLE_SIGNING_IDENTITY:-}"
sign_args=(--force --deep)

if [ -z "$sign_id" ] && [ -z "${CI:-}" ] && [ -f "$keychain" ]; then
  if /usr/bin/security find-identity -v -p codesigning "$keychain" 2>/dev/null | grep -Fq '"abcdlsj Local Dev"'; then
    sign_id="abcdlsj Local Dev"
  fi
fi

if [ -n "$sign_id" ] && [ "$sign_id" != "-" ]; then
  if [ -f "$keychain" ] && /usr/bin/security find-identity -v -p codesigning "$keychain" 2>/dev/null | grep -Fq "\"${sign_id}\""; then
    sign_args+=(--keychain "$keychain")
  fi
  echo "signing bundle with identity: $sign_id" >&2
  /usr/bin/codesign "${sign_args[@]}" --sign "$sign_id" "$staging"
else
  echo "signing bundle with ad-hoc identity (-)" >&2
  /usr/bin/codesign "${sign_args[@]}" --sign - "$staging"
fi

rm -rf "$out"
mv "$staging" "$out"

if [ -n "$zip" ]; then
  mkdir -p "$(dirname "$zip")"
  rm -f "$zip"
  # ditto preserves resources and the signature; zip(1) would drop both.
  ditto -c -k --sequesterRsrc --keepParent "$out" "$zip"
  echo "packaged: $zip" >&2
fi

# Let CI carry the value into the update manifest instead of hardcoding it there.
# The caller may package more than one architecture, so only record the value once and
# refuse to silently overwrite it: two slices disagreeing about their deployment target
# is a real bug, not something the last writer should paper over.
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  # `|| true`: on a not-yet-created GITHUB_OUTPUT, sed exits 2 and `set -e` would abort
  # *after* a successful package, turning a good build into a red job.
  recorded="$(sed -n 's/^min_macos=//p' "$GITHUB_OUTPUT" 2>/dev/null | tail -1 || true)"
  if [ -z "$recorded" ]; then
    echo "min_macos=$minimum_macos" >> "$GITHUB_OUTPUT"
  elif [ "$recorded" != "$minimum_macos" ]; then
    echo "::error::goarch $goarch derived min_macos=$minimum_macos but $GITHUB_OUTPUT already says $recorded" >&2
    exit 1
  fi
fi

echo "desktop app: $out" >&2
