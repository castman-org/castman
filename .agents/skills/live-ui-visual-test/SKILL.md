---
name: live-ui-visual-test
description: >-
  Use after any Web or Android UI, styling, layout, theme, modal, navigation,
  or cross-device interaction change in castman to perform live browser and
  real-device visual and interaction verification before completing the task.
---

# Live UI Visual & Interaction Testing

Run real-runtime visual and interaction checks after every UI/UX or cross-device edit. Never declare UI work finished based solely on static source reads, unit tests, or builds.

## 1. Identify Target Channels & Discover Tools
- Identify changed surfaces: **Web** (`web/`), **Android** (`android/`), or **both**.
- Never assume hardcoded tool paths. Dynamically discover `adb`, `emulator`, `java`, `gradle`, or browser binaries via `PATH`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `JAVA_HOME`, and standard system directories, and attempt setup if missing.

## 2. Web Live Verification (Browser / Chrome Remote Debugging)
1. Open the live Vite dev server (`npm --prefix web run dev -- --host 127.0.0.1 --port 5173 --strictPort`) or deployed URL (`https://go.castman.org/`) in a real browser.
2. Check rendered layout and proportions across car head-unit (`1440×820`) and responsive narrow/desktop viewports.
3. Exercise all modified states (unpaired/QR standby, pairing, active cast, error/recovery, modals, tabs, focus/hover/disabled states) and compare side-by-side against the prototype.
4. Confirm **0 console errors** and **0 failed network requests**.

## 3. Android Live Verification (Device / Emulator via ADB)
1. Confirm `adb devices` shows an online `device`. If no physical device is attached and the change does not depend on physical-only hardware (e.g., real car Wi-Fi hotspot/LAN casting, car Bluetooth pairing, physical screen-off `DisplayControl`, OEM/thermal quirks), discover and boot an installed AVD (`emulator -list-avds` -> `emulator -avd <name> -no-snapshot-save -no-audio`, adding `-no-window` when headless), wait for `adb wait-for-device` and `adb shell getprop sys.boot_completed` == `1`, and shut it down afterward (`adb -s emulator-<port> emu kill`) if started by the agent.
2. Build or download the target APK (`https://download.castman.org/download/castman-latest.apk`), and run `adb install -r <apk-path>`.
3. Exercise modified screens, light/dark themes, network toggles (`adb shell svc wifi disable|enable`), and controls via `adb shell am start`, `input tap`, and `uiautomator dump /sdcard/ui.xml` as needed.
4. Capture screenshots on-device (`adb shell screencap -p /sdcard/<name>.png` then `adb pull`—never redirect binary stdout in UTF-16 shells), inspect every PNG with `read_file`, and clean up `/sdcard/*.png`.
5. **Cross-device notification sync E2E** (when touching notification forwarding/dismissal):
   ```bash
   adb -s <serial> shell pm grant org.castman android.permission.POST_NOTIFICATIONS
   adb -s <serial> shell cmd notification allow_listener org.castman/org.castman.service.CastNotificationListenerService
   adb -s <serial> shell cmd notification post -S bigtext -t "TestContact1" "castman_e2e_1" "First test notification"
   adb -s <serial> shell dumpsys notification --noredact
   adb -s <serial> shell cmd statusbar expand-notifications
   adb -s <serial> logcat -d -s CastmanSvc
   ```

## 4. Blockers & Re-Verification
- **No silent fallback**: When no physical Android device is attached, attempt emulator (AVD) verification first for non-hardware-dependent behavior (and for mixed changes, verify the non-hardware UI/interaction states on an emulator while reporting only the physical-hardware-only gap). If browser automation, ADB/emulator access, or APK build/install is still blocked, stop claiming visual parity and explicitly report the unverified channel/gap.
- **Re-verify after fixes**: Re-run the live check on affected screens after any fix.
