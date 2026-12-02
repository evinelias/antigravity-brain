---
name: brain-orchestrator
description: Autonomous worker loop for executing scoped tasks from OmniRoute's brain-combo via .orchestrator/MEMORY.md, .orchestrator/NEXT_TASK.md, and the consult_brain / consult_brain_apply MCP tools. Trigger when running the OmniRoute brain orchestration loop or continuing from NEXT_TASK.md.
---

# Brain Orchestrator Worker Loop

## 3-Agent Roles (External-First, Lightweight Monitor)
- **Antigravity IDE (Lightweight Dispatcher & Monitor)**: dispatches tasks to `consult_brain`, `consult_brain_apply`, and `review_commit`, monitors progress/verification output, writes factual `HANDOUT.md`, and commits/pushes verified phases. **Do not** manually explore, read large files, or implement code yourself when Brain Code is available—delegate implementation to `consult_brain_apply` (using the `===FILE:===` / `===PATCH:===` structured block pipeline with `contextFiles` and `verifyCmd`) and only fall back to native IDE edits if external providers are exhausted or `NEED_HUMAN` is returned.
- **Brain Think (`consult_brain` → `brain-think`)**: architecture, unbiased audits, `P0`/`P1` review triage, task scoping, and **sole authority** over `ORCHESTRATOR_STATUS`.
- **Brain Code (`consult_brain_apply` → `brain-code`)**: autonomous coding agent generating `===FILE:===` / `===PATCH:===` blocks applied transactionally with backups/rollback and `verifyCmd` auto-repair.

## Strict Worker Neutrality
- The worker MUST NEVER ask, nudge, hint, or recommend that the Brain Orchestrator return `DONE`, `CONTINUE`, or `NEED_HUMAN` in either `HANDOUT.md` or the `note` parameter of `consult_brain` / `consult_brain_apply`.
- Report strictly objective facts: files modified, commands executed, exact exit codes/outputs, observed blockers, and open questions.

## Worker Loop
Follow this strict loop on every autonomous turn (runs until `ORCHESTRATOR_STATUS: DONE` or `NEED_HUMAN`):

0. **Ensure Brain Stack & MCP Pre-Flight**:
   - Run `bun run status` (or `start.bat` / `bun run start` if offline) before calling `consult_brain` or `check_brain_status`.
   - Only halt with `NEED_HUMAN` if OmniRoute (`127.0.0.1:20128`) remains unreachable or bridge config is missing.
   - If native `consult_brain` / `check_brain_status` / `consult_brain_apply` MCP tools are not yet exposed in the current IDE session, invoke `scripts/brain-mcp.ts` via a Bun stdio MCP client (`cwd: process.cwd()`).

1. **Auto-Bootstrap & Read Shared Memory**:
   - If `.orchestrator/` (`MEMORY.md`, `HANDOUT.md`, `NEXT_TASK.md`) is missing in the active repository, **do not halt**: `consult_brain` auto-bootstraps `.orchestrator/` idempotently.
   - Read `.orchestrator/MEMORY.md` and `.orchestrator/NEXT_TASK.md` to get the current scoped assignment.

2. **Execute & Verify (Delegate Heavy Lifting to Brain Code)**:
   - Use `consult_brain` with `model: "brain-think"` for planning, reviews, and architectural decisions.
   - Use `consult_brain_apply` with `model: "brain-code"`, `contextFiles`, `verifyCmd`, and `maxRepairAttempts: 2` so Brain Code generates `===FILE:===` / `===PATCH:===` blocks, applies them transactionally with backups, and runs verification/auto-repair without consuming IDE tokens.
   - After `consult_brain_apply` returns, inspect its compact manifest / `structuredContent` (`appliedFiles`, `rejectedPaths`, `verifyStatus`) and run only minimal final verification if needed.

3. **Write Execution Report**:
   - Write an objective, concise execution report (Status, Files Created/Modified, Verification Outputs, Deviations/Blockers) identically to both `handout.md` and `.orchestrator/HANDOUT.md`.

4. **Auto-Push on Verified Phase Completion**:
   - After a phase passes all verification checks (`bun run test`, build/typecheck, and git hygiene audit) and is committed on a clean branch with a configured `origin` remote, automatically run `git push origin <current-branch>` on or before consulting the brain—without asking the user for confirmation on each phase—unless `workflow.autoPushOnPhaseComplete` is set to `false` in `.omniroute-data/brain-settings.json`.
   - **Mandatory safety guards**: never force-push, never push if tests/build fail, and never push if untracked or staged secrets, `.env*`, or `.*-data/` files are detected.

5. **Optional Independent Commit Review (`review_commit`) & Consult Brain**:
   - If `review.enabled` is turned on in the Control Panel (e.g., `brain-review` mapped to ChatGPT Web in OmniRoute), call `review_commit` (`workspaceRoot`, `commitRef: "HEAD"`) after committing & pushing. It fails soft (`SKIPPED` / `UNAVAILABLE`) so the loop never stalls.
   - Call `consult_brain` (`model: "brain-think"`, passing `turn`, `workspaceRoot`, and a strictly neutral `note`) to send `MEMORY.md` + `HANDOUT.md` + `.orchestrator/REVIEW.md` (when present) to OmniRoute and write the next master prompt into `.orchestrator/NEXT_TASK.md`.

6. **Check Stop Conditions**:
   - **Halt immediately** if the final non-empty status line is `ORCHESTRATOR_STATUS: DONE` or `ORCHESTRATOR_STATUS: NEED_HUMAN`.
   - **Fail-safe halt**: If the status line is missing or malformed (`INVALID_OR_MISSING`), treat it as `NEED_HUMAN` and halt immediately—never loop blindly.
   - On `ORCHESTRATOR_STATUS: CONTINUE` (with `shouldStop: false`), proceed to the next turn starting at Step 1.
