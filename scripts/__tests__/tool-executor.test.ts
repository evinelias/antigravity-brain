import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  createSseDeltaParser,
  evaluateStopGuardrail,
  parseFileBlocks,
  parseOrchestratorStatus,
  parsePatchBlocks,
  parseVerifyCommandArgv,
  resolveSafeTargetPath,
  resolveSafeWorkspaceReadPath,
  stageAndCommitChanges,
} from "../brain-mcp.ts";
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

  test("run_verify runs shell-free commands and rejects metacharacters", () => {
    const ws = makeTempDir("tool-verify");
    const ctx = makeCtx(ws);
    const ok = executeToolCall({ id: "v1", name: "run_verify", arguments: { command: "bun --version" } }, ctx);
    expect(ok.ok).toBe(true);
    expect(ctx.lastVerifyStatus).toBe("PASS");

    const bad = executeToolCall({ id: "v2", name: "run_verify", arguments: { command: "bun --version && echo hi" } }, ctx);
    expect(bad.ok).toBe(false);
    expect(ctx.lastVerifyStatus).toBe("FAIL");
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
            toolCalls: [{ id: "tc3", function: { name: "run_verify", arguments: '{"command":"bun --version"}' } }],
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
    const s = normalizeBrainSettings({ workflow: { toolCallingMode: "auto", maxToolSteps: 99 } });
    expect(s.workflow.toolCallingMode).toBe("auto");
    expect(s.workflow.maxToolSteps).toBe(25);

    const prev = normalizeBrainSettings({});
    expect(computeSettingsRestartRequired(prev, s, true)).toEqual([]);

    const html = renderControlPanelHtml();
    expect(html).toContain("setToolCallingMode");
    expect(html).toContain("setMaxToolSteps");
    const scriptMatches = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/gi));
    for (const m of scriptMatches) {
      expect(() => new Function(m[1])).not.toThrow();
    }
  });
});
