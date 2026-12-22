#!/bin/bash
set -eu
sdk=${ANDROID_HOME:-$HOME/Library/Android/sdk}
[ -f "$sdk/platforms/android-35/android.jar" ] || sdk="$HOME/Library/Android/sdk"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
jar=$sdk/platforms/android-35/android.jar
javac --release 11 -cp "$jar" -d "$tmp" scripts/dlna/Controller.java
"$sdk/build-tools/35.0.0/d8" --lib "$jar" --min-api 26 --output "$tmp/controller.jar" "$tmp/Controller.class"
adb -e push "$tmp/controller.jar" /data/local/tmp/castman-controller.jar
