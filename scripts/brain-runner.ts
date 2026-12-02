import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadBrainSettings, normalizeLimitValue, type BrainSettings, type LimitValue } from "./lib/settings.ts";

export const DEFAULT_MAX_TURNS = 10;

export interface RunnerConfig {
  workspace: string;
  goal?: string;
  verifyCmd?: string;
  maxTurns: LimitValue;
  maxRepair: LimitValue;
  thinkModel: string;
  codeModel: string;
  dryRun: boolean;
}

interface RunnerState {
  status: "starting" | "running" | "done" | "need_human" | "stopped" | "error";
  pid: number;
  turn: number;
  phase: string;
  lastOrchestratorStatus?: string;
  stopReason?: string;
  workspace: string;
  verifyCmd?: string;
  startedAt: string;
  updatedAt: string;
  lastError?: string;
}

interface ParsedConsultResult {
  rawText: string;
  status: string;
  shouldStop: boolean;
  stopReason: string;
}

const CALL_TIMEOUT_MS = 600_000;

function redactSecrets(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(sk|omni|AIza)[A-Za-z0-9_\-]{10,}\b/g, "[REDACTED_KEY]")
    .replace(/((?:api[_-]?key|token|secret|password|cookie)\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1[REDACTED]");
}

export function parseArgs(argv: string[], settingsOverride?: BrainSettings): RunnerConfig {
  const settings = settingsOverride ?? loadBrainSettings(path.resolve(import.meta.dir, ".."));
  const cfg: RunnerConfig = {
    workspace: process.cwd(),
    maxTurns: settings.execution.runnerMaxTurns ?? DEFAULT_MAX_TURNS,
    maxRepair: settings.execution.maxRepairAttempts ?? 2,
    thinkModel: "brain-think",
    codeModel: "brain-code",
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--workspace") cfg.workspace = path.resolve(next());
    else if (arg === "--goal") cfg.goal = next();
    else if (arg === "--verify" || arg === "--verify-cmd") cfg.verifyCmd = next();
    else if (arg === "--maxTurns" || arg === "--max-turns") {
      const rawVal = next();
      if (rawVal.trim().toLowerCase() === "unlimited") {
        cfg.maxTurns = "unlimited";
      } else {
        const parsed = normalizeLimitValue(rawVal, 1, -1);
        if (parsed === -1) {
          throw new Error(`Invalid --max-turns value: must be a positive integer or 'unlimited'`);
        }
        cfg.maxTurns = parsed;
      }
    } else if (arg === "--maxRepair" || arg === "--max-repair") {
      const rawVal = next();
      if (rawVal.trim().toLowerCase() === "unlimited") {
        cfg.maxRepair = "unlimited";
      } else {
        const parsed = normalizeLimitValue(rawVal, 0, -1);
        if (parsed === -1) {
          throw new Error(`Invalid --max-repair value: must be a non-negative integer or 'unlimited'`);
        }
        cfg.maxRepair = parsed;
      }
    } else if (arg === "--thinkModel" || arg === "--think-model") cfg.thinkModel = next();
    else if (arg === "--codeModel" || arg === "--code-model") cfg.codeModel = next();
    else if (arg === "--dryRun" || arg === "--dry-run") cfg.dryRun = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        `Usage: bun run scripts/brain-runner.ts [--workspace <dir>] [--goal <text>] [--verify <cmd>] [--maxTurns <n|unlimited> (default: ${DEFAULT_MAX_TURNS})] [--maxRepair <n|unlimited>] [--thinkModel <id>] [--codeModel <id>] [--dryRun]`
      );
      process.exit(0);
    }
  }
  return cfg;
}

export function filterExistingContextFiles(
  workspace: string,
  candidates: string[] = [".orchestrator/NEXT_TASK.md", ".orchestrator/HANDOUT.md"]
): string[] {
  return candidates.filter((rel) => fs.existsSync(path.join(workspace, rel)));
}

export interface ParsedApplyResult {
  rawText: string;
  isError: boolean;
  verifyStatus: "PASS" | "FAIL" | "SKIPPED" | "UNKNOWN";
  appliedCount: number | null;
  needHuman: boolean;
  shouldHalt: boolean;
  haltReason?: string;
}

export function parseApplyResult(result: unknown): ParsedApplyResult {
  const res = result as { isError?: boolean; structuredContent?: Record<string, unknown> } | null | undefined;
  const rawText = extractTextContent(result);
  const structured = res?.structuredContent;
  const isError = Boolean(res?.isError);

  const verifyMatch = rawText.match(/VerifyStatus\s*:\s*(PASS|FAIL|SKIPPED)/i);
  const verifyRaw = String(structured?.verifyStatus ?? verifyMatch?.[1] ?? "UNKNOWN").toUpperCase();
  const verifyStatus: ParsedApplyResult["verifyStatus"] =
    verifyRaw === "PASS" || verifyRaw === "FAIL" || verifyRaw === "SKIPPED" ? verifyRaw : "UNKNOWN";

  const appliedMatch = rawText.match(/AppliedCount\s*:\s*(\d+)/i);
  const appliedCount =
    typeof structured?.appliedCount === "number"
      ? structured.appliedCount
      : appliedMatch
      ? Number(appliedMatch[1])
      : null;

  const needHuman =
    /ORCHESTRATOR_STATUS\s*:\s*NEED_HUMAN/i.test(rawText) ||
    String(structured?.parsedStatus ?? "").toUpperCase() === "NEED_HUMAN";

  let haltReason: string | undefined;
  if (isError) haltReason = "APPLY_TOOL_ERROR";
  else if (verifyStatus === "FAIL") haltReason = "VERIFY_FAILED";
  else if (needHuman) haltReason = "NEED_HUMAN";

  return {
    rawText,
    isError,
    verifyStatus,
    appliedCount,
    needHuman,
    shouldHalt: Boolean(haltReason),
    haltReason,
  };
}

function resolveBridgePath(workspace: string): string | null {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const candidates = [
    process.env.OMNIROUTE_BRIDGE_PATH,
    path.join(workspace, ".omniroute-data", "mcp-bridge.json"),
    path.join(repoRoot, ".omniroute-data", "mcp-bridge.json"),
  ].filter((p): p is string => Boolean(p && p.trim()));

  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0] ?? null;
}

function ensureOrchestratorWorkspace(workspace: string): string {
  const orchDir = path.join(workspace, ".orchestrator");
  const historyDir = path.join(orchDir, "history");
  fs.mkdirSync(historyDir, { recursive: true });
  for (const [file, fallback] of [
    ["MEMORY.md", "# Project Memory\n"],
    ["NEXT_TASK.md", "# Next Task\n"],
    ["HANDOUT.md", "# Handout\n"],
  ] as const) {
    const target = path.join(orchDir, file);
    if (!fs.existsSync(target)) fs.writeFileSync(target, fallback, "utf8");
  }
  return orchDir;
}

function extractTextContent(result: unknown): string {
  const res = result as { content?: Array<{ type?: string; text?: string }> };
  if (!Array.isArray(res?.content)) return JSON.stringify(result ?? {});
  return res.content
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

function parseConsultResult(result: unknown): ParsedConsultResult {
  const rawText = extractTextContent(result);
  const structured = (result as { structuredContent?: Record<string, unknown> })?.structuredContent;

  const statusMatch = rawText.match(/(?:ORCHESTRATOR_STATUS|Status)\s*:\s*(CONTINUE|DONE|NEED_HUMAN|INVALID_OR_MISSING)/i);
  const shouldStopMatch = rawText.match(/ShouldStop\s*:\s*(true|false)/i);
  const stopReasonMatch = rawText.match(/StopReason\s*:\s*([^\r\n]+)/i);

  const status = String(structured?.status ?? structured?.orchestratorStatus ?? statusMatch?.[1] ?? "INVALID_OR_MISSING").toUpperCase();
  const shouldStop =
    typeof structured?.shouldStop === "boolean"
      ? structured.shouldStop
      : typeof structured?.ShouldStop === "boolean"
      ? structured.ShouldStop
      : shouldStopMatch
      ? shouldStopMatch[1].toLowerCase() === "true"
      : status !== "CONTINUE";
  const stopReason = String(structured?.stopReason ?? structured?.StopReason ?? stopReasonMatch?.[1]?.trim() ?? status);

  return { rawText, status, shouldStop, stopReason };
}

function checkAndClearStopFlag(workspace: string): boolean {
  const stopFile = path.join(workspace, ".orchestrator", "runner.stop");
  if (!fs.existsSync(stopFile)) return false;
  try { fs.unlinkSync(stopFile); } catch {}
  return true;
}

function pickArgs(schemaProps: Record<string, unknown> | undefined, values: Record<string, unknown>): Record<string, unknown> {
  if (!schemaProps) return values;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (v !== undefined && k in schemaProps) out[k] = v;
  }
  return out;
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(cfg.workspace)) {
    console.error(`[brain-runner] Workspace does not exist: ${cfg.workspace}`);
    process.exit(1);
  }

  const bridgePath = resolveBridgePath(cfg.workspace);
  const bridgeExists = Boolean(bridgePath && fs.existsSync(bridgePath));
  let bridgeValid = false;
  if (bridgeExists && bridgePath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(bridgePath, "utf8")) as Record<string, unknown>;
      bridgeValid = Boolean(parsed && (parsed.apiKey || parsed.baseUrl || parsed.url));
    } catch {
      bridgeValid = false;
    }
  }

  if (cfg.dryRun) {
    const orchExists = fs.existsSync(path.join(cfg.workspace, ".orchestrator"));
    console.log(JSON.stringify({
      dryRun: true,
      workspace: cfg.workspace,
      orchestratorExists: orchExists,
      bridgePath: bridgePath ? redactSecrets(bridgePath) : null,
      bridgeExists,
      bridgeValid,
      thinkModel: cfg.thinkModel,
      codeModel: cfg.codeModel,
      maxTurns: cfg.maxTurns ?? null,
      maxRepair: cfg.maxRepair,
      verifyCmd: cfg.verifyCmd ?? null,
      goalProvided: Boolean(cfg.goal),
    }, null, 2));
    process.exit(bridgeExists && bridgeValid ? 0 : 1);
  }

  const orchDir = ensureOrchestratorWorkspace(cfg.workspace);
  const statePath = path.join(orchDir, "runner-state.json");
  const logPath = path.join(orchDir, "history", "runner.log");

  const state: RunnerState = {
    status: "starting",
    pid: process.pid,
    turn: 0,
    phase: "init",
    workspace: cfg.workspace,
    verifyCmd: cfg.verifyCmd,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const persistState = (patch: Partial<RunnerState>) => {
    Object.assign(state, patch, { updatedAt: new Date().toISOString() });
    fs.writeFileSync(statePath, redactSecrets(JSON.stringify(state, null, 2)), "utf8");
  };

  const log = (msg: string) => {
    const line = `[${new Date().toISOString()}] ${redactSecrets(msg)}`;
    console.log(line);
    try { fs.appendFileSync(logPath, line + "\n", "utf8"); } catch {}
  };

  const brainMcpPath = path.resolve(import.meta.dir, "brain-mcp.ts");
  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", brainMcpPath],
    cwd: cfg.workspace,
    env: {
      ...process.env,
      ...(bridgePath ? { OMNIROUTE_BRIDGE_PATH: bridgePath } : {}),
    } as Record<string, string>,
  });
  const client = new Client({ name: "brain-runner", version: "1.0.0" }, { capabilities: {} });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Received ${signal}; stopping cleanly...`);
    persistState({ status: "stopped", phase: "signal", stopReason: signal });
    try { await client.close(); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    persistState({ status: "running", phase: "mcp-connect" });
    await client.connect(transport);
    const { tools } = await client.listTools();
    const schemaMap = new Map(tools.map((t) => [t.name, (t.inputSchema as { properties?: Record<string, unknown> })?.properties]));

    const statusRes = await client.callTool({
      name: "check_brain_status",
      arguments: pickArgs(schemaMap.get("check_brain_status"), { workspaceRoot: cfg.workspace, workspace: cfg.workspace }),
    });
    log(`Brain status ready: ${extractTextContent(statusRes).split(/\r?\n/)[0] ?? "ok"}`);

    const turnLimit = cfg.maxTurns === "unlimited" ? Number.POSITIVE_INFINITY : cfg.maxTurns;
    for (let turn = 1; turn <= turnLimit; turn++) {
      if (checkAndClearStopFlag(cfg.workspace)) {
        log("Stop flag detected (.orchestrator/runner.stop); exiting.");
        persistState({ status: "stopped", turn, phase: "stopped", stopReason: "runner.stop" });
        await client.close();
        process.exit(0);
      }

      persistState({ status: "running", turn, phase: "think" });
      log(`Turn ${turn}: consulting ${cfg.thinkModel}...`);

      const thinkNote = turn === 1
        ? cfg.goal ?? "Review .orchestrator/MEMORY.md and .orchestrator/HANDOUT.md and determine the next task."
        : "Review the latest .orchestrator/HANDOUT.md and continue execution or finalize if complete.";

      const thinkArgs = pickArgs(schemaMap.get("consult_brain"), {
        note: thinkNote,
        prompt: thinkNote,
        goal: thinkNote,
        model: cfg.thinkModel,
        turn,
        maxTurns: cfg.maxTurns === "unlimited" ? undefined : cfg.maxTurns,
        workspaceRoot: cfg.workspace,
        workspace: cfg.workspace,
      });

      const thinkRes = await client.callTool(
        { name: "consult_brain", arguments: thinkArgs },
        undefined,
        {
          timeout: CALL_TIMEOUT_MS,
          resetTimeoutOnProgress: true,
          onprogress: (p) => log(`Turn ${turn} [think]: ${p.message ?? `progress ${p.progress ?? ""}`}`),
        }
      );

      const parsed = parseConsultResult(thinkRes);
      log(`Turn ${turn} [think] status=${parsed.status} shouldStop=${parsed.shouldStop} reason=${parsed.stopReason}`);
      persistState({ lastOrchestratorStatus: parsed.status, stopReason: parsed.stopReason });

      if (parsed.shouldStop) {
        const exitCode = parsed.status === "DONE" ? 0 : parsed.status === "NEED_HUMAN" ? 2 : 1;
        persistState({
          status: parsed.status === "DONE" ? "done" : parsed.status === "NEED_HUMAN" ? "need_human" : "error",
          phase: "halted",
        });
        await client.close();
        process.exit(exitCode);
      }

      if (checkAndClearStopFlag(cfg.workspace)) {
        log("Stop flag detected before apply phase; exiting.");
        persistState({ status: "stopped", turn, phase: "stopped", stopReason: "runner.stop" });
        await client.close();
        process.exit(0);
      }

      persistState({ phase: "code-apply" });
      log(`Turn ${turn}: running consult_brain_apply (${cfg.codeModel})...`);
      const applyInstruction = [
        `Execute Turn ${turn} based on .orchestrator/NEXT_TASK.md and .orchestrator/HANDOUT.md.`,
        cfg.goal && turn === 1 ? `Goal: ${cfg.goal}` : undefined,
        "Prefer surgical ===PATCH:=== blocks for existing files and ===FILE:=== for new files.",
      ].filter(Boolean).join("\n");

      const contextFiles = filterExistingContextFiles(cfg.workspace, [
        ".orchestrator/NEXT_TASK.md",
        ".orchestrator/HANDOUT.md",
      ]);

      const applyArgs = pickArgs(schemaMap.get("consult_brain_apply"), {
        instruction: applyInstruction,
        note: applyInstruction,
        prompt: applyInstruction,
        model: cfg.codeModel,
        workspaceRoot: cfg.workspace,
        workspace: cfg.workspace,
        contextFiles,
        verifyCmd: cfg.verifyCmd,
        maxRepairAttempts: cfg.maxRepair,
      });

      const applyRes = await client.callTool(
        { name: "consult_brain_apply", arguments: applyArgs },
        undefined,
        {
          timeout: CALL_TIMEOUT_MS,
          resetTimeoutOnProgress: true,
          onprogress: (p) => log(`Turn ${turn} [apply]: ${p.message ?? `progress ${p.progress ?? ""}`}`),
        }
      );

      const applyParsed = parseApplyResult(applyRes);
      log(
        `Turn ${turn} [apply] summary: applied=${applyParsed.appliedCount ?? "unknown"} verify=${applyParsed.verifyStatus} isError=${applyParsed.isError} needHuman=${applyParsed.needHuman}`
      );
      if (applyParsed.shouldHalt) {
        const firstLine = applyParsed.rawText.split(/\r?\n/)[0] ?? applyParsed.haltReason ?? "apply failed";
        log(`Halting loop after Turn ${turn} [apply] (${applyParsed.haltReason}): ${firstLine}`);
        persistState({
          status: applyParsed.needHuman ? "need_human" : "error",
          phase: "apply-halted",
          lastOrchestratorStatus: applyParsed.needHuman ? "NEED_HUMAN" : undefined,
          stopReason: applyParsed.haltReason,
          lastError: applyParsed.needHuman ? undefined : redactSecrets(firstLine),
        });
        await client.close();
        process.exit(1);
      }
    }

    log(`Reached maxTurns (${cfg.maxTurns}); stopping.`);
    persistState({ status: "stopped", phase: "max-turns", stopReason: "MAX_TURNS_REACHED" });
    await client.close();
    process.exit(0);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`Fatal error: ${message}`);
    persistState({ status: "error", phase: "error", lastError: redactSecrets(message) });
    try { await client.close(); } catch {}
    process.exit(1);
  }
}

if (import.meta.main) {
  void main();
}
