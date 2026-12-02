import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  buildApplyStructuredContent,
  createSseDeltaParser,
  evaluateStopGuardrail,
  parseFileBlocks,
  parseOrchestratorStatus,
  parsePatchBlocks,
  parseVerifyCommandArgv,
  resolveEffectiveProtocol,
  resolveSafeTargetPath,
  resolveSafeWorkspaceReadPath,
  shouldFallbackAutoNativeToLegacy,
  stageAndCommitChanges,
} from "../brain-mcp.ts";
import {
  ensureOrchestratorWorkspace as runnerEnsureOrchestratorWorkspace,
  parseApplyResult,
  parseArgs as parseRunnerArgs,
  runHeadlessLoop,
  type McpClientLike,
} from "../brain-runner.ts";
import { computeSettingsRestartRequired } from "../control-panel.ts";
import { renderControlPanelHtml } from "../control-panel-ui.ts";
import { normalizeBrainSettings } from "../lib/settings.ts";
import { executeToolCall, runToolCallingLoop, type ToolExecutionContext } from "../lib/tool-executor.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = path.resolve(".tmp-runtime", `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

const DEPS = {
  resolveSafeWorkspaceReadPath,
  resolveSafeTargetPath,
  stageAndCommitChanges,
  parseVerifyCommandArgv,
  parseFileBlocks,
  parsePatchBlocks,
  parseOrchestratorStatus,
  evaluateStopGuardrail,
};

function makeCtx(ws: string): ToolExecutionContext {
  return {
    workspaceRoot: ws,
    stamp: `test-${Date.now()}`,
    turn: 1,
    deps: DEPS,
    appliedMap: new Map(),
    rejectedPaths: [],
    lastVerifyStatus: "SKIPPED",
    lastVerifyOutput: "",
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 28: safe tool executor primitives", () => {
  test("read_file supports slicing, truncation, and blocks .env / traversal / symlinks", () => {
    const base = makeTempDir("tool-read");
    const ws = path.join(base, "ws");
    const outside = path.join(base, "outside");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "app.ts"), "line1\nline2\nline3\nline4\n", "utf8");
    fs.writeFileSync(path.join(ws, ".env"), "SECRET=abc\n", "utf8");
    fs.writeFileSync(path.join(outside, "ext.txt"), "ext\n", "utf8");
    fs.symlinkSync(outside, path.join(ws, "ext-link"), process.platform === "win32" ? "junction" : "dir");

    const ctx = makeCtx(ws);
    const sliced = executeToolCall(
      { id: "c1", name: "read_file", arguments: { path: "src/app.ts", startLine: 2, endLine: 3 } },
      ctx
    );
    expect(sliced.ok).toBe(true);
    expect(sliced.output).toBe("line2\nline3");

    const envRes = executeToolCall({ id: "c2", name: "read_file", arguments: { path: ".env" } }, ctx);
    expect(envRes.ok).toBe(false);

    const travRes = executeToolCall({ id: "c3", name: "read_file", arguments: { path: "../outside/ext.txt" } }, ctx);
    expect(travRes.ok).toBe(false);

    const symRes = executeToolCall({ id: "c4", name: "read_file", arguments: { path: "ext-link/ext.txt" } }, ctx);
    expect(symRes.ok).toBe(false);
  });

  test("apply_patch creates backups, rejects ambiguous hunks, and blocks .orchestrator writes", () => {
    const ws = makeTempDir("tool-patch");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, "math.ts"), "export const val = 1;\n", "utf8");
    fs.writeFileSync(path.join(ws, "dup.ts"), "x = 1;\nx = 1;\n", "utf8");

    const ctx = makeCtx(ws);
    const ok = executeToolCall(
      { id: "p1", name: "apply_patch", arguments: { path: "math.ts", search: "val = 1", replace: "val = 42" } },
      ctx
    );
    expect(ok.ok).toBe(true);
    expect(fs.readFileSync(path.join(ws, "math.ts"), "utf8")).toBe("export const val = 42;\n");
    expect(ctx.appliedMap.get("math.ts")?.backupPath).toBeTruthy();

    const ambig = executeToolCall(
      { id: "p2", name: "apply_patch", arguments: { path: "dup.ts", search: "x = 1;", replace: "x = 2;" } },
      ctx
    );
    expect(ambig.ok).toBe(false);
    expect(ambig.output).toMatch(/ambiguous/i);

    const orch = executeToolCall(
      { id: "p3", name: "apply_patch", arguments: { path: ".orchestrator/MEMORY.md", search: "a", replace: "b" } },
      ctx
    );
    expect(orch.ok).toBe(false);
  });

  test("run_verify restricts to approved profiles and rejects unknown profiles", () => {
    const ws = makeTempDir("tool-verify");
    const ctx = makeCtx(ws);
    ctx.verificationProfiles = { bun_ver: ["bun", "--version"] };

    const ok = executeToolCall({ id: "v1", name: "run_verify", arguments: { profile: "bun_ver" } }, ctx);
    expect(ok.ok).toBe(true);
    expect(ctx.lastVerifyStatus).toBe("PASS");

    const bad = executeToolCall({ id: "v2", name: "run_verify", arguments: { profile: "rm_rf" } }, ctx);
    expect(bad.ok).toBe(false);
    expect(bad.output).toMatch(/Unknown verification profile/);
    expect(ctx.lastVerifyStatus).toBe("FAIL");
  });

  test("list_directory and search_code explore allowed files while hiding protected/secret/escaping symlinks", () => {
    const base = makeTempDir("tool-explore");
    const ws = path.join(base, "ws");
    const outside = path.join(base, "outside");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "index.ts"), "export const magicToken = 'hello';\n", "utf8");
    fs.writeFileSync(path.join(ws, ".env"), "magicToken=secret\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "magicToken=internal\n", "utf8");
    fs.writeFileSync(path.join(outside, "ext.ts"), "magicToken=outside\n", "utf8");
    fs.symlinkSync(outside, path.join(ws, "src", "ext-link"), process.platform === "win32" ? "junction" : "dir");

    const ctx = makeCtx(ws);
    const listRes = executeToolCall({ id: "l1", name: "list_directory", arguments: { maxDepth: 3 } }, ctx);
    expect(listRes.ok).toBe(true);
    expect(listRes.output).toContain("src/index.ts");
    expect(listRes.output).not.toContain(".env");
    expect(listRes.output).not.toContain(".orchestrator");
    expect(listRes.output).not.toContain("ext-link");

    const searchRes = executeToolCall({ id: "s1", name: "search_code", arguments: { query: "magicToken" } }, ctx);
    expect(searchRes.ok).toBe(true);
    expect(searchRes.output).toContain("src/index.ts:1:");
    expect(searchRes.output).not.toContain(".env");
    expect(searchRes.output).not.toContain("MEMORY.md");
    expect(searchRes.output).not.toContain("ext.ts");
  });
});

describe("Phase 28: runToolCallingLoop & SSE delta.tool_calls", () => {
  test("executes multi-step read_file -> apply_patch -> run_verify -> Status: DONE", async () => {
    const ws = makeTempDir("loop-e2e");
    fs.writeFileSync(path.join(ws, "hello.ts"), "export const msg = 'old';\n", "utf8");

    let step = 0;
    const res = await runToolCallingLoop({
      mode: "native",
      maxToolSteps: 6,
      systemPrompt: "sys",
      userPrompt: "update hello.ts",
      workspaceRoot: ws,
      stamp: "loop1",
      defaultModel: "brain-code",
      verificationProfiles: { bun_ver: ["bun", "--version"] },
      deps: DEPS,
      complete: async () => {
        step += 1;
        if (step === 1) {
          return {
            text: "",
            model: "brain-code",
            elapsedMs: 10,
            toolCalls: [{ id: "tc1", function: { name: "read_file", arguments: '{"path":"hello.ts"}' } }],
          };
        }
        if (step === 2) {
          return {
            text: "",
            model: "brain-code",
            elapsedMs: 10,
            toolCalls: [
              {
                id: "tc2",
                function: {
                  name: "apply_patch",
                  arguments: JSON.stringify({ path: "hello.ts", search: "'old'", replace: "'new'" }),
                },
              },
            ],
          };
        }
        if (step === 3) {
          return {
            text: "",
            model: "brain-code",
            elapsedMs: 10,
            toolCalls: [{ id: "tc3", function: { name: "run_verify", arguments: '{"profile":"bun_ver"}' } }],
          };
        }
        return {
          text: "Updated hello.ts and verified.\nORCHESTRATOR_STATUS: DONE",
          model: "brain-code",
          elapsedMs: 10,
        };
      },
    });

    expect(res.parsedStatus).toBe("DONE");
    expect(res.toolSteps).toBe(3);
    expect(res.verifyStatus).toBe("PASS");
    expect(res.applied).toHaveLength(1);
    expect(fs.readFileSync(path.join(ws, "hello.ts"), "utf8")).toBe("export const msg = 'new';\n");
  });

  test("halts on maxToolSteps cap, repeated-error circuit breaker, and rejectedPaths fail-closed", async () => {
    const ws = makeTempDir("loop-guards");
    fs.writeFileSync(path.join(ws, "a.ts"), "a\n", "utf8");

    // 1. maxToolSteps cap
    const capped = await runToolCallingLoop({
      mode: "native",
      maxToolSteps: 2,
      systemPrompt: "sys",
      userPrompt: "loop",
      workspaceRoot: ws,
      stamp: "cap",
      defaultModel: "brain-code",
      verificationProfiles: { bun_ver: ["bun", "--version"] },
      deps: DEPS,
      complete: async () => ({
        text: "",
        model: "brain-code",
        elapsedMs: 5,
        toolCalls: [{ id: "t1", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
      }),
    });
    expect(capped.parsedStatus).toBe("NEED_HUMAN");
    expect(capped.stopReason).toBe("max_tool_steps_reached");

    // 2. repeated-error circuit breaker
    const breaker = await runToolCallingLoop({
      mode: "native",
      maxToolSteps: 5,
      systemPrompt: "sys",
      userPrompt: "missing",
      workspaceRoot: ws,
      stamp: "brk",
      defaultModel: "brain-code",
      verificationProfiles: { bun_ver: ["bun", "--version"] },
      deps: DEPS,
      complete: async () => ({
        text: "",
        model: "brain-code",
        elapsedMs: 5,
        toolCalls: [{ id: "t2", function: { name: "read_file", arguments: '{"path":"nope.ts"}' } }],
      }),
    });
    expect(breaker.parsedStatus).toBe("NEED_HUMAN");
    expect(breaker.stopReason).toBe("repeated_tool_error_circuit_breaker");

    // 3. rejectedPaths fail-closed even when model later says DONE
    let s = 0;
    const rej = await runToolCallingLoop({
      mode: "native",
      maxToolSteps: 5,
      systemPrompt: "sys",
      userPrompt: "rej",
      workspaceRoot: ws,
      stamp: "rej",
      defaultModel: "brain-code",
      verificationProfiles: { bun_ver: ["bun", "--version"] },
      deps: DEPS,
      complete: async () => {
        s += 1;
        if (s === 1) {
          return {
            text: "",
            model: "brain-code",
            elapsedMs: 5,
            toolCalls: [
              {
                id: "t3",
                function: {
                  name: "apply_patch",
                  arguments: '{"path":".env","search":"x","replace":"y"}',
                },
              },
            ],
          };
        }
        return { text: "All done!\nORCHESTRATOR_STATUS: DONE", model: "brain-code", elapsedMs: 5 };
      },
    });
    expect(rej.parsedStatus).toBe("NEED_HUMAN");
    expect(rej.stopReason).toBe("REJECTED_PATHS");
    expect(rej.rejectedPaths.length).toBeGreaterThan(0);
  });

  test("auto mode accepts fallback ===TOOL_CALL:=== and legacy ===FILE:=== blocks", async () => {
    const ws = makeTempDir("loop-auto");
    fs.writeFileSync(path.join(ws, "b.ts"), "old\n", "utf8");

    let step = 0;
    const autoRes = await runToolCallingLoop({
      mode: "auto",
      maxToolSteps: 4,
      systemPrompt: "sys",
      userPrompt: "auto",
      workspaceRoot: ws,
      stamp: "auto",
      defaultModel: "brain-code",
      verificationProfiles: { bun_ver: ["bun", "--version"] },
      deps: DEPS,
      complete: async () => {
        step += 1;
        if (step === 1) {
          return {
            text: '===TOOL_CALL:===\n{"name":"read_file","arguments":{"path":"b.ts"}}\n===END_TOOL_CALL===',
            model: "brain-code",
            elapsedMs: 5,
          };
        }
        return {
          text: "===FILE: c.ts===\nexport const c = 1;\n===END_FILE===\nORCHESTRATOR_STATUS: DONE",
          model: "brain-code",
          elapsedMs: 5,
        };
      },
    });
    expect(autoRes.parsedStatus).toBe("DONE");
    expect(autoRes.toolSteps).toBe(1);
    expect(fs.readFileSync(path.join(ws, "c.ts"), "utf8")).toBe("export const c = 1;\n");
  });

  test("createSseDeltaParser reassembles incremental delta.tool_calls across chunks", () => {
    const enc = new TextEncoder();
    const parser = createSseDeltaParser("brain-code");
    parser.push(
      enc.encode(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"read_","arguments":"{\\"path\\":"}}]}}]}\n'
      )
    );
    parser.push(
      enc.encode(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"file","arguments":"\\"a.ts\\"}"}}]}}]}\ndata: [DONE]\n'
      )
    );
    const parsed = parser.finish();
    expect(parsed.hasToolCalls).toBe(true);
    expect(parsed.toolCalls).toEqual([
      { id: "call_9", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
    ]);
  });

  test("settings sanitization, restartRequired=false, and UI script syntax for toolCallingMode", () => {
    const s = normalizeBrainSettings({
      workflow: { toolCallingMode: "auto", maxToolSteps: 99, toolCallingReasoningEffort: "invalid" },
    });
    expect(s.workflow.toolCallingMode).toBe("auto");
    expect(s.workflow.maxToolSteps).toBe(50);
    expect(s.workflow.toolCallingReasoningEffort).toBe("medium");

    const defaults = normalizeBrainSettings({});
    expect(defaults.execution.aistudioFirstEventTimeoutSec).toBe(60);
    expect(defaults.workflow.maxToolSteps).toBe(16);
    expect(defaults.workflow.toolCallingReasoningEffort).toBe("medium");

    expect(resolveEffectiveProtocol("auto", "web-only", "auto")).toBe("legacy");
    expect(resolveEffectiveProtocol("auto", "dual", "legacy")).toBe("native");
    expect(resolveEffectiveProtocol("auto", "aistudio-only", "legacy")).toBe("native");

    const prev = normalizeBrainSettings({});
    expect(computeSettingsRestartRequired(prev, s, true)).toEqual([]);

    const html = renderControlPanelHtml();
    expect(html).toContain("setToolCallingMode");
    expect(html).toContain("setMaxToolSteps");
    expect(html).toContain("setToolCallingReasoningEffort");
    const scriptMatches = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/gi));
    for (const m of scriptMatches) {
      expect(() => new Function(m[1])).not.toThrow();
    }
  });
});

describe("Phase 30 & 30b: protected-prefix symlink guard, runner bootstrap, and tool-call budgets", () => {
  test("resolveSafeTargetPath blocks symlinks inside workspace pointing to .orchestrator or .env", () => {
    const ws = makeTempDir("prot-sym");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "mem\n", "utf8");
    fs.writeFileSync(path.join(ws, ".env"), "SECRET=1\n", "utf8");

    fs.symlinkSync(path.join(ws, ".orchestrator"), path.join(ws, "src", "state"), process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveSafeTargetPath(ws, "src/state/MEMORY.md")).toThrow(/Protected path/i);

    try {
      fs.symlinkSync(path.join(ws, ".env"), path.join(ws, "src", "leak.txt"), "file");
      expect(() => resolveSafeTargetPath(ws, "src/leak.txt")).toThrow(/Protected env/i);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EACCES") throw err;
    }
  });

  test("brain-runner ensureOrchestratorWorkspace rejects symlinked .orchestrator escaping workspace", () => {
    const base = makeTempDir("runner-orch-sym");
    const ws = path.join(base, "ws");
    const outside = path.join(base, "outside");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(ws, ".orchestrator"), process.platform === "win32" ? "junction" : "dir");

    expect(() => runnerEnsureOrchestratorWorkspace(ws)).toThrow(/escapes/i);
  });

  test("runToolCallingLoop enforces maxToolCallsPerRound & maxToolCalls and brain-runner fails closed", async () => {
    const ws = makeTempDir("tool-budget");
    fs.writeFileSync(path.join(ws, "a.ts"), "a\n", "utf8");

    const perRound = await runToolCallingLoop({
      mode: "native",
      maxToolSteps: 5,
      maxToolCalls: 10,
      maxToolCallsPerRound: 1,
      systemPrompt: "sys",
      userPrompt: "budget",
      workspaceRoot: ws,
      stamp: "b1",
      defaultModel: "brain-code",
      deps: DEPS,
      complete: async () => ({
        text: "",
        model: "brain-code",
        elapsedMs: 5,
        toolCalls: [
          { id: "t1", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
          { id: "t2", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
        ],
      }),
    });
    expect(perRound.stopReason).toBe("TOOL_CALL_BUDGET_EXCEEDED");
    expect(perRound.shouldStop).toBe(true);

    const cumulative = await runToolCallingLoop({
      mode: "native",
      maxToolSteps: 5,
      maxToolCalls: 1,
      maxToolCallsPerRound: 4,
      systemPrompt: "sys",
      userPrompt: "budget2",
      workspaceRoot: ws,
      stamp: "b2",
      defaultModel: "brain-code",
      deps: DEPS,
      complete: async () => ({
        text: "",
        model: "brain-code",
        elapsedMs: 5,
        toolCalls: [{ id: "t1", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
      }),
    });
    expect(cumulative.stopReason).toBe("TOOL_CALL_BUDGET_EXCEEDED");
    expect(cumulative.toolCallsUsed).toBe(1);

    const parsed = parseApplyResult({
      content: [{ type: "text", text: "Status: CONTINUE" }],
      structuredContent: {
        parsedStatus: "CONTINUE",
        shouldStop: true,
        stopReason: "TOOL_CALL_BUDGET_EXCEEDED",
      },
    });
    expect(parsed.shouldHalt).toBe(true);
    expect(parsed.haltReason).toBe("TOOL_CALL_BUDGET_EXCEEDED");
  });
});

describe("Phase 29: Brain 2.0 runner integration & structuredContent parity", () => {
  test("brain-runner parseArgs accepts --protocol legacy|auto|native and rejects invalid values", () => {
    expect(parseRunnerArgs([]).protocol).toBeUndefined();
    expect(parseRunnerArgs(["--protocol", "legacy"]).protocol).toBe("legacy");
    expect(parseRunnerArgs(["--protocol", "auto"]).protocol).toBe("auto");
    expect(parseRunnerArgs(["--protocol", "native"]).protocol).toBe("native");
    expect(() => parseRunnerArgs(["--protocol", "bogus"])).toThrow(/Invalid --protocol/);
  });

  test("runHeadlessLoop forwards protocol, fails closed on Brain 2.0 stop reasons, and persists protocolUsed & toolSteps", async () => {
    for (const reason of ["REJECTED_PATHS", "TOOL_STEP_LIMIT", "TOOL_ERROR_CIRCUIT_BREAKER"] as const) {
      const ws = makeTempDir(`runner-b2-${reason}`);
      fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
      fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "# Memory\n", "utf8");
      fs.writeFileSync(path.join(ws, ".orchestrator", "NEXT_TASK.md"), "# Task\n", "utf8");
      fs.writeFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "# Handout\n", "utf8");

      let forwardedProtocol: unknown;
      const states: Array<{ status?: string; stopReason?: string }> = [];
      const mockClient: McpClientLike = {
        async callTool({ name, arguments: args }) {
          if (name === "consult_brain") {
            return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false" }] };
          }
          if (name === "consult_brain_apply") {
            forwardedProtocol = args?.protocol;
            return {
              content: [{ type: "text", text: "Status: CONTINUE\nAppliedCount: 1\nVerifyStatus: PASS" }],
              structuredContent: {
                parsedStatus: "CONTINUE",
                shouldStop: true,
                stopReason: reason,
                appliedCount: 1,
                appliedFiles: ["src/a.ts"],
                rejectedCount: reason === "REJECTED_PATHS" ? 1 : 0,
                rejectedPaths: reason === "REJECTED_PATHS" ? [".env: blocked"] : [],
                verifyStatus: "PASS",
                verifyPassed: true,
                repairAttempts: 0,
                protocolUsed: "native",
                toolSteps: 4,
              },
            };
          }
          throw new Error(`Unexpected tool: ${name}`);
        },
      };

      const cfg = parseRunnerArgs(["--workspace", ws, "--protocol", "native", "--max-turns", "5"]);
      const exitCode = await runHeadlessLoop(cfg, mockClient, new Map(), {
        log: () => {},
        persistState: (p) => states.push({ status: p.status, stopReason: p.stopReason }),
      });
      expect(forwardedProtocol).toBe("native");
      expect(exitCode).toBe(1);
      expect(states[states.length - 1]).toEqual({ status: "error", stopReason: reason });

      const handout = fs.readFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "utf8");
      expect(handout).toContain("Protocol Used**: native");
      expect(handout).toContain("Tool Steps**: 4");
      expect(handout).toContain(`Stop Reason**: ${reason}`);
    }
  });

  test("buildApplyStructuredContent provides parity between legacy and native paths", () => {
    const legacy = buildApplyStructuredContent({
      parsedStatus: "CONTINUE",
      shouldStop: false,
      stopReason: "continue",
      appliedFiles: ["src/a.ts"],
      rejectedPaths: [],
      verifyStatus: "PASS",
      repairAttempts: 1,
      protocolUsed: "legacy",
      toolSteps: 0,
    });
    const native = buildApplyStructuredContent({
      parsedStatus: "DONE",
      shouldStop: true,
      stopReason: "status_done",
      appliedFiles: ["src/a.ts"],
      rejectedPaths: [],
      verifyStatus: "PASS",
      repairAttempts: 0,
      protocolUsed: "native",
      toolSteps: 3,
    });

    expect(Object.keys(legacy).sort()).toEqual(Object.keys(native).sort());
    expect(legacy.protocolUsed).toBe("legacy");
    expect(legacy.toolSteps).toBe(0);
    expect(native.protocolUsed).toBe("native");
    expect(native.toolSteps).toBe(3);

    const parsed = parseApplyResult({ content: [], structuredContent: native });
    expect(parsed.protocolUsed).toBe("native");
    expect(parsed.toolSteps).toBe(3);
  });

  test("Phase 31: shouldFallbackAutoNativeToLegacy falls back for auto on 504/timeout/zero-tools and fails closed for explicit native", () => {
    expect(
      shouldFallbackAutoNativeToLegacy({
        requestedProtocol: "auto",
        effectiveProtocol: "native",
        error: new Error("HTTP 504 Gateway Timeout: FIRST_EVENT_TIMEOUT"),
        appliedCount: 0,
      }).fallback
    ).toBe(true);

    expect(
      shouldFallbackAutoNativeToLegacy({
        requestedProtocol: "auto",
        effectiveProtocol: "native",
        toolCallsUsed: 0,
        appliedCount: 0,
      }).fallback
    ).toBe(true);

    expect(
      shouldFallbackAutoNativeToLegacy({
        requestedProtocol: "native",
        effectiveProtocol: "native",
        error: new Error("HTTP 504 Gateway Timeout"),
        appliedCount: 0,
      }).fallback
    ).toBe(false);

    expect(
      shouldFallbackAutoNativeToLegacy({
        requestedProtocol: "auto",
        effectiveProtocol: "native",
        error: new Error("HTTP 504 Gateway Timeout"),
        appliedCount: 1,
      }).fallback
    ).toBe(false);
  });
});
