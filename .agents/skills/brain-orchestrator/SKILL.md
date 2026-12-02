---
name: brain-orchestrator
description: Autonomous worker loop for executing scoped tasks from OmniRoute's brain-combo via .orchestrator/MEMORY.md, .orchestrator/NEXT_TASK.md, and the consult_brain / consult_brain_apply MCP tools. Trigger when running the OmniRoute brain orchestration loop or continuing from NEXT_TASK.md.
---

# Brain Orchestrator Worker Loop

## Rigid 4-Role Loop (External-First, Minimal IDE Dispatcher)
Every autonomous turn enforces strict separation of responsibilities across four roles to maximize external capacity and preserve Antigravity IDE quota:

1. **Antigravity IDE (Minimal Dispatcher, Monitor & Git Executor Only)**:
   - Dispatches scoped prompts to `consult_brain_apply`, `review_commit`, and `consult_brain`; monitors progress/verification output; writes strictly factual `HANDOUT.md`; and commits/pushes verified phases.
   - **Never** manually explore large files, perform deep architecture planning, or author production/test code directly in the IDE when external providers are online. Only fall back to native IDE edits if external providers are exhausted or `ORCHESTRATOR_STATUS: NEED_HUMAN` is returned.
2. **Neon (`consult_brain` → `brain-think` / `gemini-4-neon-thinking`)**:
   - Sole authority over architecture, unbiased audits, `P0`/`P1` review triage, next-step master prompt generation (`.orchestrator/NEXT_TASK.md`), and `ORCHESTRATOR_STATUS`.
3. **Hydrogen (`consult_brain_apply` → `brain-code` / `gemini-4-hydrogen`)**:
   - Exclusive autonomous coding agent generating `===FILE:===` / `===PATCH:===` blocks applied transactionally with backups/rollback and `verifyCmd` auto-repair.
4. **ChatGPT (`review_commit` → `brain-review` / Codex OAuth ranked chain)**:
   - Independent post-commit code reviewer auditing `HEAD` into `.orchestrator/REVIEW.md` **before** the next `consult_brain` call so Neon can triage any `P0`/`P1` findings or confirm unanimous phase sign-off.

## Per-Phase Brain Code Retry Rule
- **Always try Hydrogen first on every new phase**: Dispatch implementation via `consult_brain_apply` (`brain-code` / Hydrogen) first at the start of every new phase, scoped to 1–2 `targetFiles` per call.
- **Scoped single-phase fallback only**: Fall back to native IDE edits only if `consult_brain_apply` fails (empty completion, timeout, truncation, or rejected hunks after retry) within **that current phase**.
- **Reset fallback on the next phase**: Never carry IDE fallback mode across phases—always reset and resume dispatching to `consult_brain_apply` (`brain-code`) first when the next phase begins.

## Unanimous DONE Termination Rule
- A phase or task is **NOT** complete after Hydrogen writes code or tests pass alone.
- `brainSettings.review.enabled` in `.omniroute-data/brain-settings.json` is the **single source of truth** for review gating (default `false` for fresh installs without Codex OAuth; toggleable in Control Panel `#settings` or `.omniroute-data/brain-settings.json`). Passing `includeReview: false` to `consult_brain` cannot bypass review enforcement when `review.enabled` is `true`:
  - **When `review.enabled` is `true`**, post-commit `review_commit` and the unanimous `DONE` gate are **mandatory and fail-closed**: `ORCHESTRATOR_STATUS: DONE` is only accepted when the working tree is clean, `REVIEW.md` matches `HEAD` with `ReviewComplete: true`, `Truncated: false`, verdict `APPROVE` or `APPROVE_WITH_NOTES`, and `0` real `P0`/`P1` findings.
  - **When `review.enabled` is `false`**, `review_commit` is skipped (`SKIPPED`) unless `force: true` is passed, and Neon (`brain-think`) alone determines `ORCHESTRATOR_STATUS: DONE`.
- If ChatGPT review raises any valid `P0` or `P1` finding, Neon must emit `ORCHESTRATOR_STATUS: CONTINUE` with a scoped fix prompt in `.orchestrator/NEXT_TASK.md` for Hydrogen, followed by a fresh commit, push, and `review_commit` cycle.

## Strict Worker Neutrality
- The worker MUST NEVER ask, nudge, hint, or recommend that the Brain Orchestrator return `DONE`, `CONTINUE`, or `NEED_HUMAN` in either `HANDOUT.md` or the `note` parameter of `consult_brain` / `consult_brain_apply`.
- Report strictly objective facts: files modified, commands executed, exact exit codes/outputs, review verdict/counts, observed blockers, and open questions.

## Worker Loop
Follow this strict sequence on every autonomous turn (runs until `ORCHESTRATOR_STATUS: DONE` or `NEED_HUMAN`):

0. **Ensure Brain Stack & MCP Pre-Flight**:
   - Run `bun run status` (or `start.bat` / `bun run start` if offline) before calling `consult_brain` or `check_brain_status`.
   - Only halt with `NEED_HUMAN` if OmniRoute (`127.0.0.1:20128`) remains unreachable or bridge config is missing.
   - If native `consult_brain` / `check_brain_status` / `consult_brain_apply` / `review_commit` MCP tools are not yet exposed in the current IDE session, invoke `scripts/brain-mcp.ts` via a Bun stdio MCP client (`cwd: process.cwd()`).

1. **Auto-Bootstrap & Read Shared Memory**:
   - If `.orchestrator/` (`MEMORY.md`, `HANDOUT.md`, `NEXT_TASK.md`) is missing in the active repository, **do not halt**: `consult_brain` auto-bootstraps `.orchestrator/` idempotently.
   - Read `.orchestrator/MEMORY.md` and `.orchestrator/NEXT_TASK.md` to get the current scoped assignment.

2. **Execute & Verify via Hydrogen (`consult_brain_apply`)**:
   - Dispatch implementation to `consult_brain_apply` with `model: "brain-code"`, `contextFiles`, `verifyCmd`, and `maxRepairAttempts: 2` so Hydrogen generates `===FILE:===` / `===PATCH:===` blocks, applies them transactionally with backups, and runs verification/auto-repair without consuming IDE tokens.
   - **Scope `consult_brain_apply` to 1–2 `targetFiles` per call** (with only the relevant `contextFiles`)—never batch 4+ large files into a single call, as `brain-code` (`gemini-4-hydrogen`) can truncate or omit `<<<SEARCH / ===REPLACE` hunks in large multi-file outputs.
   - After `consult_brain_apply` returns, inspect its compact manifest / `structuredContent` (`appliedFiles`, `rejectedPaths`, `verifyStatus`) and run only minimal final verification if needed.

3. **Write Execution Report**:
   - Write an objective, concise execution report (Status, Files Created/Modified, Verification Outputs, Deviations/Blockers) identically to both `handout.md` and `.orchestrator/HANDOUT.md`.

4. **Commit & Auto-Push on Verified Phase Completion**:
   - After a phase passes all verification checks (`bun run test`, build/typecheck, and git hygiene audit), stage and commit the verified changes on the active branch.
   - On a clean branch with a configured `origin` remote, automatically run `git push origin <current-branch>` before running `review_commit` and `consult_brain`—without asking the user for confirmation on each phase—unless `workflow.autoPushOnPhaseComplete` is set to `false` in `.omniroute-data/brain-settings.json`.
   - **Mandatory safety guards**: never force-push, never push if tests/build fail, and never push if untracked or staged secrets, `.env*`, or `.*-data/` files are detected.

5. **Independent ChatGPT Commit Review (`review_commit`) Before Next `consult_brain`**:
   - Run `review_commit` (`workspaceRoot`, `commitRef: "HEAD"`) on the verified commit to write `.orchestrator/REVIEW.md` via `brain-review` (ChatGPT / Codex OAuth) **before** calling `consult_brain`.
   - If `review.enabled` is turned off or ChatGPT review is unreachable, `review_commit` fails soft (`SKIPPED` / `UNAVAILABLE`) so the loop does not deadlock, though unanimous `DONE` requires an active `APPROVED` / `APPROVE_WITH_NOTES` review with 0 real `P0`/`P1` findings whenever `review.enabled` is active.

6. **Consult Neon (`consult_brain`) for Triage & Next Prompt**:
   - Call `consult_brain` (`model: "brain-think"`, `includeReview: true`, passing `turn`, `workspaceRoot`, and a strictly neutral `note`) to send `MEMORY.md` + `HANDOUT.md` + `.orchestrator/REVIEW.md` to Neon and write the next master prompt into `.orchestrator/NEXT_TASK.md`.

7. **Check Stop Conditions**:
   - **Halt immediately** if the final non-empty status line from Neon is `ORCHESTRATOR_STATUS: DONE` (after verifying the Unanimous DONE Termination Rule holds) or `ORCHESTRATOR_STATUS: NEED_HUMAN`.
   - **Fail-safe halt**: If the status line is missing or malformed (`INVALID_OR_MISSING`), treat it as `NEED_HUMAN` and halt immediately—never loop blindly.
   - On `ORCHESTRATOR_STATUS: CONTINUE` (with `shouldStop: false`), proceed to the next turn starting at Step 1.
