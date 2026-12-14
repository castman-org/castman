#!/usr/bin/env bash
set -euo pipefail
apk=$1
tools=$(find "$ANDROID_HOME/build-tools" -name apksigner -type f | sort -V | tail -1)
test -x "$tools"
package=$("${tools%/*}/aapt" dump badging "$apk" | sed -n '1p')
[[ "$package" == "package: name='$2' versionCode='$3' versionName='$4'"* ]] || {
  echo "Unexpected APK metadata: $package" >&2
  exit 1
}
# Production signer verified against the public 1.0.54 APK.
"$tools" verify --print-certs "$apk" | grep -Fx 'Signer #1 certificate SHA-256 digest: dc0feccc1a388fa514fd81be3e685bd76d8c0c2857abfedd4bc7f4b8da7900e2'
