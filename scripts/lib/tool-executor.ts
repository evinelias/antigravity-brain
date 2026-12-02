import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import {
  BRAIN_OPENAI_TOOLS,
  normalizeModelToolResponse,
  type NormalizedToolCall,
} from "./tool-protocol.ts";
import type { ToolCallingMode } from "./settings.ts";

export const MAX_READ_BYTES = 64 * 1024;
export const MAX_READ_LINES = 400;
export const MAX_VERIFY_OUTPUT_CHARS = 4000;

export interface ToolExecutorDeps {
  resolveSafeWorkspaceReadPath: (workspaceRoot: string, relPath: string) => string;
  resolveSafeTargetPath: (workspaceRoot: string, relPath: string, allowlist?: string[]) => string;
  stageAndCommitChanges: (
    workspaceRoot: string,
    fileBlocks: Array<{ relPath: string; content: string }>,
    patchBlocks: Array<{ relPath: string; hunks: Array<{ search: string; replace: string }> }>,
    options?: { dryRun?: boolean; allowlist?: string[]; timestamp?: string; turn?: number | null }
  ) => {
    applied: Array<{ path: string; action: string; lines: number; bytes: number; backupPath?: string }>;
    rejectedPaths: Array<{ path: string; reason: string }>;
  };
  parseVerifyCommandArgv: (cmd: string) => string[];
  parseFileBlocks: (raw: string) => { blocks: Array<{ relPath: string; content: string }>; unclosedPath?: string };
  parsePatchBlocks: (raw: string) => {
    patches: Array<{ relPath: string; hunks: Array<{ search: string; replace: string }> }>;
    unclosedPath?: string;
  };
  parseOrchestratorStatus: (raw: string) => "CONTINUE" | "DONE" | "NEED_HUMAN" | "INVALID_OR_MISSING";
  evaluateStopGuardrail: (
    status: "CONTINUE" | "DONE" | "NEED_HUMAN" | "INVALID_OR_MISSING",
    turn?: number,
    maxTurns?: number
  ) => { parsedStatus: string; shouldStop: boolean; stopReason: string };
}

export interface ToolExecutionContext {
  workspaceRoot: string;
  allowlist?: string[];
  dryRun?: boolean;
  stamp: string;
  turn?: number | null;
  deps: ToolExecutorDeps;
  appliedMap: Map<string, { path: string; action: string; lines: number; bytes: number; backupPath?: string }>;
  rejectedPaths: Array<{ path: string; reason: string }>;
  lastVerifyStatus: "PASS" | "FAIL" | "SKIPPED";
  lastVerifyOutput: string;
}

export interface SingleToolResult {
  ok: boolean;
  output: string;
  errorSignature?: string;
}

export function executeToolCall(call: NormalizedToolCall, ctx: ToolExecutionContext): SingleToolResult {
  if (call.name === "read_file") {
    const relPath = String(call.arguments.path);
    try {
      const safePath = ctx.deps.resolveSafeWorkspaceReadPath(ctx.workspaceRoot, relPath);
      if (!existsSync(safePath)) {
        return { ok: false, output: `Error: File not found: ${relPath}`, errorSignature: `read_not_found:${relPath}` };
      }
      const raw = readFileSync(safePath, "utf8");
      const allLines = raw.split(/\r?\n/);
      const start = typeof call.arguments.startLine === "number" ? Math.max(1, call.arguments.startLine) : 1;
      const requestedEnd =
        typeof call.arguments.endLine === "number" ? Math.min(allLines.length, call.arguments.endLine) : allLines.length;
      const cappedEnd = Math.min(requestedEnd, start + MAX_READ_LINES - 1);
      let slice = allLines.slice(start - 1, cappedEnd).join("\n");
      let truncated = cappedEnd < requestedEnd;
      if (Buffer.byteLength(slice, "utf8") > MAX_READ_BYTES) {
        slice = slice.slice(0, MAX_READ_BYTES);
        truncated = true;
      }
      const footer = truncated
        ? `\n[TRUNCATED: showed lines ${start}-${cappedEnd} of ${allLines.length} (cap ${MAX_READ_LINES} lines / ${MAX_READ_BYTES} bytes)]`
        : "";
      return { ok: true, output: slice + footer };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, output: `Error reading '${relPath}': ${msg}`, errorSignature: `read_err:${relPath}:${msg}` };
    }
  }

  if (call.name === "apply_patch") {
    const relPath = String(call.arguments.path);
    const search = String(call.arguments.search);
    const replace = String(call.arguments.replace);
    try {
      const batch = ctx.deps.stageAndCommitChanges(
        ctx.workspaceRoot,
        [],
        [{ relPath, hunks: [{ search, replace }] }],
        {
          dryRun: ctx.dryRun,
          allowlist: ctx.allowlist,
          timestamp: ctx.stamp,
          turn: ctx.turn,
        }
      );
      if (batch.rejectedPaths.length > 0) {
        ctx.rejectedPaths.push(...batch.rejectedPaths);
        const reason = batch.rejectedPaths.map((r) => `${r.path}: ${r.reason}`).join("; ");
        return { ok: false, output: `Rejected apply_patch: ${reason}`, errorSignature: `patch_rej:${reason}` };
      }
      for (const item of batch.applied) {
        ctx.appliedMap.set(item.path, item);
      }
      return {
        ok: true,
        output: `Applied patch to ${relPath} (${batch.applied[0]?.lines ?? 0} lines${batch.applied[0]?.backupPath ? `, backup: ${batch.applied[0].backupPath}` : ""}).`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.rejectedPaths.push({ path: relPath, reason: msg });
      return { ok: false, output: `Error applying patch to '${relPath}': ${msg}`, errorSignature: `patch_err:${relPath}:${msg}` };
    }
  }

  if (call.name === "run_verify") {
    const cmd = String(call.arguments.command);
    let argv: string[];
    try {
      argv = ctx.deps.parseVerifyCommandArgv(cmd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.lastVerifyStatus = "FAIL";
      ctx.lastVerifyOutput = msg;
      return { ok: false, output: `Verification command rejected: ${msg}`, errorSignature: `verify_rej:${msg}` };
    }
    const exe = Bun.which(argv[0]) ?? argv[0];
    const res = spawnSync(exe, argv.slice(1), {
      cwd: ctx.workspaceRoot,
      shell: false,
      encoding: "utf8",
      timeout: 60_000,
    });
    const combined = ((res.stdout || "") + "\n" + (res.stderr || "")).trim().slice(-MAX_VERIFY_OUTPUT_CHARS);
    ctx.lastVerifyOutput = combined;
    if (res.status === 0) {
      ctx.lastVerifyStatus = "PASS";
      return { ok: true, output: `Verify PASS (exit 0):\n${combined}` };
    }
    ctx.lastVerifyStatus = "FAIL";
    return {
      ok: false,
      output: `Verify FAIL (exit ${res.status ?? 1}):\n${combined}`,
      errorSignature: `verify_fail:${cmd}:${res.status ?? 1}`,
    };
  }

  return { ok: false, output: `Unsupported tool: ${String((call as { name?: unknown }).name)}`, errorSignature: "unknown_tool" };
}

export interface ToolCompletionTransport {
  (opts: {
    messages: Array<Record<string, unknown>>;
    tools: unknown[];
    toolChoice: "auto";
  }): Promise<{
    text: string;
    model: string;
    elapsedMs: number;
    toolCalls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
  }>;
}

export interface ToolLoopResult {
  parsedStatus: "CONTINUE" | "DONE" | "NEED_HUMAN" | "INVALID_OR_MISSING";
  shouldStop: boolean;
  stopReason: string;
  routedModel: string;
  elapsedMs: number;
  toolSteps: number;
  applied: Array<{ path: string; action: string; lines: number; bytes: number; backupPath?: string }>;
  rejectedPaths: Array<{ path: string; reason: string }>;
  verifyStatus: "PASS" | "FAIL" | "SKIPPED";
  verifyOutput: string;
  finalText: string;
}

export async function runToolCallingLoop(options: {
  mode: Exclude<ToolCallingMode, "legacy">;
  maxToolSteps: number;
  systemPrompt: string;
  userPrompt: string;
  workspaceRoot: string;
  allowlist?: string[];
  dryRun?: boolean;
  stamp: string;
  turn?: number;
  maxTurns?: number;
  defaultModel: string;
  deps: ToolExecutorDeps;
  complete: ToolCompletionTransport;
  onProgress?: (msg: string) => void;
}): Promise<ToolLoopResult> {
  const ctx: ToolExecutionContext = {
    workspaceRoot: options.workspaceRoot,
    allowlist: options.allowlist,
    dryRun: options.dryRun,
    stamp: options.stamp,
    turn: options.turn ?? null,
    deps: options.deps,
    appliedMap: new Map(),
    rejectedPaths: [],
    lastVerifyStatus: "SKIPPED",
    lastVerifyOutput: "",
  };

  const messages: Array<Record<string, unknown>> = [
    { role: "system", content: options.systemPrompt },
    { role: "user", content: options.userPrompt },
  ];

  let routedModel = options.defaultModel;
  let totalElapsedMs = 0;
  let toolSteps = 0;
  let finalText = "";
  let lastErrorSig = "";
  let repeatedErrorCount = 0;
  let parsedStatus: ToolLoopResult["parsedStatus"] = "INVALID_OR_MISSING";
  let stopReason = "invalid_or_missing_status";
  let shouldStop = true;

  for (let step = 1; step <= options.maxToolSteps; step++) {
    options.onProgress?.(`Brain 2.0 tool step ${step}/${options.maxToolSteps}...`);
    const resp = await options.complete({
      messages,
      tools: BRAIN_OPENAI_TOOLS,
      toolChoice: "auto",
    });
    routedModel = resp.model || routedModel;
    totalElapsedMs += resp.elapsedMs || 0;

    let normalized;
    try {
      normalized = normalizeModelToolResponse({
        message: {
          content: resp.text,
          tool_calls: resp.toolCalls,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (options.mode === "native") {
        parsedStatus = "INVALID_OR_MISSING";
        shouldStop = true;
        stopReason = `invalid_tool_call: ${msg}`;
        finalText = resp.text;
        break;
      }
      messages.push({ role: "assistant", content: resp.text || "" });
      messages.push({ role: "user", content: `Tool call validation error: ${msg}. Retry with valid arguments.` });
      continue;
    }

    if (normalized.mode === "native" || (options.mode === "auto" && normalized.mode === "fallback")) {
      toolSteps += 1;
      messages.push({
        role: "assistant",
        content: normalized.textContent || null,
        tool_calls: normalized.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        })),
      });

      let stepFailedSig: string | undefined;
      for (const tc of normalized.toolCalls) {
        const res = executeToolCall(tc, ctx);
        if (!res.ok && res.errorSignature) {
          stepFailedSig = res.errorSignature;
        }
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: res.output,
        });
      }

      if (stepFailedSig) {
        repeatedErrorCount = stepFailedSig === lastErrorSig ? repeatedErrorCount + 1 : 1;
        lastErrorSig = stepFailedSig;
        if (repeatedErrorCount >= 2) {
          parsedStatus = "NEED_HUMAN";
          shouldStop = true;
          stopReason = "repeated_tool_error_circuit_breaker";
          finalText = `Circuit breaker triggered on repeated tool error: ${stepFailedSig}`;
          break;
        }
      } else {
        lastErrorSig = "";
        repeatedErrorCount = 0;
      }

      if (step === options.maxToolSteps) {
        parsedStatus = "NEED_HUMAN";
        shouldStop = true;
        stopReason = "max_tool_steps_reached";
        finalText = `Reached maxToolSteps (${options.maxToolSteps}).`;
      }
      continue;
    }

    // Text-only final response
    finalText = normalized.textContent;
    parsedStatus = options.deps.parseOrchestratorStatus(finalText);

    // In auto mode, allow legacy ===FILE:=== / ===PATCH:=== blocks if emitted
    if (options.mode === "auto") {
      const f = options.deps.parseFileBlocks(finalText);
      const p = options.deps.parsePatchBlocks(finalText);
      if ((f.blocks.length > 0 || p.patches.length > 0) && !f.unclosedPath && !p.unclosedPath) {
        if (parsedStatus !== "INVALID_OR_MISSING") {
          const legacyBatch = options.deps.stageAndCommitChanges(options.workspaceRoot, f.blocks, p.patches, {
            dryRun: options.dryRun,
            allowlist: options.allowlist,
            timestamp: options.stamp,
            turn: options.turn,
          });
          for (const item of legacyBatch.applied) ctx.appliedMap.set(item.path, item);
          ctx.rejectedPaths.push(...legacyBatch.rejectedPaths);
        }
      }
    }

    const guardrail = options.deps.evaluateStopGuardrail(parsedStatus, options.turn, options.maxTurns);
    shouldStop = guardrail.shouldStop;
    stopReason = guardrail.stopReason;
    break;
  }

  // Fail-closed if any path was rejected
  if (ctx.rejectedPaths.length > 0) {
    parsedStatus = "NEED_HUMAN";
    shouldStop = true;
    stopReason = "REJECTED_PATHS";
  }

  return {
    parsedStatus,
    shouldStop,
    stopReason,
    routedModel,
    elapsedMs: totalElapsedMs,
    toolSteps,
    applied: Array.from(ctx.appliedMap.values()),
    rejectedPaths: ctx.rejectedPaths,
    verifyStatus: ctx.lastVerifyStatus,
    verifyOutput: ctx.lastVerifyOutput,
    finalText,
  };
}
