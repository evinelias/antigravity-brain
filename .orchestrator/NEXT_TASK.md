## Orchestrator Decisions & Guidance

### 1. License Choice: **MIT** (`Copyright (c) 2026 evinelias`)
- **Recommendation**: Use the **MIT License**.
- **Why**: This project is a developer utility and local orchestration stack (TypeScript/Bun scripts, MCP bridge, Control Panel UI). MIT is the standard across Bun/Node/MCP ecosystems, keeps adoption and contributions frictionless, and avoids the `NOTICE` file maintenance overhead of Apache-2.0.

### 2. Git History Cleanup vs. Deleting the Repo
- **Why rewrite history**: While the full history has `0` secret/token hits, the `38` local OS username/path hits across the 23 commits are easy to scrub before public release by squashing into a single clean orphan commit.
- **Do you need to delete the repo?**
  - **If the repo is currently local-only or private (never made public)**: **No.** Squashing to a single clean orphan commit and force-pushing `main` (and removing any old remote branches/tags) is sufficient.
  - **If the repo was already public on GitHub**: GitHub can retain dangling commit objects accessible by direct SHA even after a force-push. If you want zero trace of your local OS username anywhere on GitHub, create a fresh repository (or delete and recreate it) and push the single clean commit there. (Note: since `HISTORY_SECRET_HITS=0`, there is no credential exposure risk—only local username/path visibility.)
- **Execution boundary**: The worker below will add the MIT license, verify hygiene, create a local git bundle backup inside `.tmp-runtime/` (gitignored), and squash the local `main` branch into 1 clean orphan commit—**without** pushing to any remote so you can decide whether to force-push to the existing repo or push to a brand-new repo.

---

# Phase 17: Add MIT License & Squash Local History to Clean Initial Commit

## Objective
Add the MIT license (`Copyright (c) 2026 evinelias`), update package/README metadata, verify zero secrets and zero author-path leaks, and squash the local repository history into a single clean orphan commit (with a gitignored local backup bundle) ready for public push.

## Concrete Tasks

### 1. Add MIT License & Metadata
1. Create `LICENSE` at the repository root containing the standard **MIT License** text with copyright line:
   `Copyright (c) 2026 evinelias`
2. Update `package.json` to add `"license": "MIT"`.
3. Check `README.md`: if no license section exists, add a concise `## License` section at the bottom stating `MIT © 2026 evinelias (see [LICENSE](./LICENSE)).`

### 2. Update Project Memory
1. Update `.orchestrator/MEMORY.md` to add a concise bullet under `Completed Milestones` noting Phase 17 (MIT license added and local git history squashed to a single clean public-release commit).
2. Ensure no machine-specific paths, drive letters, or usernames are introduced in `.orchestrator/MEMORY.md` or `handout.md` / `.orchestrator/HANDOUT.md`.

### 3. Pre-Squash Verification
Run and record exit codes and summaries for:
- `bun test scripts/__tests__/brain-system.test.ts`
- `bun build --no-bundle --target=bun scripts/control-panel.ts scripts/control-panel-ui.ts scripts/setup.ts scripts/brain-mcp.ts scripts/brain-runner.ts`
- `bun run scripts/setup.ts --dry-run`
- Confirm `git status --short` shows only intended tracked changes and zero ignored/data files (`.env*`, `.*-data/`, `.tmp-runtime/`, `.orchestrator/history/*`).

### 4. Local Orphan Squash (No Remote Push)
1. Record the current branch name (`git branch --show-current`), all local branches (`git branch -a`), and any tags (`git tag -l`).
2. Create a local safety backup of the existing history inside the gitignored `.tmp-runtime/` directory:
   ```bash
   git bundle create .tmp-runtime/pre-squash-backup.bundle --all
   ```
3. Stage all clean repository changes (`LICENSE`, `package.json`, `README.md`, `.orchestrator/MEMORY.md`, and updated `handout.md` / `.orchestrator/HANDOUT.md`).
4. Replace the current branch history with a single clean orphan commit:
   ```bash
   git checkout --orphan clean-release
   git add -A
   git commit -m "chore: initial public release (MIT)"
   git branch -M clean-release main
   ```
   *(If the default branch name is not `main`, preserve the existing default branch name and report it.)*
5. Expire reflogs and prune unreachable local objects so local scans reflect the clean state:
   ```bash
   git reflog expire --expire=now --all
   git gc --prune=now --aggressive
   ```
6. **Do NOT run `git push` or modify any remote.**

### 5. Post-Squash Verification
Run and report exact counts in `handout.md` and `.orchestrator/HANDOUT.md`:
- `git rev-list --count HEAD` (must be `1`)
- `git branch -a` and `git tag -l` (flag if any extra local branches/tags still point to old history)
- Full history secret scan on `git log -p --all` (must be `0` secret hits)
- Full history OS username/path scan on `git log -p --all` (confirm `0` author username/path hits; note any intentional test fixture in `scripts/__tests__/brain-system.test.ts`)
- Confirm `.tmp-runtime/pre-squash-backup.bundle` exists and is ignored by `git status --short`.
- Re-run `bun test scripts/__tests__/brain-system.test.ts` to confirm the final tree passes all tests.

## Acceptance Criteria
- `LICENSE` exists at repo root with MIT text (`Copyright (c) 2026 evinelias`).
- `package.json` contains `"license": "MIT"`.
- `README.md` documents the MIT license.
- `git rev-list --count HEAD` equals `1`, with `0` secrets and `0` author OS username/path hits in `git log -p --all`.
- `.tmp-runtime/pre-squash-backup.bundle` exists and is untracked/ignored.
- No remote push was performed; `HANDOUT.md` includes the exact push command(s) for the maintainer (force-push to existing private repo vs. push to a new public repo).

ORCHESTRATOR_STATUS: CONTINUE
