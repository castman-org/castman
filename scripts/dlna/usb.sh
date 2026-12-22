#!/bin/bash
set -eu
sdk=${ANDROID_HOME:-$HOME/Library/Android/sdk}
[ -f "$sdk/platforms/android-35/android.jar" ] || sdk="$HOME/Library/Android/sdk"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
jar=$sdk/platforms/android-35/android.jar
javac --release 11 -cp "$jar" -d "$tmp" scripts/dlna/Probe.java android/app/src/debug/java/org/castman/poc/Renderer.java
"$sdk/build-tools/35.0.0/d8" --lib "$jar" --min-api 26 --output "$tmp/probe.jar" "$tmp/Probe.class" "$tmp/org/castman/poc/Renderer.class"
adb push "$tmp/probe.jar" /data/local/tmp/castman-probe.jar
trap 'adb shell rm -f /data/local/tmp/castman-probe.jar; rm -rf "$tmp"' EXIT
node scripts/dlna/usb.mjs
