---
description: Git workflow rules for committing and pushing after every completed code change.
---

# Git Workflow Rules

- **Auto Commit & Push After Every Change**: Whenever you complete a code or configuration change (unless the user explicitly asks not to commit/push), verify the change (typecheck/tests/build as applicable), create a concise Conventional Commit (e.g., `feat: ...`, `fix: ...`, `refactor: ...`), and `git push` to the current remote tracking branch.
- **Run Tests & Wait for CI Green After Every Push**: Before pushing, run the relevant local tests/typecheck/build whenever the toolchain is available. After every `git push`, monitor the triggered GitHub Actions workflows (e.g., via `gh run list` / `gh run watch`) and wait until all triggered CI runs succeed. If any CI job fails, inspect the failed logs, fix the issue, push again, and confirm CI passes before finishing.
- **Isolate Concurrent Edits**: Always check `git status` and `git diff` before staging. Stage only the files/hunks belonging to the current task—never blindly run `git add -A` if unrelated uncommitted changes exist in the working tree.
- **Never Commit Secrets or Generated Artifacts**: Keep `.env`, `.dev.vars`, keystores, `node_modules/`, and build outputs untracked.
