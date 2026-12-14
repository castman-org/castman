#!/usr/bin/env bash
set -euo pipefail
apk=$1
tools="${ANDROID_HOME:?Android SDK required}/build-tools/35.0.0"
for tool in aapt apksigner; do
  if [[ ! -x "$tools/$tool" ]]; then
    echo "Missing $tools/$tool" >&2
    exit 1
  fi
done
package=$("$tools/aapt" dump badging "$apk" | sed -n '1p')
echo "Checking $package"
[[ "$package" == "package: name='$2' versionCode='$3' versionName='$4'"* ]] || {
  echo "Expected $2 code $3 version $4" >&2
  exit 1
}
# Production signer verified against the public 1.0.54 APK.
expected=dc0feccc1a388fa514fd81be3e685bd76d8c0c2857abfedd4bc7f4b8da7900e2
certs=$("$tools/apksigner" verify --print-certs "$apk")
actual=$(printf '%s\n' "$certs" | awk '/^Signer #[0-9]+ certificate SHA-256 digest:/ {print tolower($NF)}')
echo "APK signer SHA-256: $actual"
if [[ "$actual" != "$expected" ]]; then
  echo "Expected one production signer: $expected" >&2
  exit 1
fi
