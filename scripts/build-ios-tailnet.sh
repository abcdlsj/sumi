#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAILNET_DIR="$ROOT_DIR/ios/tailnet"
OUT_DIR="$ROOT_DIR/ios/Frameworks"
OUT_XCFW="$OUT_DIR/SumiTailnet.xcframework"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sumi-tailnet.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

# Trim unused Tailscale subsystems to keep iOS binary size, startup I/O, and memory lean.
TS_TAGS="ts_omit_acme,ts_omit_aws,ts_omit_bird,ts_omit_captiveportal,ts_omit_capture,ts_omit_clientmetrics,ts_omit_clientupdate,ts_omit_cloud,ts_omit_dbus,ts_omit_drive,ts_omit_kube,ts_omit_logtail,ts_omit_netlog,ts_omit_peerapiserver,ts_omit_portlist,ts_omit_portmapper,ts_omit_posture,ts_omit_serve,ts_omit_ssh,ts_omit_syspolicy,ts_omit_taildrop,ts_omit_tailnetlock,ts_omit_tpm,ts_omit_wakeonlan,ts_omit_webclient"

build_slice() {
  local sdk="$1"
  local min_flag="$2"
  local slice_dir="$TMP_DIR/$sdk"
  local hdr_dir="$slice_dir/headers"
  mkdir -p "$hdr_dir"

  local sdk_path
  sdk_path="$(xcrun --sdk "$sdk" --show-sdk-path)"
  local clang_bin
  clang_bin="$(xcrun --sdk "$sdk" --find clang)"

  echo "building SumiTailnet ($sdk / arm64)..."
  (
    cd "$TAILNET_DIR"
    GOOS=ios \
    GOARCH=arm64 \
    CGO_ENABLED=1 \
    CC="$clang_bin" \
    CGO_CFLAGS="-isysroot $sdk_path -arch arm64 $min_flag -fembed-bitcode-marker" \
    CGO_LDFLAGS="-isysroot $sdk_path -arch arm64 $min_flag" \
    go build -buildmode=c-archive -trimpath -tags "$TS_TAGS" -ldflags="-s -w" \
      -o "$slice_dir/libsumitailnet.a" ./cbridge
  )

  cp "$slice_dir/libsumitailnet.h" "$hdr_dir/SumiTailnet.h"
  cat > "$hdr_dir/module.modulemap" <<'EOF'
module SumiTailnet {
    header "SumiTailnet.h"
    export *
}
EOF
}

build_slice iphoneos "-miphoneos-version-min=16.0"
build_slice iphonesimulator "-mios-simulator-version-min=16.0"

mkdir -p "$OUT_DIR"
rm -rf "$OUT_XCFW"

xcodebuild -create-xcframework \
  -library "$TMP_DIR/iphoneos/libsumitailnet.a" \
  -headers "$TMP_DIR/iphoneos/headers" \
  -library "$TMP_DIR/iphonesimulator/libsumitailnet.a" \
  -headers "$TMP_DIR/iphonesimulator/headers" \
  -output "$OUT_XCFW"

echo "built: $OUT_XCFW"
