import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { prepareExternalPrompt } from "../lib/redaction.ts";
import {
  buildApplyStructuredContent,
  buildBudgetedCoderPrompt,
  buildConsultBrainUserPrompt,
  budgetPlannerText,
  createSseDeltaParser,
  deduplicateAndBudgetContextFiles,
  DEFAULT_CODER_MAX_CHARS,
  rankContextFilesByRelevance,
  DEFAULT_PLANNER_HANDOUT_BUDGET_CHARS,
  DEFAULT_PLANNER_MEMORY_BUDGET_CHARS,
  DEFAULT_PLANNER_REVIEW_BUDGET_CHARS,
  DEFAULT_PLANNER_TOTAL_BUDGET_CHARS,
  getRemainingRepairBudgetMs,
  isRepairTimeBudgetExceeded,
  parseSseStream,
  runVerifyCommandAsync,
} from "../brain-mcp.ts";
import {
  parseApplyResult,
  parseArgs as parseRunnerArgs,
  runHeadlessLoop,
  type McpClientLike,
} from "../brain-runner.ts";
import { renderControlPanelHtml } from "../control-panel-ui.ts";
import { loadBrainSettings, normalizeBrainSettings, saveBrainSettings } from "../lib/settings.ts";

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

describe("Phase 44: async verifyCmd & cumulative repair time budget", () => {
  test("runVerifyCommandAsync runs non-blocking, captures output, handles non-zero exit, and enforces timeout", async () => {
    const ws = makeTempDir("async-verify");

    const passRes = await runVerifyCommandAsync("bun -e \"console.log('verify-ok')\"", ws);
    expect(passRes.ok).toBe(true);
    expect(passRes.exitCode).toBe(0);
    expect(passRes.timedOut).toBe(false);
    expect(passRes.stdout).toContain("verify-ok");

    const failRes = await runVerifyCommandAsync("bun -e \"console.error('verify-bad'); process.exit(2)\"", ws);
    expect(failRes.ok).toBe(false);
    expect(failRes.exitCode).toBe(2);
    expect(failRes.timedOut).toBe(false);
    expect(failRes.output).toContain("verify-bad");

    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 15);
    try {
      const nonBlocking = await runVerifyCommandAsync("bun -e \"setTimeout(() => {}, 120)\"", ws);
      expect(nonBlocking.ok).toBe(true);
      expect(ticks).toBeGreaterThanOrEqual(2);
    } finally {
      clearInterval(timer);
    }

    const timeoutRes = await runVerifyCommandAsync("bun -e \"setTimeout(() => {}, 5000)\"", ws, {
      timeoutMs: 120,
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.timedOut).toBe(true);
    expect(timeoutRes.output).toContain("timed out");

    // Phase 53 P2: secret straddling maxOutputChars boundary is redacted before slicing
    const secretTailRes = await runVerifyCommandAsync(
      "bun -e \"console.log('A'.repeat(210) + ' sk-boundary1234567890abcdef')\"",
      ws,
      { maxOutputChars: 200 }
    );
    expect(secretTailRes.ok).toBe(true);
    expect(secretTailRes.output).not.toContain("sk-boundary1234567890abcdef");
    expect(secretTailRes.output).toContain("[REDACTED]");
  });

  test("isRepairTimeBudgetExceeded checks boundaries and buildApplyStructuredContent preserves repair_time_budget_exhausted", () => {
    expect(isRepairTimeBudgetExceeded(1000, 1999, 1000)).toBe(false);
    expect(isRepairTimeBudgetExceeded(1000, 2000, 1000)).toBe(true);
    expect(isRepairTimeBudgetExceeded(1000, 2500, 1000)).toBe(true);
    expect(isRepairTimeBudgetExceeded(1000, 2500, 0)).toBe(false);
    expect(getRemainingRepairBudgetMs(1000, 1400, 1000)).toBe(600);
    expect(getRemainingRepairBudgetMs(1000, 1800, 1000)).toBe(200);
    expect(getRemainingRepairBudgetMs(1000, 2500, 1000)).toBe(0);
    expect(Math.min(300_000, getRemainingRepairBudgetMs(1000, 1800, 1000))).toBe(200);

    const sc = buildApplyStructuredContent({
      parsedStatus: "NEED_HUMAN",
      shouldStop: true,
      stopReason: "repair_time_budget_exhausted",
      appliedFiles: ["a.ts"],
      rejectedPaths: [],
      verifyStatus: "FAIL",
      repairAttempts: 3,
    });
    expect(sc.shouldStop).toBe(true);
    expect(sc.stopReason).toBe("repair_time_budget_exhausted");
    expect(sc.repairAttempts).toBe(3);
  });

  test("Phase 48: deduplicateAndBudgetContextFiles strips targetFiles duplicates and enforces budget", async () => {
    const ws = makeTempDir("ctx-budget");
    fs.writeFileSync(path.join(ws, "target.ts"), "export const t = 1;\n", "utf8");
    fs.writeFileSync(path.join(ws, "small.ts"), "export const s = 2;\n", "utf8");
    fs.writeFileSync(path.join(ws, "large.ts"), "export const l = '" + "x".repeat(500) + "';\n", "utf8");

    const res = await deduplicateAndBudgetContextFiles({
      targetRoot: ws,
      targetFiles: ["target.ts"],
      contextFiles: ["./target.ts", "small.ts", "./small.ts", "large.ts"],
      maxContextChars: 220,
    });

    expect(res.dedupedContextFiles).toEqual(["small.ts", "large.ts"]);
    expect(res.sections.length).toBe(2);
    expect(res.sections[0]).toContain("export const s = 2;");
    expect(res.sections[1]).toContain("[context truncated: budget exceeded");
    expect(res.omittedPaths).toEqual(["large.ts"]);
    expect(res.totalChars).toBeLessThanOrEqual(220);

    // Phase 49 P1: many small files still stay strictly within maxContextChars including headers & markers
    const manyFiles: string[] = [];
    for (let i = 0; i < 15; i++) {
      const f = `m${i}.ts`;
      fs.writeFileSync(path.join(ws, f), `export const x${i} = ${i};\n`, "utf8");
      manyFiles.push(f);
    }
    const manyRes = await deduplicateAndBudgetContextFiles({
      targetRoot: ws,
      contextFiles: manyFiles,
      maxContextChars: 240,
    });
    const renderedTotal = manyRes.sections.reduce((acc, s) => acc + s.length, 0);
    expect(manyRes.totalChars).toBe(renderedTotal);
    expect(renderedTotal).toBeLessThanOrEqual(240);
  });

  test("Phase 51: planner context budgets bound MEMORY/HANDOUT/REVIEW/total while preserving priority", () => {
    expect(DEFAULT_PLANNER_MEMORY_BUDGET_CHARS).toBe(10_000);
    expect(DEFAULT_PLANNER_HANDOUT_BUDGET_CHARS).toBe(12_000);
    expect(DEFAULT_PLANNER_REVIEW_BUDGET_CHARS).toBe(16_000);
    expect(DEFAULT_PLANNER_TOTAL_BUDGET_CHARS).toBe(52_000);

    // Short inputs pass through verbatim without truncation markers
    const shortPrompt = buildConsultBrainUserPrompt({
      memory: "short mem",
      handout: "short hand",
      review: "short rev",
      workerNote: "short note",
    });
    expect(shortPrompt).not.toContain("truncated (");
    expect(shortPrompt).toContain("short mem");
    expect(shortPrompt).toContain("short note");

    // Per-section cap + total cap enforcement preserving REVIEW.md and WORKER NOTE ahead of HANDOUT/MEMORY
    const bounded = buildConsultBrainUserPrompt({
      memory: "M".repeat(800),
      handout: "H".repeat(800),
      review: "R_KEEP_PRIORITY " + "R".repeat(300),
      workerNote: "NOTE_KEEP_PRIORITY",
      budgets: {
        memoryChars: 250,
        handoutChars: 250,
        reviewChars: 350,
        totalChars: 750,
      },
    });
    expect(bounded.length).toBeLessThanOrEqual(750);
    expect(bounded).toContain("R_KEEP_PRIORITY");
    expect(bounded).toContain("NOTE_KEEP_PRIORITY");
    expect(bounded).toContain("truncated (");

    // UTF-16 surrogate pair safety
    const emojiText = "A".repeat(49) + "🚀" + "B".repeat(20);
    const safeSlice = budgetPlannerText(emojiText, 120, "EMOJI");
    expect(safeSlice.length).toBeLessThanOrEqual(120);
  });

  test("Phase 55: prepareExternalPrompt redacts before truncation, preserves UTF-16 pairs, and enforces maxChars", () => {
    const res = prepareExternalPrompt({
      system: "SYS",
      user: "prefix secret_custom_999 Bearer abc/xyz+1== " + "🚀".repeat(20) + " tail",
      customPatterns: ["secret_custom_[0-9]+"],
      maxChars: 80,
    });
    expect(res.redacted).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.system).toBe("SYS");
    expect(res.totalChars).toBe(res.system.length + res.user.length);
    expect(res.totalChars).toBeLessThanOrEqual(80);
    expect(res.user).not.toContain("secret_custom_999");
    expect(res.user).not.toContain("abc/xyz+1==");
    // No lone surrogates
    expect(() => encodeURIComponent(res.user)).not.toThrow();
  });

  test("Phase 55: rankContextFilesByRelevance and buildBudgetedCoderPrompt enforce DEFAULT_CODER_MAX_CHARS", () => {
    expect(DEFAULT_CODER_MAX_CHARS).toBe(80_000);
    const ranked = rankContextFilesByRelevance(
      ["docs/other.md", "src/auth/helper.ts", "src/db/pool.ts"],
      ["src/auth/login.ts"],
      "Update pool.ts connection handling",
    );
    expect(ranked[0]).toBe("src/db/pool.ts");
    expect(ranked[1]).toBe("src/auth/helper.ts");
    expect(ranked[2]).toBe("docs/other.md");

    const budgeted = buildBudgetedCoderPrompt({
      system: "SYS",
      instruction: "Fix auth",
      memory: "M".repeat(2000) + " Bearer secret_mem_123",
      repairOutput: "R".repeat(2000) + " sk-live-secret-99999",
      contextFiles: [{ path: "src/a.ts", content: "C".repeat(2000) }],
      targetFiles: ["src/a.ts"],
      maxChars: 900,
    });
    expect(budgeted.totalChars).toBeLessThanOrEqual(900);
    expect(budgeted.system + budgeted.user).not.toContain("secret_mem_123");
    expect(budgeted.system + budgeted.user).not.toContain("sk-live-secret-99999");
  });
});
