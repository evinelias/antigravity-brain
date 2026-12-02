# Project Memory

## Project Stack
- **Runtime**: Bun (`>= 1.1`) + Node.js (`>= 20`, for OmniRoute runtime) across Windows, Linux, and macOS
- **Cross-Platform Helpers**: `scripts/lib/platform.ts`, `scripts/setup.ts` (auto-installs `omniroute` via `bun add` and downloads `AIStudio2API` / `gemini-web2api-go` from GitHub Releases), plus `install.ps1` / `install.sh` one-line installers
- **Control Panel**: `scripts/control-panel.ts` (`Bun.serve` on `http://127.0.0.1:20129`) + `scripts/control-panel-ui.ts` (`renderControlPanelHtml()` dark/glass UI with guided onboarding & progressive disclosure)
- **Orchestrator**: OmniRoute (`3.8.54`, local install in `tools/omniroute/`, `http://127.0.0.1:20128`)
- **Web Providers**:
  - `AIStudio2API` (`v0.3.16`, `tools/aistudio2api/`, `http://127.0.0.1:2048`, data in `.aistudio2api-data/`)
  - `gemini-web2api-go` (`v4.33.1`, `tools/gemini-web2api/`, `http://127.0.0.1:8083`, config/DB in `.gemini-web2api-data/`)
- **Routing Strategy**: Dual-combo Web-first routing inside OmniRoute:
  - `brain-think`: `gemini-web2api-go` (`gemini-4-neon-thinking`) primary → `AIStudio2API` (`gemini-4-hydrogen`) fallback
  - `brain-code`: `AIStudio2API` (`gemini-4-hydrogen`) primary → `gemini-web2api-go` (`gemini-4-neon-thinking`) fallback
  - `brain-combo`: backward-compatible alias (`gemini-4-neon-thinking` → `gemini-4-hydrogen`)
- **Live Telemetry**: `GET http://127.0.0.1:20129/api/status` aggregates upstream status/telemetry concurrently via `Promise.allSettled` (`2500 ms` timeout) with a `4000 ms` TTL cache + in-flight deduplication (`?fresh=1` bypass) and `routingState` (`PRIMARY` / `FALLBACK` / `UNAVAILABLE`).
- **MCP Server**: TypeScript (`scripts/brain-mcp.ts`) using `@modelcontextprotocol/sdk` (`StdioServerTransport`) and `zod` (auto-reads `.omniroute-data/mcp-bridge.json`, streams via `streamOmniRouteCompletion` with `5000 ms` MCP progress heartbeats and `300s` timeout, and provides `check_brain_status`, `consult_brain`, and `consult_brain_apply` with `===FILE:===`/`===PATCH:===`, `verifyCmd` auto-repair, and `.orchestrator/history/backups/`).
- **Headless Runner**: `scripts/brain-runner.ts` executes the full `brain-think → brain-code → verifyCmd` loop outside Antigravity IDE (0% IDE quota).

## Architecture Decisions
- **Localhost-only binding**: All services bind strictly to `127.0.0.1` (`20129`, `20128`, `2048`, `8083`, `9225` temporary Chrome CDP), never `0.0.0.0`.
- **Repo-isolated runtime**: All binaries, data dirs (`.omniroute-data/`, `.aistudio2api-data/`, `.gemini-web2api-data/`), temp files (`.tmp-runtime/`), browser login profile (`.tmp-runtime/gemini-login-profile`), logs, and caches stay inside the repository root.
- **Zero-config MCP bridge**: `control-panel.ts` auto-mints an `antigravity-mcp` key in OmniRoute and writes `.omniroute-data/mcp-bridge.json`; `brain-mcp.ts` reads it automatically without storing secrets in `mcp_config.json`.
- **File-backed memory loop**: State is passed via `.orchestrator/MEMORY.md`, `.orchestrator/NEXT_TASK.md`, and `handout.md` / `.orchestrator/HANDOUT.md`, with timestamped snapshots archived in `.orchestrator/history/`.

## Active Constraints
- Keep all runtime downloads, caches, SQLite DBs, and temp files strictly inside the repository root (`.tmp-runtime/`, `.*-data/`, `tools/`).
- Do NOT log into Google accounts automatically, scrape external browser cookies, or touch Antigravity OAuth/settings.
- Do NOT enable OmniRoute's built-in admin MCP or MITM/TPROXY modes.
- Never commit `.env`, `.env.*`, `.*-data/`, `.orchestrator/history/*`, or raw API/admin tokens/passwords/cookies.
- Strict worker neutrality: workers report objective facts only and never nudge `ORCHESTRATOR_STATUS`.
- Auto-Push Policy: After any verified phase commit on a clean branch with a configured `origin` remote, automatically run `git push origin <branch>` on or before consulting the brain (unless `workflow.autoPushOnPhaseComplete` is `false` in `.omniroute-data/brain-settings.json`). Never force-push or push failing/dirty-secret trees.

## Completed Milestones
- Phases 1–4: Scaffolded MCP server, launchers, Control Panel (`127.0.0.1:20129`), `start.bat`/`stop.bat`, and verified end-to-end `consult_brain` loop.
- Phases 5–8: Consolidated `.aistudio2api-data/.env` (`FIRST_EVENT_TIMEOUT=15`), added dashboard quota/routing telemetry, cross-repo `.orchestrator/` auto-bootstrap, streaming `consult_brain_apply` with 5s MCP progress heartbeats, and `request_timeout_sec: 300`.
- Phases 9–10: Built dark/glass `control-panel-ui.ts`, `setup.ps1`/`setup.bat`, dual-combo `brain-think`/`brain-code` routing, `===PATCH:===` surgical diffs, and `verifyCmd` auto-repair.
- Phases 11–14: Added headless `scripts/brain-runner.ts`, cross-platform `scripts/lib/platform.ts` + `scripts/setup.ts` (GitHub Release binary auto-download), `install.ps1`/`install.sh` one-liners, cached OmniRoute cookie, `idleTimeout: 120`, and AI Studio auth directory sync.
- Phases 15–16: Enforced strict worker neutrality (`SKILL.md` + `sanitizeWorkerNote`), added `computeComboRoutingState` + `bun test` suite (`scripts/__tests__/brain-system.test.ts`), and completed open-source repo hygiene cleanup.
- Phase 17: Added MIT `LICENSE` (`Copyright (c) 2026 evinelias`), `"license": "MIT"` in `package.json`, `## License` in `README.md`, and squashed local git history to a single clean public-release commit.
- Phase 18: Removed duplicate `resolveProviderBinary` in `scripts/setup.ts`, added pinned provider tags/atomic temp downloads/SHA-256 verification, passed `contextFiles` and `parseApplyResult` + finite default `maxTurns` in `scripts/brain-runner.ts`, added canonical symlink validation to `resolveSafeTargetPath` in `scripts/brain-mcp.ts`, and added `"test": "bun test"` in `package.json`.
- Phase 20: Added centralized `.omniroute-data/brain-settings.json` persistence (`scripts/lib/settings.ts`), `/api/settings` + provider mode awareness (`dual`, `web-only`, `aistudio-only`) in `scripts/control-panel.ts`, dynamic settings + `"unlimited"` repair/turn limits with no-op circuit breaker in `scripts/brain-mcp.ts` & `scripts/brain-runner.ts`, and the Auto-Push on Verified Phase Completion rule in `SKILL.md`.
- Phase 21: Upgraded `scripts/control-panel-ui.ts` with a collapsible `Customize & Settings` panel wired to `/api/settings`, `"unlimited"` retry/turn toggles, `restartRequired` banner, provider-mode-aware onboarding/cards, and client JS syntax tests.
- Phase 22: Added `scripts/__tests__/settings-and-routing.test.ts` (settings persistence/sanitization, provider modes, `computeSettingsRestartRequired`, `shouldTripRepairCircuitBreaker`), synced `README.md` with Phases 20–21, and added `.github/workflows/ci.yml`.
- Phase 23: Added `structuredContent` + multi-hop symlink cycle detection (`canonicalizeWithNearestAncestor`) in `scripts/brain-mcp.ts`, fixed `Status: NEED_HUMAN` parsing + post-apply `HANDOUT.md` persistence (`writeRunnerHandout`, `runHeadlessLoop`) in `scripts/brain-runner.ts`, enforced fail-closed SHA-256 verification (`--allow-unverified` opt-in) in `scripts/setup.ts`, and added `scripts/__tests__/review-fixes.test.ts`.
- Phase 24: Hardened `parseApplyResult()` and `runHeadlessLoop()` in `scripts/brain-runner.ts` to honor `structuredContent.shouldStop`/`stopReason`, fail closed on `INVALID_OR_MISSING` status, and treat `VerifyStatus: UNKNOWN` (or non-`PASS`) as failure when `verifyCmd` is requested and files were applied.
- Phase 25: Updated `parseApplyResult()` and `runHeadlessLoop()` in `scripts/brain-runner.ts` so text-only `Status: DONE` halts cleanly (`status: "done"` unless verification failed) and `max_turns_reached` persists `status: "stopped"` instead of `"error"`.
- Phase 26: Hardened `scripts/brain-mcp.ts` & `scripts/lib/settings.ts` with workspace root allowlisting (`resolveApprovedWorkspaceRoot`, `security.allowedWorkspaces`), `.orchestrator` protection & canonical handout/orchestrator path checks, shell-free `parseVerifyCommandArgv` (`shell: false`), pre-write `INVALID_OR_MISSING` status gating, `rejectedCount`/`rejectedPaths` in `structuredContent`, ambiguous multi-match hunk rejection, and transactional `stageAndCommitChanges` with collision-free backups & rollback.
- Phase 27: Added SSE resilience (`createSseDeltaParser`, `parseSseStream`) in `scripts/brain-mcp.ts`, `rejectedCount`/`rejectedPaths` fail-closed handling + `finally` cleanup in `scripts/brain-runner.ts`, `Allowed Workspaces` textarea in `scripts/control-panel-ui.ts`, Brain 2.0 `tool_calls` PoC (`scripts/lib/tool-protocol.ts`, `scripts/poc-tool-calling.ts`), and `scripts/__tests__/reliability-and-protocol.test.ts`.
- Phase 28: Implemented opt-in Brain 2.0 native tool-calling execution loop (`scripts/lib/tool-executor.ts`, `workflow.toolCallingMode` `"legacy"|"auto"|"native"` + `maxToolSteps` in `scripts/lib/settings.ts` & `control-panel-ui.ts`, incremental `delta.tool_calls` SSE reassembly + `protocol` parameter on `consult_brain_apply` in `scripts/brain-mcp.ts`, and `scripts/__tests__/tool-executor.test.ts`).
- Phase 29: Added `structuredContent` parity (`buildApplyStructuredContent`, `protocolUsed`, `toolSteps`) in `scripts/brain-mcp.ts`, `--protocol` CLI flag & Brain 2.0 stop-reason fail-closed handling + handout fields in `scripts/brain-runner.ts`, regression tests, and `README.md`/`SKILL.md` sync.
- Phase 30 & 30b: Fixed canonical protected-prefix symlink bypass in `resolveSafeTargetPath`/`resolveSafeWorkspaceReadPath` and `ensureOrchestratorWorkspace` in `scripts/brain-runner.ts`, restricted `run_verify` to `security.verificationProfiles`, added `list_directory` & `search_code` tools + `maxToolCalls`/`maxToolCallsPerRound` budgets, raised default `aistudioFirstEventTimeoutSec` to `60` and `maxToolSteps` to `16`, added `toolCallingReasoningEffort: "medium"` for Brain 2.0 tool rounds, and resolved `auto` protocol to `legacy` in `web-only` mode.
