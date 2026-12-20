---
description: Repository rules for development, verification, releases, and task handover.
---

# Context & Verification
- **Verify**: `npm run typecheck`, `npm test`, `npm run build`, `node scripts/release-version.mjs check`, and `cd android && ./gradlew :app:testDebugUnitTest :app:assembleDebug`.
- **Invariants**: Read `docs/INVARIANTS.md` before changing cross-end protocol, WebRTC, or Android privileged/daemon code.
- **Historical archives**: `docs/research/` and `docs/design/17-native-media/` are **frozen historical archives** (with obsolete package names, deleted `turn.ts`, and outdated release triggers). NEVER treat them as current repo truth; inspect live code instead.
- **Change tiers**:
  - **L1** (single-module change): Edit and verify directly.
  - **L2** (>=2 modules, DO SQLite schemas, or wire protocol): Align on a 1-page temporary plan in chat (Goal, Non-goals, Compatibility/Rollback, Acceptance) before coding; do not commit long-lived feature specs.
  - **L3** (new/changed hard system or protocol invariants): Update `docs/INVARIANTS.md` and `shared/protocol-contract.json` parity tests.

# Git & CI Workflow
- **Auto Commit & Push**: After verified code/config changes (unless asked not to), create a concise Conventional Commit and `git push` to the tracking branch.
- **Wait for CI Green**: Run local checks when tools are available; after every push, monitor GitHub Actions (`gh run list` / `gh run watch`) until all triggered workflows pass. Fix any failures, push again, and confirm green.
- **Hygiene**: Check `git status` and `git diff` first; stage only task files. Never commit `.env`, `.dev.vars`, keystores, `node_modules/`, or build outputs.

# Version & Release Policy
- **Independent Channels**: Web next release lives in `web/package.json` (synced with `package-lock.json`); Android lives in `android/version.properties` (`versionName`, `versionCode`) and `android/release-notes.txt`.
- **Semver & Labels**: Use smallest semver bump (`PATCH`/`MINOR`/`MAJOR`); set `MINOR`/`MAJOR` on `main` via `node scripts/release-version.mjs set ...` before tagging (an app `MAJOR` release never auto-bumps wire version). Show only `vX.Y.Z` in ordinary UI (hide or show `版本未知` if missing); keep build metadata in diagnostics only (distinguish `离线`/`未上报`/`未知`, never substitute latest APK).
- **Release Decision**: Follow explicit user instructions and evaluate each affected channel **independently** (never block a verified channel over another channel's gap unless protocol/schema changes require lockstep). Favor prompt releases for meaningful UX/performance/reliability/diagnostic improvements and serious bug fixes (docs/tests/tooling/internal refactors with no production impact wait). When CI passes and only local hardware/device live verification is unavailable (e.g., no physical device and no usable emulator, or hardware-only behavior), still release high-benefit fixes or low-risk additive UI while explicitly reporting the unverified device gap; defer only high-regression-risk changes (protocol/schema breaks, major UI rewrites, privileged/daemon changes).
- **Tag-Driven Releases**: Pushes to `main` run CI only. Once CI passes, recheck live production versions and repo version files (and update user-facing notes in `android/release-notes.txt` on `main` before tagging Android when needed), then publish each eligible channel by pushing `web-v<X.Y.Z>` (Web) or `castman-v<X.Y.Z>` (Android) from target `main` commit, then `git pull --rebase` for auto-bump commits.
- **Independent Verification**: Verify live Web commit/version and downloaded Android APK `versionName`, `versionCode`, SHA-256, and signing cert; report each verified release, any unverified gaps/failures, and why any release was deferred.

## Preview promotion
- Before any Web or Android MAJOR/MINOR production release, deploy the exact target main SHA and version through Preview and verify the live proof and successful workflow. Re-preview changes before promotion. PATCH updates on the current minor line may skip preview.
- Preview deploys via the Preview workflow only. Never publish production tags when asked to deploy Preview. Use a new Android versionCode for each new preview batch, shared by the stable return and preview APKs. Do not bump production feeds from Preview.

# Protocol Compatibility & Diagnostics
- Use optional fields + capability checks; advertise only working paths. Select and confirm highest shared version before media; default missing declaration to v1; reject invalid/conflicting/no-common negotiation and stop retries.
- Keep cloud + LAN renegotiation compatible, update `shared/protocol-contract.json` + TS/Kotlin parity tests together, and test mixed releases before shipping protocol changes.
- Diagnostics separate evidence from hypotheses, correlate both ends via shared non-secret session ID, exclude secrets/personal content, bound volume, and never interrupt casting.

# UI Design & Live Verification
- For unapproved new visual assets/UI, present 3–4 visual candidates before editing repo code; rebuild from approved prototype tokens rather than patching legacy shells, and run a 1:1 parity audit.
- UI and cross-device sync changes require live browser/device visual & interaction testing per `.agents/skills/live-ui-visual-test/SKILL.md`. When no physical Android device is attached, boot an Android emulator (AVD) for changes that do not depend on physical-only hardware. Never silently fall back to unit tests when live tools are blocked; explicitly report the unverified gap.

# Task Continuity
- After interruptions, inspect git status/diff/log, CI/release runs, and live production versions; verify inherited work independently and resume from the first unfinished step without duplicate commits or tags.
