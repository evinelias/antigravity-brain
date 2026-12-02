# Antigravity Brain Orchestrator

A local-first, web-first AI orchestration stack for **Antigravity IDE** ([`evinelias/antigravity-brain`](https://github.com/evinelias/antigravity-brain)). It pools external web quotas behind **OmniRoute** (`127.0.0.1:20128`), splits planning and coding across specialized models, and runs autonomous build-and-verify loops—keeping your Antigravity IDE quota near **0%**.

## One-Line Install (Copy & Run)

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/evinelias/antigravity-brain/main/install.ps1 | iex
```

**macOS / Linux (Bash):**
```bash
curl -fsSL https://raw.githubusercontent.com/evinelias/antigravity-brain/main/install.sh | bash
```

> Installs to `~/antigravity-brain` by default (override with `ANTIGRAVITY_BRAIN_DIR`), automatically installs Bun if missing, clones or updates the repo, runs `bun install`, and launches setup.

## Key Highlights

- **Web-First Quota Pooling**: Clubs **Gemini Web (`127.0.0.1:8083`)** + **Antigravity IDE** (last-resort fallback) together behind **OmniRoute** (`127.0.0.1:20128`) so routine planning, generation, and patching consume external web quota first while your IDE quota stays near **0%**.
- **Dual-Model Web Split (`brain-think` + `brain-code`)**:
  - **`brain-think`**: Routes heavy planning, architecture, and code reviews to **Gemini Web (`gemini-4-neon-thinking`, port `8083`)**.
  - **`brain-code`**: Routes fast coding and surgical patching to **Gemini Web (`gemini-4-hydrogen`, port `8083`)** with automatic failover to `gemini-4-neon-thinking`.
  - **Tier 2 Fallback**: Antigravity IDE only steps in if external Web quota is exhausted.
- **Autonomous Looped Orchestration Outside Antigravity**: Run fully autonomous plan → edit → verify → repair loops completely outside the IDE at **0% IDE quota** using the headless runner, or invoke the same orchestration from inside Antigravity via `/brain-orchestrator`.

## Architecture

- **Cross-Platform Runtime (`scripts/lib/platform.ts`, `scripts/setup.ts`)**: Shared OS-aware process, path, and binary resolution helpers powering portable setup and service management across Windows, Linux, and macOS.
- **Control Panel (`http://127.0.0.1:20129`)**: Modular 4-view sidebar dashboard (`#overview`, `#quotas`, `#routing`, `#settings`), unified Gemini Web + ChatGPT/Codex quota & usage telemetry (`GET /api/status` `quotas.geminiWeb` and `quotas.codex` with TTL cache), live Reviewer Target Model picker, and zero-config MCP key provisioning (`.omniroute-data/mcp-bridge.json`).
- **OmniRoute (`http://127.0.0.1:20128`)**: Priority router managing `brain-think` (`gemini-4-neon-thinking`), `brain-code` (`gemini-4-hydrogen` → `gemini-4-neon-thinking`), `brain-combo`, and opt-in `brain-review` (ranked Codex/ChatGPT reviewer chain), backed by:
  1. **Gemini Web (`gemini-web2api-go`)** (`127.0.0.1:8083`, `gemini-4-neon-thinking` & `gemini-4-hydrogen`)
  2. **ChatGPT / Codex OAuth** (opt-in post-commit reviewer via `brain-review`)
  3. **Antigravity IDE** (last-resort fallback when external quota is depleted)
- **MCP Server (`scripts/brain-mcp.ts`)**: Exposes `check_brain_status`, `consult_brain`, `consult_brain_apply`, and `review_commit` over stdio with streaming SSE, 5s MCP progress heartbeats, path-safe direct-to-disk writes, surgical `===PATCH:===` diffs, transactional staging/rollback with `.orchestrator/history/backups/`, and `verifyCmd` auto-repair.

## Autonomous Orchestration: Two Workflows

### 1. Standalone Headless Runner (0% IDE Quota)

Run multi-turn autonomous tasks directly from your terminal without touching Antigravity IDE quota:

```powershell
bun run scripts/brain-runner.ts --goal "Implement feature X and update docs" --verify "bun test"
```

The headless runner maintains file-backed memory in `.orchestrator/` (`MEMORY.md`, `HANDOUT.md`, `NEXT_TASK.md`), delegates thinking to `brain-think` and code generation/patching to `brain-code`, executes your `--verify` command to auto-repair failures, and loops until the orchestrator emits `ORCHESTRATOR_STATUS: DONE` or `NEED_HUMAN`.

### 2. Antigravity IDE MCP Tools (`/brain-orchestrator`)

| Tool | Purpose |
| :--- | :--- |
| `check_brain_status` | Verifies OmniRoute reachability, `mcp-bridge.json` auth, and routing combo readiness. |
| `consult_brain` | Sends `.orchestrator/MEMORY.md`, `HANDOUT.md`, and optional `REVIEW.md` to OmniRoute, writes `.orchestrator/NEXT_TASK.md`, and returns stop-guardrail metadata (`ShouldStop`, `StopReason`, `Turn`). |
| `consult_brain_apply` | Streams code generation with 5s MCP progress heartbeats, applies full-file writes and surgical `===PATCH:===` diffs directly to disk (with path-traversal protection and `.orchestrator/history/backups/`), and runs `verifyCmd` with `maxRepairAttempts` auto-repair before returning a compact manifest. |
| `review_commit` | Opt-in, fail-soft independent code reviewer (`brain-review`, e.g. ChatGPT Web in OmniRoute) that inspects deterministic local `git show` diffs and writes `.orchestrator/REVIEW.md` for `consult_brain` triage. |

## Prerequisites

- **OS**: Windows 10/11, Linux, or macOS
- **Bun** (`>= 1.1`) and **Node.js** (`>= 20`)
- Local binaries placed under `tools/` (gitignored):
  - `tools/omniroute/` (`omniroute`)
  - `tools/gemini-web2api/` (`gemini-web2api-go.exe` on Windows, `gemini-web2api-go` on Linux/macOS)

## One-Click / One-Command Quick Start

1. **Run setup for your platform** (checks prerequisites via `scripts/setup.ts` + `scripts/lib/platform.ts`, initializes `.orchestrator/`, registers `brain-orchestrator` in `~/.gemini/config/mcp_config.json` non-destructively with backup, syncs the global `/brain-orchestrator` skill, and launches the stack):
   - **Windows**: Double-click `setup.bat` (or run `powershell -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1`), and use `start.bat` / `stop.bat` to start or stop the stack.
   - **Linux / macOS**:
     ```bash
     chmod +x setup.sh && ./setup.sh
     ```
   - **Universal (Bun — Windows, Linux, or macOS)**:
     ```bash
     bun run setup   # Full cross-platform setup (add -- --allow-unverified only to bypass missing checksums)
     bun run start   # Start control panel & stack
     bun run status  # Check live service & routing status
     bun run stop    # Cleanly stop all services
     bun run test    # Run unit tests
     ```
2. Open **`http://127.0.0.1:20129`** and use the **Overview** view to connect your **Secondary Google Account B** (Gemini Web) and optionally link **ChatGPT / Codex** for post-commit code reviews.
3. Start orchestrating:
   - **Headless (0% IDE quota)**: Run `bun run scripts/brain-runner.ts --goal "..." --verify "..." --max-turns 10` (defaults to `.omniroute-data/brain-settings.json`, or pass `--max-turns unlimited` / `--max-repair unlimited`).
   - **Inside Antigravity IDE**: Click **Refresh** under **Manage MCP Servers**, then invoke `/brain-orchestrator` in any workspace.

## Customization, Quotas & Review

Use the sidebar in the Control Panel (`http://127.0.0.1:20129`) to switch between **Overview**, **Quotas**, **Routing**, and **Settings** (backed by `GET`/`POST /api/settings` and persisted in `.omniroute-data/brain-settings.json`):

- **Unified Quotas (`#quotas`)**: Side-by-side Gemini Web rate-limit/usage bars (`RPM`, `RPH`, `In-Flight`, success rate, latency, cookie/model counts) and ChatGPT/Codex connection state, token/cache usage, cost, and review call counts from `GET /api/status`.
- **Web Routing & Model Controls (`#routing`, `#settings`)**:
  - `web-only` architecture: Sign in to Gemini Web (`8083`) and route `brain-think` (`webThinkModel`, default `gemini-4-neon-thinking`) and `brain-code` (`webCodeModel`, default `gemini-4-hydrogen`, falling back to `webThinkModel`) through `gemini-web2api-go`.
- **Opt-In Post-Commit Review (`brain-review`)**: Enable `review.enabled` in **Settings**, choose `auto` (ranked chain: `gpt-6.2-sol-medium` → `gpt-6-luna-high` / `gpt-5.6-terra` / `gpt-6-luna-medium` → `codex-auto-review`) or pin a specific `codex/*` model, and let `review_commit` + `consult_brain` (`includeReview`) triage `P0`/`P1` findings into `.orchestrator/NEXT_TASK.md`.
- **Limit Controls**: Override `webThinkModel` / `webCodeModel`, set `maxRepairAttempts` (`0+` or `unlimited`, guarded by a no-op circuit breaker) and `runnerMaxTurns` (`1+` or `unlimited`), tune `requestTimeoutSec` (`30–1800`), `workflow.maxRepairDurationSec` (`30–3600`), `mcpProgressHeartbeatMs` (`1000–30000`), and opt into `workflow.autoPushOnPhaseComplete` (defaults to `false`; when enabled, pushes only clean branches after passing tests/build without force-pushing).
- **Workspace & Execution Security**: Configure `security.allowedWorkspaces` (or **Allowed Workspaces** in **Settings**) to restrict MCP workspace access; `.orchestrator/` is protected from worker writes (including symlink aliases), `readHandoutFile()` enforces canonical workspace containment, `verifyCmd` runs shell-free (`shell: false`), and multi-file edits use transactional staging with collision-free backups and rollback.

## Security & Privacy

- All services bind strictly to **`127.0.0.1`** (never `0.0.0.0`).
- **Verification & Trust Boundaries**: `verifyCmd` executes shell-free (`shell: false`) via `parseVerifyCommandArgv`, `security.allowedWorkspaces` restricts MCP workspace access, `workflow.maxRepairDurationSec` bounds autonomous repair loops (`30–3600`s, default `600`s), and `security.redactionPatterns` supports custom secret-redaction regexes with ReDoS safety filtering.
- `.env*`, `.*-data/`, `.tmp-runtime/`, `.orchestrator/history/`, and local binaries under `tools/` are excluded in `.gitignore`.
- `mcp_config.json` contains **zero raw secrets**—tokens are auto-provisioned locally in `.omniroute-data/mcp-bridge.json`.

## Troubleshooting

- **Tools missing in Antigravity IDE**: Open `…` → **MCP Servers** → **Manage MCP Servers** → **Refresh**, then start a new chat.
- **Setup dry run**: Run `powershell -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -DryRun` to preview changes without modifying `%USERPROFILE%`.
- **Clean shutdown**: Double-click `stop.bat`.

## License

MIT © 2026 evinelias (see [LICENSE](./LICENSE)).
