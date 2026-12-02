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

- **3-Tier Quota Pooling**: Clubs **Gemini Web** (`127.0.0.1:8083`) + **AI Studio** (`127.0.0.1:2048`) + **Antigravity IDE** (last-resort fallback) together behind **OmniRoute** (`127.0.0.1:20128`) so routine planning, generation, and patching consume external web quotas first while your IDE quota stays near **0%**.
- **Dual-Brain Split (`brain-think` + `brain-code`)**:
  - **`brain-think`**: Routes heavy planning, architecture, and code reviews to **Gemini Web (`gemini-4-neon-thinking`, port `8083`)**.
  - **`brain-code`**: Routes fast coding and surgical patching to **AI Studio (`gemini-4-hydrogen`, port `2048`)** with automatic failover to Gemini Web.
  - **Tier 3 Fallback**: Antigravity IDE only steps in if both external quotas are exhausted.
- **Autonomous Looped Orchestration Outside Antigravity**: Run fully autonomous plan → edit → verify → repair loops completely outside the IDE at **0% IDE quota** using the headless runner, or invoke the same orchestration from inside Antigravity via `/brain-orchestrator`.

## Architecture

- **Cross-Platform Runtime (`scripts/lib/platform.ts`, `scripts/setup.ts`)**: Shared OS-aware process, path, and binary resolution helpers powering portable setup and service management across Windows, Linux, and macOS.
- **Control Panel (`[http://127.0.0.1:20129](http://127.0.0.1:20129)`)**: Guided 1–2–3 onboarding, live service health, quota/routing telemetry (`GET /api/status` with TTL cache), and zero-config MCP key provisioning (`.omniroute-data/mcp-bridge.json`).
- **OmniRoute (`[http://127.0.0.1:20128](http://127.0.0.1:20128)`)**: Dual-combo priority failover router managing `brain-think` (planning/review via Gemini Web primary) and `brain-code` (fast coding via AI Studio primary with Gemini Web fallback), alongside `brain-combo`, across:
  1. **Gemini Web (`gemini-web2api-go`)** (`127.0.0.1:8083`, `gemini-4-neon-thinking`)
  2. **AIStudio2API** (`127.0.0.1:2048`, `gemini-4-hydrogen`, `FIRST_EVENT_TIMEOUT=15`)
  3. **Antigravity IDE** (last-resort fallback when both external quotas are depleted)
- **MCP Server (`scripts/brain-mcp.ts`)**: Exposes `check_brain_status`, `consult_brain`, and `consult_brain_apply` over stdio with streaming SSE, 5s MCP progress heartbeats, path-safe direct-to-disk writes, surgical `===PATCH:===` diffs, automatic `.orchestrator/history/backups/` snapshots, and `verifyCmd` auto-repair inside `consult_brain_apply`.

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
| `consult_brain` | Sends `.orchestrator/MEMORY.md` + `HANDOUT.md` to OmniRoute, writes `.orchestrator/NEXT_TASK.md`, and returns stop-guardrail metadata (`ShouldStop`, `StopReason`, `Turn`). |
| `consult_brain_apply` | Streams code generation with 5s MCP progress heartbeats, applies full-file writes and surgical `===PATCH:===` diffs directly to disk (with path-traversal protection and `.orchestrator/history/backups/`), and runs `verifyCmd` with `maxRepairAttempts` auto-repair before returning a compact manifest. |

## Prerequisites

- **OS**: Windows 10/11, Linux, or macOS
- **Bun** (`>= 1.1`) and **Node.js** (`>= 20`)
- Local binaries placed under `tools/` (gitignored):
  - `tools/omniroute/` (`omniroute`)
  - `tools/aistudio2api/` (`aistudio2api.exe` on Windows, `aistudio2api` on Linux/macOS)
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
2. Open **`http://127.0.0.1:20129`** and follow the **1–2–3 Guided Setup** (or open **Customize & Settings** first to choose a single-provider mode) to connect your **Secondary Google Account B**.
3. Start orchestrating:
   - **Headless (0% IDE quota)**: Run `bun run scripts/brain-runner.ts --goal "..." --verify "..." --max-turns 10` (defaults to `.omniroute-data/brain-settings.json`, or pass `--max-turns unlimited` / `--max-repair unlimited`).
   - **Inside Antigravity IDE**: Click **Refresh** under **Manage MCP Servers**, then invoke `/brain-orchestrator` in any workspace.

## Customization & Provider Modes

Open the collapsible **Customize & Settings** panel at `http://127.0.0.1:20129` (backed by `GET`/`POST /api/settings` and persisted in `.omniroute-data/brain-settings.json`):

- **Provider Modes**:
  - `web-only` *(default)*: Sign in to Gemini Web (`8083`) only and route `brain-think` (`webThinkModel`, default `gemini-4-neon-thinking`) and `brain-code` (`webCodeModel`, default `gemini-4-hydrogen`, falling back to `webThinkModel`) through `gemini-web2api-go` with zero AI Studio overhead.
  - `dual`: Use Gemini Web (`8083`) and optional AI Studio (`2048`, install via `bun run scripts/setup.ts --with-aistudio`) simultaneously with automatic fallback and configurable `thinkPrimary` / `codePrimary` routing.
  - `aistudio-only`: Use optional AI Studio (`2048`) only for both `brain-think` and `brain-code`.
- **Model & Limit Controls**: Override `webThinkModel` / `webCodeModel` / `aistudioModel`, set `maxRepairAttempts` (`0+` or `unlimited`, guarded by a no-op circuit breaker) and `runnerMaxTurns` (`1+` or `unlimited`), tune `requestTimeoutSec` (`30–1800`), `aistudioFirstEventTimeoutSec` (`5–180`, default `60`), `mcpProgressHeartbeatMs` (`1000–30000`), and toggle `workflow.autoPushOnPhaseComplete`.
- **Workspace & Execution Security**: Configure `security.allowedWorkspaces` (or **Allowed Workspaces** in the Control Panel) to restrict MCP workspace access and `security.verificationProfiles` for profile-restricted `run_verify`; `.orchestrator/` is protected from worker writes (including symlink aliases), `readHandoutFile()` enforces canonical workspace containment, `verifyCmd` runs shell-free (`shell: false`), and multi-file edits use transactional staging with collision-free backups and rollback.
- **Brain 2.0 Opt-In Native Tool Calling**: Set `workflow.toolCallingMode` (`legacy` | `auto` | `native`, default `legacy`; `auto` resolves to `legacy` in `web-only` mode), `workflow.maxToolSteps` (`1–50`, default `16`), `workflow.maxToolCalls` (`24`), `workflow.maxToolCallsPerRound` (`8`), and `workflow.toolCallingReasoningEffort` (`low` | `medium` | `high`, default `medium`); pass `protocol` to `consult_brain_apply` or `--protocol <legacy|auto|native>` to `scripts/brain-runner.ts`, and test provider compatibility via `bun run scripts/poc-tool-calling.ts --dry-run`.

## Security & Privacy

- All services bind strictly to **`127.0.0.1`** (never `0.0.0.0`).
- `.env*`, `.*-data/`, `.tmp-runtime/`, `.orchestrator/history/`, and local binaries under `tools/` are excluded in `.gitignore`.
- `mcp_config.json` contains **zero raw secrets**—tokens are auto-provisioned locally in `.omniroute-data/mcp-bridge.json`.

## Troubleshooting

- **Tools missing in Antigravity IDE**: Open `…` → **MCP Servers** → **Manage MCP Servers** → **Refresh**, then start a new chat.
- **Setup dry run**: Run `powershell -NoProfile -ExecutionPolicy Bypass -File .\setup.ps1 -DryRun` to preview changes without modifying `%USERPROFILE%`.
- **Clean shutdown**: Double-click `stop.bat`.

## License

MIT © 2026 evinelias (see [LICENSE](./LICENSE)).
