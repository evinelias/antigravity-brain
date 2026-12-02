import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createSseDeltaParser, parseSseStream } from "../brain-mcp.ts";
import {
  parseApplyResult,
  parseArgs as parseRunnerArgs,
  runHeadlessLoop,
  type McpClientLike,
} from "../brain-runner.ts";
import { renderControlPanelHtml } from "../control-panel-ui.ts";
import { loadBrainSettings, normalizeBrainSettings, saveBrainSettings } from "../lib/settings.ts";
import { BRAIN_OPENAI_TOOLS, normalizeModelToolResponse } from "../lib/tool-protocol.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = path.resolve(".tmp-runtime", `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 27 (C.9): SSE streaming resilience", () => {
  test("handles multi-byte UTF-8 split across chunks, partial SSE lines, keepalives, malformed JSON, and EOF flush", async () => {
    const warnings: string[] = [];
    const encoder = new TextEncoder();

    const frame1 = `data: ${JSON.stringify({ model: "neon-v1", choices: [{ delta: { content: "Hello " } }] })}\n`;
    const frame2 = `: keepalive comment\n\ndata: {bad json\n`;
    const emojiJson = `data: ${JSON.stringify({ choices: [{ delta: { content: "🚀 world" } }] })}\n`;
    const emojiBytes = encoder.encode(emojiJson);
    const emojiMid = emojiJson.indexOf("🚀") + 2; // Split inside 4-byte UTF-8 sequence

    const frame4 = `data: ${JSON.stringify({ choices: [{ delta: { content: "!" } }] })}`; // No trailing newline -> flushed at EOF

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(frame1.slice(0, 12)));
        controller.enqueue(encoder.encode(frame1.slice(12) + frame2));
        controller.enqueue(emojiBytes.slice(0, emojiMid));
        controller.enqueue(emojiBytes.slice(emojiMid));
        controller.enqueue(encoder.encode(frame4));
        controller.close();
      },
    });

    const parsed = await parseSseStream(stream, "fallback-model", (m) => warnings.push(m));
    expect(parsed.text).toBe("Hello 🚀 world!");
    expect(parsed.model).toBe("neon-v1");
    expect(parsed.malformedFrames).toBe(1);
    expect(warnings).toHaveLength(1);
  });

  test("stops cleanly on [DONE] and throws on empty SSE stream", async () => {
    const encoder = new TextEncoder();
    const parser = createSseDeltaParser("m1");
    parser.push(encoder.encode('data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: [DONE]\ndata: {"choices":[{"delta":{"content":"ignored"}}]}\n'));
    const res = parser.finish();
    expect(res.text).toBe("ok");
    expect(res.done).toBe(true);

    const emptyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(": keepalive\ndata: [DONE]\n"));
        controller.close();
      },
    });
    await expect(parseSseStream(emptyStream, "m1")).rejects.toThrow(/empty SSE stream/i);
  });
});

describe("Phase 27 (C.10): runner rejection propagation", () => {
  test("fails closed when rejectedCount > 0 even if text says Status: DONE and records rejectedPaths in HANDOUT.md", async () => {
    const ws = makeTempDir("runner-rejected");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "# Memory\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "NEXT_TASK.md"), "# Task\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "# Handout\n", "utf8");

    const parsed = parseApplyResult({
      content: [{ type: "text", text: "Status: DONE\nAppliedCount: 1\nVerifyStatus: PASS" }],
      structuredContent: {
        parsedStatus: "DONE",
        appliedCount: 1,
        appliedFiles: ["src/ok.ts"],
        rejectedCount: 1,
        rejectedPaths: [".orchestrator/MEMORY.md: Protected path blocked"],
        verifyStatus: "PASS",
        verifyPassed: true,
      },
    });
    expect(parsed.rejectedCount).toBe(1);
    expect(parsed.shouldHalt).toBe(true);
    expect(parsed.haltReason).toBe("REJECTED_PATHS");

    const states: Array<{ status?: string; stopReason?: string }> = [];
    const mockClient: McpClientLike = {
      async callTool({ name }) {
        if (name === "consult_brain") {
          return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false" }] };
        }
        if (name === "consult_brain_apply") {
          return {
            content: [{ type: "text", text: "Status: DONE\nAppliedCount: 1\nVerifyStatus: PASS" }],
            structuredContent: {
              parsedStatus: "DONE",
              appliedCount: 1,
              appliedFiles: ["src/ok.ts"],
              rejectedCount: 1,
              rejectedPaths: [".orchestrator/MEMORY.md: Protected path blocked"],
              verifyStatus: "PASS",
              verifyPassed: true,
            },
          };
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    };

    const cfg = parseRunnerArgs(["--workspace", ws, "--max-turns", "5"]);
    const exitCode = await runHeadlessLoop(cfg, mockClient, new Map(), {
      log: () => {},
      persistState: (p) => states.push({ status: p.status, stopReason: p.stopReason }),
    });
    expect(exitCode).toBe(1);
    expect(states[states.length - 1]).toEqual({ status: "error", stopReason: "REJECTED_PATHS" });
    const handout = fs.readFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "utf8");
    expect(handout).toContain("Rejected Count**: 1");
    expect(handout).toContain(".orchestrator/MEMORY.md: Protected path blocked");
  });
});

describe("Phase 27 (C.11): allowedWorkspaces settings & Control Panel UI", () => {
  test("sanitizes and persists security.allowedWorkspaces and exposes control in HTML/JS", () => {
    const normalized = normalizeBrainSettings({
      security: {
        allowedWorkspaces: ["  D:\\RepoA  ", "", "D:\\RepoA", "D:\\RepoB"],
      },
    });
    expect(normalized.security.allowedWorkspaces).toEqual(["D:\\RepoA", "D:\\RepoB"]);

    const repoDir = makeTempDir("settings-allowed-ws");
    const saved = saveBrainSettings({ security: { allowedWorkspaces: ["C:\\Work\\Proj"] } }, repoDir);
    expect(saved.security.allowedWorkspaces).toEqual(["C:\\Work\\Proj"]);
    expect(loadBrainSettings(repoDir).security.allowedWorkspaces).toEqual(["C:\\Work\\Proj"]);

    const html = renderControlPanelHtml();
    expect(html).toContain("setAllowedWorkspaces");
    const scriptMatches = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/gi));
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const m of scriptMatches) {
      expect(() => new Function(m[1])).not.toThrow();
    }
  });
});

describe("Phase 27: Brain 2.0 OpenAI tool-calling protocol PoC", () => {
  test("normalizes native tool_calls, streamed delta.tool_calls, and fallback ===TOOL_CALL:=== envelope", () => {
    expect(BRAIN_OPENAI_TOOLS.map((t) => t.function.name)).toEqual([
      "read_file",
      "apply_patch",
      "run_verify",
      "list_directory",
      "search_code",
    ]);

    const native = normalizeModelToolResponse({
      message: {
        content: null,
        tool_calls: [{ id: "call_1", function: { name: "read_file", arguments: '{"path":"package.json"}' } }],
      },
    });
    expect(native.mode).toBe("native");
    expect(native.toolCalls).toEqual([{ id: "call_1", name: "read_file", arguments: { path: "package.json" } }]);

    const streamed = normalizeModelToolResponse({
      streamChunks: [
        { delta: { tool_calls: [{ index: 0, id: "call_s1", function: { name: "run_", arguments: '{"prof' } }] } },
        { delta: { tool_calls: [{ index: 0, function: { name: "verify", arguments: 'ile":"tests"}' } }] } },
      ],
    });
    expect(streamed.mode).toBe("native");
    expect(streamed.toolCalls).toEqual([{ id: "call_s1", name: "run_verify", arguments: { profile: "tests" } }]);

    const fallback = normalizeModelToolResponse({
      message: {
        content: 'Thinking...\n===TOOL_CALL:===\n{"name":"apply_patch","arguments":{"path":"a.ts","search":"x","replace":"y"}}\n===END_TOOL_CALL===',
      },
    });
    expect(fallback.mode).toBe("fallback");
    expect(fallback.toolCalls).toHaveLength(1);
    expect(fallback.toolCalls[0].name).toBe("apply_patch");

    expect(() =>
      normalizeModelToolResponse({
        message: { tool_calls: [{ id: "bad1", function: { name: "rm_rf", arguments: "{}" } }] },
      })
    ).toThrow(/Unknown tool name/);

    expect(() =>
      normalizeModelToolResponse({
        message: { tool_calls: [{ id: "bad2", function: { name: "read_file", arguments: "{}" } }] },
      })
    ).toThrow(/Invalid arguments/);
  });
});
