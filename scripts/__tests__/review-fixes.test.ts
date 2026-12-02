import { afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalizeWithNearestAncestor, resolveSafeTargetPath } from "../brain-mcp.ts";
import {
  parseApplyResult,
  parseArgs as parseRunnerArgs,
  runHeadlessLoop,
  type McpClientLike,
} from "../brain-runner.ts";
import { verifyDownloadedFile } from "../setup.ts";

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

describe("Phase 23: NEED_HUMAN & Status parsing", () => {
  test("parses Status: NEED_HUMAN, ORCHESTRATOR_STATUS: NEED_HUMAN, DONE, CONTINUE, and structuredContent", () => {
    const statusNeedHuman = parseApplyResult({
      content: [{ type: "text", text: "Model: brain-code\nStatus: NEED_HUMAN\nAppliedCount: 1\nVerifyStatus: PASS" }],
    });
    expect(statusNeedHuman.parsedStatus).toBe("NEED_HUMAN");
    expect(statusNeedHuman.needHuman).toBe(true);
    expect(statusNeedHuman.shouldHalt).toBe(true);
    expect(statusNeedHuman.haltReason).toBe("NEED_HUMAN");

    const orchNeedHuman = parseApplyResult({
      content: [{ type: "text", text: "AppliedCount: 0\nVerifyStatus: SKIPPED\nORCHESTRATOR_STATUS: NEED_HUMAN" }],
    });
    expect(orchNeedHuman.needHuman).toBe(true);
    expect(orchNeedHuman.haltReason).toBe("NEED_HUMAN");

    const statusDone = parseApplyResult({
      content: [{ type: "text", text: "Status: DONE\nAppliedCount: 1\nVerifyStatus: PASS" }],
    });
    expect(statusDone.parsedStatus).toBe("DONE");
    expect(statusDone.needHuman).toBe(false);
    expect(statusDone.shouldHalt).toBe(true);
    expect(statusDone.haltReason).toBe("status_done");

    const statusContinue = parseApplyResult({
      content: [{ type: "text", text: "Status: CONTINUE\nAppliedCount: 1\nVerifyStatus: PASS" }],
    });
    expect(statusContinue.parsedStatus).toBe("CONTINUE");
    expect(statusContinue.shouldHalt).toBe(false);

    const structuredPrecedence = parseApplyResult({
      content: [{ type: "text", text: "Status: CONTINUE\nAppliedCount: 1\nVerifyStatus: PASS" }],
      structuredContent: {
        parsedStatus: "NEED_HUMAN",
        appliedCount: 1,
        appliedFiles: ["src/a.ts"],
        verifyStatus: "PASS",
      },
    });
    expect(structuredPrecedence.parsedStatus).toBe("NEED_HUMAN");
    expect(structuredPrecedence.needHuman).toBe(true);
    expect(structuredPrecedence.appliedFiles).toEqual(["src/a.ts"]);
  });
});

describe("Phase 23: headless runner handout persistence & NEED_HUMAN halt", () => {
  test("updates .orchestrator/HANDOUT.md after consult_brain_apply before next consult_brain turn", async () => {
    const ws = makeTempDir("runner-e2e");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "# Memory\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "NEXT_TASK.md"), "# Task 1\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "# Initial Handout\n", "utf8");

    let seenHandoutOnTurn2 = "";
    let thinkTurn = 0;

    const mockClient: McpClientLike = {
      async callTool({ name }) {
        if (name === "consult_brain") {
          thinkTurn += 1;
          if (thinkTurn === 1) {
            return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false" }] };
          }
          seenHandoutOnTurn2 = fs.readFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "utf8");
          return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: DONE\nShouldStop: true\nStopReason: status_done" }] };
        }
        if (name === "consult_brain_apply") {
          return {
            content: [
              {
                type: "text",
                text: [
                  "Model: brain-code",
                  "Status: CONTINUE",
                  "AppliedCount: 1",
                  "VerifyStatus: PASS",
                  "Files:",
                  "- src/feature.ts (created, 10 lines, 200 bytes)",
                ].join("\n"),
              },
            ],
          };
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    };

    const cfg = parseRunnerArgs(["--workspace", ws, "--verify", "bun test", "--max-turns", "5"]);
    const exitCode = await runHeadlessLoop(cfg, mockClient, new Map(), {
      log: () => {},
      requireReview: false,
    });
    expect(exitCode).toBe(0);
    expect(thinkTurn).toBe(2);
    expect(seenHandoutOnTurn2).toContain("Headless Runner Turn 1");
    expect(seenHandoutOnTurn2).toContain("src/feature.ts");
    expect(seenHandoutOnTurn2).toContain("Verify Status**: PASS");
  });

  test("halts cleanly with exit code 2 when consult_brain_apply returns Status: NEED_HUMAN", async () => {
    const ws = makeTempDir("runner-need-human");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "# Memory\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "NEXT_TASK.md"), "# Task 1\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "# Initial Handout\n", "utf8");

    let thinkCalls = 0;
    const mockClient: McpClientLike = {
      async callTool({ name }) {
        if (name === "consult_brain") {
          thinkCalls += 1;
          return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false" }] };
        }
        if (name === "consult_brain_apply") {
          return {
            content: [{ type: "text", text: "Model: brain-code\nStatus: NEED_HUMAN\nAppliedCount: 0\nVerifyStatus: SKIPPED" }],
          };
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    };

    const cfg = parseRunnerArgs(["--workspace", ws, "--max-turns", "5"]);
    const exitCode = await runHeadlessLoop(cfg, mockClient, new Map(), { log: () => {} });
    expect(exitCode).toBe(2);
    expect(thinkCalls).toBe(1);
    const updatedHandout = fs.readFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "utf8");
    expect(updatedHandout).toContain("Apply Status**: NEED_HUMAN");
  });
});

describe("Phase 23: fail-closed SHA-256 verification", () => {
  test("fails closed when expectedSha256 is null unless allowUnverified is true, and always fails on mismatch", () => {
    const dir = makeTempDir("sha-fail-closed");
    const filePath = path.join(dir, "asset.bin");
    fs.writeFileSync(filePath, "release-bytes", "utf8");
    const validHash = crypto.createHash("sha256").update("release-bytes").digest("hex");

    expect(() => verifyDownloadedFile(filePath, null, { allowUnverified: false })).toThrow(/No SHA-256 checksum/);

    const warnings: string[] = [];
    expect(() =>
      verifyDownloadedFile(filePath, null, {
        allowUnverified: true,
        warn: (m) => warnings.push(m),
      })
    ).not.toThrow();
    expect(warnings.length).toBe(1);

    expect(() =>
      verifyDownloadedFile(filePath, "0".repeat(64), { allowUnverified: true })
    ).toThrow(/SHA-256 verification failed/);

    expect(() => verifyDownloadedFile(filePath, validHash, { allowUnverified: false })).not.toThrow();
  });
});

describe("Phase 23: multi-hop circular symlink detection", () => {
  test("rejects 2-hop and 3-hop symlink cycles cleanly", () => {
    const baseDir = makeTempDir("symlink-cycles");
    const wsDir = path.join(baseDir, "workspace");
    fs.mkdirSync(wsDir, { recursive: true });

    const a2 = path.join(wsDir, "a2");
    const b2 = path.join(wsDir, "b2");
    const a3 = path.join(wsDir, "a3");
    const b3 = path.join(wsDir, "b3");
    const c3 = path.join(wsDir, "c3");

    try {
      fs.symlinkSync(b2, a2, "file");
      fs.symlinkSync(a2, b2, "file");
      expect(() => canonicalizeWithNearestAncestor(a2)).toThrow(/cycle/i);
      expect(() => resolveSafeTargetPath(wsDir, "a2")).toThrow(/cycle/i);

      fs.symlinkSync(b3, a3, "file");
      fs.symlinkSync(c3, b3, "file");
      fs.symlinkSync(a3, c3, "file");
      expect(() => canonicalizeWithNearestAncestor(a3)).toThrow(/cycle/i);
      expect(() => resolveSafeTargetPath(wsDir, "a3")).toThrow(/cycle/i);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EACCES") {
        throw err;
      }
      console.log("[test] Skipping file symlink cycle check due to OS privilege restriction:", code);
    }
  });
});

describe("Phase 24: fail-safe status, shouldStop, and unverified verifyCmd handling", () => {
  test("fails closed when appliedCount > 0 but final status is INVALID_OR_MISSING", async () => {
    const ws = makeTempDir("runner-invalid-status");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "# Memory\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "NEXT_TASK.md"), "# Task 1\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "# Initial Handout\n", "utf8");

    const parsed = parseApplyResult({
      content: [
        {
          type: "text",
          text: "Model: brain-code\nAppliedCount: 1\nVerifyStatus: PASS\nFiles:\n- src/no-status.ts (created, 5 lines, 50 bytes)",
        },
      ],
    });
    expect(parsed.parsedStatus).toBe("INVALID_OR_MISSING");
    expect(parsed.shouldStop).toBe(true);
    expect(parsed.shouldHalt).toBe(true);
    expect(parsed.haltReason).toBe("INVALID_OR_MISSING_STATUS");

    let thinkCalls = 0;
    const mockClient: McpClientLike = {
      async callTool({ name }) {
        if (name === "consult_brain") {
          thinkCalls += 1;
          return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false" }] };
        }
        if (name === "consult_brain_apply") {
          return {
            content: [
              {
                type: "text",
                text: "Model: brain-code\nAppliedCount: 1\nVerifyStatus: PASS\nFiles:\n- src/no-status.ts (created, 5 lines, 50 bytes)",
              },
            ],
          };
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    };

    const cfg = parseRunnerArgs(["--workspace", ws, "--verify", "bun test", "--max-turns", "5"]);
    const exitCode = await runHeadlessLoop(cfg, mockClient, new Map(), { log: () => {} });
    expect(exitCode).toBe(1);
    expect(thinkCalls).toBe(1);
    const handout = fs.readFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "utf8");
    expect(handout).toContain("src/no-status.ts");
    expect(handout).toContain("Apply Status**: INVALID_OR_MISSING");
  });

  test("honors structuredContent.shouldStop and stopReason even when parsedStatus is CONTINUE", async () => {
    const ws = makeTempDir("runner-structured-stop");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "# Memory\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "NEXT_TASK.md"), "# Task 1\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "# Initial Handout\n", "utf8");

    const parsed = parseApplyResult({
      content: [{ type: "text", text: "Status: CONTINUE\nAppliedCount: 1\nVerifyStatus: PASS" }],
      structuredContent: {
        parsedStatus: "CONTINUE",
        shouldStop: true,
        stopReason: "max_turns_reached",
        appliedCount: 1,
        verifyStatus: "PASS",
        verifyPassed: true,
      },
    });
    expect(parsed.shouldStop).toBe(true);
    expect(parsed.shouldHalt).toBe(true);
    expect(parsed.stopReason).toBe("max_turns_reached");

    let thinkCalls = 0;
    const mockClient: McpClientLike = {
      async callTool({ name }) {
        if (name === "consult_brain") {
          thinkCalls += 1;
          return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false" }] };
        }
        if (name === "consult_brain_apply") {
          return {
            content: [{ type: "text", text: "Status: CONTINUE\nAppliedCount: 1\nVerifyStatus: PASS" }],
            structuredContent: {
              parsedStatus: "CONTINUE",
              shouldStop: true,
              stopReason: "max_turns_reached",
              appliedCount: 1,
              verifyStatus: "PASS",
              verifyPassed: true,
            },
          };
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    };

    const cfg = parseRunnerArgs(["--workspace", ws, "--max-turns", "5"]);
    const exitCode = await runHeadlessLoop(cfg, mockClient, new Map(), { log: () => {} });
    expect(exitCode).toBe(4);
    expect(thinkCalls).toBe(1);
  });

  test("treats VerifyStatus: UNKNOWN as failure when verifyCmd is active and files were applied", async () => {
    const ws = makeTempDir("runner-verify-unknown");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "# Memory\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "NEXT_TASK.md"), "# Task 1\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "# Initial Handout\n", "utf8");

    const parsed = parseApplyResult(
      {
        content: [{ type: "text", text: "Status: CONTINUE\nAppliedCount: 1\nVerifyStatus: UNKNOWN" }],
      },
      { verifyRequested: true }
    );
    expect(parsed.verifyPassed).toBe(false);
    expect(parsed.shouldStop).toBe(true);
    expect(parsed.shouldHalt).toBe(true);
    expect(parsed.haltReason).toBe("VERIFY_UNKNOWN_WITH_VERIFY_CMD");

    let thinkCalls = 0;
    const mockClient: McpClientLike = {
      async callTool({ name }) {
        if (name === "consult_brain") {
          thinkCalls += 1;
          return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false" }] };
        }
        if (name === "consult_brain_apply") {
          return {
            content: [{ type: "text", text: "Status: CONTINUE\nAppliedCount: 1\nVerifyStatus: UNKNOWN" }],
          };
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    };

    const cfg = parseRunnerArgs(["--workspace", ws, "--verify", "bun run test", "--max-turns", "5"]);
    const exitCode = await runHeadlessLoop(cfg, mockClient, new Map(), { log: () => {} });
    expect(exitCode).toBe(1);
    expect(thinkCalls).toBe(1);
  });
});

describe("Phase 25: text-only DONE halting & max_turns_reached stopped state", () => {
  test("halts cleanly with status done on text-only Status: DONE", async () => {
    const ws = makeTempDir("runner-text-done");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "# Memory\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "NEXT_TASK.md"), "# Task 1\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "# Initial Handout\n", "utf8");

    const parsed = parseApplyResult({
      content: [{ type: "text", text: "Model: brain-code\nStatus: DONE\nAppliedCount: 1\nVerifyStatus: PASS" }],
    });
    expect(parsed.parsedStatus).toBe("DONE");
    expect(parsed.shouldHalt).toBe(true);
    expect(parsed.haltReason).toBe("status_done");

    const states: Array<{ status?: string; stopReason?: string }> = [];
    let thinkCalls = 0;
    const mockClient: McpClientLike = {
      async callTool({ name }) {
        if (name === "consult_brain") {
          thinkCalls += 1;
          return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false" }] };
        }
        if (name === "consult_brain_apply") {
          return {
            content: [{ type: "text", text: "Model: brain-code\nStatus: DONE\nAppliedCount: 1\nVerifyStatus: PASS" }],
          };
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    };

    const cfg = parseRunnerArgs(["--workspace", ws, "--verify", "bun run test", "--max-turns", "5"]);
    const exitCode = await runHeadlessLoop(cfg, mockClient, new Map(), {
      log: () => {},
      requireReview: false,
      persistState: (p) => states.push({ status: p.status, stopReason: p.stopReason }),
    });
    expect(exitCode).toBe(0);
    expect(thinkCalls).toBe(1);
    expect(states[states.length - 1]?.status).toBe("done");
  });

  test("persists status stopped (not error) when max_turns_reached is returned", async () => {
    const ws = makeTempDir("runner-max-turns-stopped");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "# Memory\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "NEXT_TASK.md"), "# Task 1\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "# Initial Handout\n", "utf8");

    const states: Array<{ status?: string; stopReason?: string }> = [];
    const mockClient: McpClientLike = {
      async callTool({ name }) {
        if (name === "consult_brain") {
          return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false" }] };
        }
        if (name === "consult_brain_apply") {
          return {
            content: [{ type: "text", text: "Status: CONTINUE\nAppliedCount: 1\nVerifyStatus: PASS" }],
            structuredContent: {
              parsedStatus: "CONTINUE",
              shouldStop: true,
              stopReason: "max_turns_reached",
              appliedCount: 1,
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
      requireReview: false,
      persistState: (p) => states.push({ status: p.status, stopReason: p.stopReason }),
    });
    expect(exitCode).toBe(4);
    expect(states[states.length - 1]).toEqual({ status: "stopped", stopReason: "max_turns_reached" });
  });

  test("Status: DONE with failed or unknown verifyCmd still fails closed as error", async () => {
    const ws = makeTempDir("runner-done-fail-verify");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".orchestrator", "MEMORY.md"), "# Memory\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "NEXT_TASK.md"), "# Task 1\n", "utf8");
    fs.writeFileSync(path.join(ws, ".orchestrator", "HANDOUT.md"), "# Initial Handout\n", "utf8");

    const states: Array<{ status?: string; stopReason?: string }> = [];
    const mockClient: McpClientLike = {
      async callTool({ name }) {
        if (name === "consult_brain") {
          return { content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false" }] };
        }
        if (name === "consult_brain_apply") {
          return {
            content: [{ type: "text", text: "Status: DONE\nAppliedCount: 1\nVerifyStatus: FAIL" }],
          };
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    };

    const cfg = parseRunnerArgs(["--workspace", ws, "--verify", "bun run test", "--max-turns", "5"]);
    const exitCode = await runHeadlessLoop(cfg, mockClient, new Map(), {
      log: () => {},
      requireReview: false,
      persistState: (p) => states.push({ status: p.status, stopReason: p.stopReason }),
    });
    expect(exitCode).toBe(1);
    expect(states[states.length - 1]).toEqual({ status: "error", stopReason: "VERIFY_FAILED" });
  });
});
