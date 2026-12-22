#!/bin/bash
set -eu

target_args=()
app_args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -s)
      target_args=(-s "$2")
      shift 2
      ;;
    -d|-e)
      target_args=("$1")
      shift
      ;;
    --self-test)
      app_args+=("--self-test")
      shift
      ;;
    *)
      echo "Usage: $0 [-s <serial>|-d|-e] [--self-test]" >&2
      exit 2
      ;;
  esac
done

if [ ${#target_args[@]} -eq 0 ]; then
  target_args=(-d)
fi

sdk=${ANDROID_HOME:-$HOME/Library/Android/sdk}
[ -f "$sdk/platforms/android-35/android.jar" ] || sdk="$HOME/Library/Android/sdk"
jar=$sdk/platforms/android-35/android.jar
tmp=$(mktemp -d)
cleanup() {
  adb "${target_args[@]}" shell rm -f /data/local/tmp/castman-app-probe.jar >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

javac --release 11 -cp "$jar" -d "$tmp" scripts/dlna/AppProbe.java android/app/src/debug/java/org/castman/poc/Renderer.java
"$sdk/build-tools/35.0.0/d8" --lib "$jar" --min-api 26 --output "$tmp/app-probe.jar" \
  "$tmp/AppProbe.class" "$tmp"/org/castman/poc/Renderer*.class
adb "${target_args[@]}" push "$tmp/app-probe.jar" /data/local/tmp/castman-app-probe.jar >/dev/null
adb "${target_args[@]}" shell CLASSPATH=/data/local/tmp/castman-app-probe.jar app_process / AppProbe ${app_args[@]+"${app_args[@]}"}
