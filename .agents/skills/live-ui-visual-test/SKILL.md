---
name: live-ui-visual-test
description: >-
  Use this skill after any Web or Android UI, styling, layout, theme, modal,
  navigation, or interaction change in android-screen-cast to perform live
  real-browser and real-device visual and interaction verification before
  marking the task complete.
---

# Live UI Visual & Interaction Testing

Run real-runtime visual and interaction checks after every UI/UX edit. Never declare UI work finished based only on source reads, unit tests, or builds.

## 1. Identify Target Channels & Baseline

- Determine which surfaces changed: **Web** (`web/`), **Android** (`android/`), or **both**.
- Locate the prototype or design reference (e.g., HTML prototype, screenshots, design tokens).
- Check live channel availability before testing:
  - **Web**: local Vite dev server (`npm --prefix web run dev -- --host 127.0.0.1 --port 5173 --strictPort`) or deployed URL (`https://go.castman.org/`), inspected with the `browser` subagent / Chrome Remote Debugging. (On Windows, a local server intended for the user's browser or external access must run with `BypassSandbox: true`.)
  - **Android**: run `adb devices` to confirm a physical device or emulator is `device` (online).
    Never assume fixed or vendor-hardcoded tool paths. If `adb`, `java`, `gradle`, or an emulator binary is missing from `PATH` or `adb devices` is empty, discover tools dynamically from the current machine environment first, and set them up if missing:
    - Check `PATH`, `Get-Command`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `JAVA_HOME`, and installed package managers (`winget`, `choco`, `scoop`, `brew`, `apt`).
    - Scan standard user/program installation directories and active Windows registry / running processes for Android SDK `platform-tools`, JDKs, or local Android emulators (and probe active emulator loopback ADB ports or query running emulator managers if present).
    - If `adb` or build tools are not installed on the machine, attempt automated setup (e.g., installing JDK / Android platform-tools via package manager or downloading official Android command-line/platform tools) or inspect/report the exact missing prerequisite if setup is blocked.

## 2. Web Live Verification (Browser / Chrome Remote Debugging)

1. Open the live Web UI in a real browser (`browser` subagent or Chrome Remote Debugging).
2. Check rendered layout and proportions across key viewports (including car head-unit `1440×820` and responsive narrow/desktop sizes).
3. Exercise every modified interactive state and control end-to-end:
   - Unpaired / QR standby, connecting / pairing, active cast, error / recovery;
   - Secondary panels, tabs, modals, and manual/brand selection overlays;
   - Interactive focus, hover, disabled, and active states.
4. Confirm **0 console errors** and **0 failed network requests** during all interactions.
5. Compare live visuals side-by-side against the prototype (colors, borders, radii, typography hierarchy, spacing, removed legacy chrome).

## 3. Android Live Verification (Physical Device / Emulator via ADB)

1. Confirm device availability with `adb devices`.
2. Build or obtain the target APK and install it onto the device:
   - If building locally, build debug/release APK and run `adb install -r <apk-path>`.
   - If local JDK/build is unavailable and CI built the target commit, download `https://download.castman.org/download/castman-latest.apk` and run `adb install -r <apk-path>`.
3. Launch and navigate through every modified screen, state, and light/dark theme:
   - Use `adb shell am start` for target activities/screens, `adb shell input tap <x> <y>` for controls, and `adb shell uiautomator dump /sdcard/ui.xml` + `adb pull` when exact bounds or hierarchy inspection is needed.
4. Capture and visually inspect screenshots (Windows-safe workflow):
   - Always write PNGs on the device first and pull them:
     ```powershell
     adb shell screencap -p /sdcard/<screen-name>.png
     adb pull /sdcard/<screen-name>.png <scratch-dir>\<screen-name>.png
     ```
   - **Never** run `adb exec-out screencap -p > file.png` in Windows PowerShell 5.1 (`>` encodes stdout as UTF-16LE and corrupts the PNG binary).
   - Inspect every pulled PNG directly with `read_file` to verify layout, typography, contrast, theme tokens, alignment, and state changes.
   - Clean up temporary `/sdcard/*.png` files afterward if appropriate.
5. **Cross-device notification sync E2E checks (when modifying notification forwarding/dismissal)**:
   - Grant permissions & listener access:
     ```powershell
     adb -s <serial> shell pm grant com.niocast.cloud android.permission.POST_NOTIFICATIONS
     adb -s <serial> shell cmd notification allow_listener com.niocast.cloud/com.niocast.service.CastNotificationListenerService
     ```
   - Post test notifications, inspect live Android shade records, expand the shade for screenshot inspection, and check service logs after Web actions:
     ```powershell
     adb -s <serial> shell cmd notification post -S bigtext -t "TestContact1" "niocast_e2e_1" "First test notification"
     adb -s <serial> shell dumpsys notification --noredact
     adb -s <serial> shell cmd statusbar expand-notifications
     adb -s <serial> logcat -d -s NioCastSvc
     ```

## 4. Blockers & Post-Fix Re-Verification

- **No silent fallback**: If browser automation, ADB device access, or APK installation/build fails or is unavailable, stop claiming visual parity, diagnose/fix the blocker if possible, or explicitly report the exact unverified screen/channel and request access.
- **Re-verify after fixes**: Whenever a live check reveals a visual or interaction defect and you edit code to fix it, re-run the live check (live browser pass and/or fresh `screencap` + `read_file`) on the affected screens before finishing.
