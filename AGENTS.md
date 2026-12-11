---
description: Git workflow and UI prototype fidelity rules for this repository.
---

# Git Workflow Rules

- **Auto Commit & Push After Every Change**: Whenever you complete a code or configuration change (unless the user explicitly asks not to commit/push), verify the change (typecheck/tests/build as applicable), create a concise Conventional Commit (e.g., `feat: ...`, `fix: ...`, `refactor: ...`), and `git push` to the current remote tracking branch.
- **Run Tests & Wait for CI Green After Every Push**: Before pushing, run the relevant local tests/typecheck/build whenever the toolchain is available. After every `git push`, monitor the triggered GitHub Actions workflows (e.g., via `gh run list` / `gh run watch`) and wait until all triggered CI runs succeed. If any CI job fails, inspect the failed logs, fix the issue, push again, and confirm CI passes before finishing.
- **Isolate Concurrent Edits**: Always check `git status` and `git diff` before staging. Stage only the files/hunks belonging to the current task—never blindly run `git add -A` if unrelated uncommitted changes exist in the working tree.
- **Never Commit Secrets or Generated Artifacts**: Keep `.env`, `.dev.vars`, keystores, `node_modules/`, and build outputs untracked.

# UI Prototype Fidelity Rules

- **Rebuild From Prototype, Never Patch Legacy UI Shells**: When implementing a UI based on an approved prototype, mockup, or design spec (e.g., HTML prototype, Figma, screenshots), treat the prototype as the visual and structural source of truth. Preserve business logic, services, and state protocols, but rebuild the view layer cleanly from scratch rather than grafting new widgets onto legacy layouts, stock chrome, or obsolete controls.
- **Extract Design Tokens & Information Architecture First**: Before editing UI code, extract and lock exact visual tokens (light/dark palette hexes, tonal surfaces, border radii, typography hierarchy, icon style) and page/navigation structure (what stays on primary screens vs. what moves to subpages or settings). Do not let platform defaults (e.g., wallpaper dynamic colors, default app bars, default scanner overlays) override prototype tokens unless explicitly requested.
- **Separate Visual Redesign From Core Protocol/Logic Work**: When a task spans both backend/protocol/service changes and a major UI redesign, plan and verify the UI parity pass as its own explicit phase rather than an afterthought to backend delivery.
- **Run a 1:1 Prototype Parity Audit Before Finishing**: Before declaring UI work complete, audit every screen and state in the prototype (e.g., empty/unpaired, error/warning/recovery, standby, active, secondary subpages, modal/fullscreen flows) against the implementation—checking visual hierarchy, removed legacy clutter, responsive proportions, and interactive controls.
- **Require Live Visual & Interaction Testing for UI Changes**: Never mark a UI or interaction change complete based solely on static source inspection, unit tests, or builds. After UI/UX edits, always verify the rendered result and interactive flows on a live target using the appropriate channel:
  - **Web UIs**: Inspect live rendering, layout proportions, responsive viewports, interactive state transitions, and console/network errors in a real browser (local dev server or deployed URL via browser automation / Chrome Remote Debugging).
  - **Android UIs**: Build and install onto a connected physical device or emulator (`adb install`), navigate through all modified screens and states, inspect UI hierarchy (`uiautomator dump`) as needed, and visually inspect screenshots (`adb shell screencap -p /sdcard/<name>.png` followed by `adb pull`—never PowerShell `exec-out ... > file.png`, which corrupts binary PNGs).
  - **No Silent Fallback on Tool Failure**: If a live browser audit, device connection, or APK build is blocked or fails, never substitute static code reading and claim visual parity; diagnose/fix the blocker or explicitly report the unverified gap to the user and ask for device/browser access.
