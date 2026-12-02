import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acquireRunnerLock,
  loadRunnerState,
  parseArgs,
  releaseRunnerLock,
  resolveCatchOutcome,
  resolveResumeStartTurn,
  resolveRunnerExitCode,
  runHeadlessLoop,
  RUNNER_EXIT_CODES,
  saveRunnerStateAtomic,
  type McpClientLike,
  type RunnerState,
} from "../brain-runner.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
});

describe("Phase 45: runner lifecycle, locking, resume, and exit codes", () => {
  test("resolveRunnerExitCode maps terminal states to standardized 0-4 exit codes", () => {
    expect(RUNNER_EXIT_CODES).toEqual({
      DONE: 0,
      ERROR: 1,
      NEED_HUMAN: 2,
      CANCELLED: 3,
      BUDGET_EXHAUSTED: 4,
    });
    expect(resolveRunnerExitCode({ status: "done" })).toBe(0);
    expect(resolveRunnerExitCode({ status: "error" })).toBe(1);
    expect(resolveRunnerExitCode({ status: "need_human" })).toBe(2);
    expect(resolveRunnerExitCode({ status: "human" })).toBe(2);
    expect(resolveRunnerExitCode({ status: "cancelled", stopReason: "SIGINT" })).toBe(3);
    expect(resolveRunnerExitCode({ status: "stopped", stopReason: "runner.stop" })).toBe(3);
    expect(resolveRunnerExitCode({ status: "stopped", stopReason: "MAX_TURNS_REACHED" })).toBe(4);
    expect(resolveRunnerExitCode({ status: "stopped", stopReason: "repair_time_budget_exhausted" })).toBe(4);
    expect(resolveRunnerExitCode({ status: "stopped", stopReason: "repair_circuit_breaker" })).toBe(4);
  });

  test("saveRunnerStateAtomic persists cleanly and loadRunnerState fails closed on corrupt or mismatched workspace", () => {
    const ws = makeTempDir("runner-state");
    const statePath = path.join(ws, ".orchestrator", "runner-state.json");

    expect(loadRunnerState(statePath, ws)).toBeNull();

    const state: RunnerState = {
      version: 1,
      runId: "run-123",
      status: "running",
      pid: process.pid,
      turn: 3,
      maxTurns: 10,
      phase: "think",
      workspace: ws,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    saveRunnerStateAtomic(statePath, state);

    const files = fs.readdirSync(path.dirname(statePath));
    expect(files).toEqual(["runner-state.json"]);
    expect(loadRunnerState(statePath, ws)).toEqual(state);

    // Mismatched workspace fails closed
    expect(() => loadRunnerState(statePath, path.join(ws, "other"))).toThrow(/Workspace mismatch/i);

    // Corrupt JSON fails closed
    fs.writeFileSync(statePath, "{not-json", "utf8");
    expect(() => loadRunnerState(statePath, ws)).toThrow(/Corrupt runner-state/i);
  });

  test("acquireRunnerLock and releaseRunnerLock enforce ownership, reject live PIDs, and reclaim stale locks", () => {
    const ws = makeTempDir("runner-lock");
    const lockPath = path.join(ws, ".orchestrator", "runner.lock");

    acquireRunnerLock(lockPath, {
      pid: 1111,
      runId: "run-A",
      workspace: ws,
      startedAt: new Date().toISOString(),
    });
    expect(fs.existsSync(lockPath)).toBe(true);

    // Live PID rejects acquisition
    expect(() =>
      acquireRunnerLock(
        lockPath,
        { pid: 2222, runId: "run-B", workspace: ws, startedAt: new Date().toISOString() },
        { isPidAlive: () => true }
      )
    ).toThrow(/Active runner lock/i);

    // Mismatched ownerRunId does not unlink lock
    releaseRunnerLock(lockPath, "wrong-owner");
    expect(fs.existsSync(lockPath)).toBe(true);

    // Dead PID allows reclamation
    acquireRunnerLock(
      lockPath,
      { pid: 2222, runId: "run-B", workspace: ws, startedAt: new Date().toISOString() },
      { isPidAlive: () => false }
    );
    const lockData = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { runId: string; pid: number };
    expect(lockData.runId).toBe("run-B");
    expect(lockData.pid).toBe(2222);

    // Matching ownerRunId releases lock
    releaseRunnerLock(lockPath, "run-B");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test("runHeadlessLoop supports --resume startTurn, maxTurns budget exit code 4, and cancellation exit code 3", async () => {
    const ws = makeTempDir("runner-resume");
    const cfg = parseArgs(["--workspace", ws, "--max-turns", "4", "--resume"]);
    expect(cfg.resume).toBe(true);

    const seenTurns: number[] = [];
    const client: McpClientLike = {
      callTool: async ({ name, arguments: args }) => {
        if (name === "consult_brain") {
          seenTurns.push(Number((args as { turn?: number }).turn));
          return {
            content: [{ type: "text", text: "ORCHESTRATOR_STATUS: CONTINUE\nShouldStop: false\nStopReason: continue" }],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: "Status: CONTINUE\nShouldStop: false\nStopReason: continue\nAppliedCount: 0\nVerifyStatus: SKIPPED",
            },
          ],
          structuredContent: {
            parsedStatus: "CONTINUE",
            shouldStop: false,
            stopReason: "continue",
            appliedCount: 0,
            appliedFiles: [],
            rejectedCount: 0,
            rejectedPaths: [],
            verifyStatus: "SKIPPED",
          },
        };
      },
    };

    const budgetExit = await runHeadlessLoop(cfg, client, new Map(), {
      startTurn: 3,
      requireReview: false,
      log: () => {},
    });
    expect(seenTurns).toEqual([3, 4]);
    expect(budgetExit).toBe(RUNNER_EXIT_CODES.BUDGET_EXHAUSTED);

    const cancelledStates: Array<{ status?: string; stopReason?: string }> = [];
    const cancelExit = await runHeadlessLoop(cfg, client, new Map(), {
      startTurn: 1,
      isCancelled: () => true,
      requireReview: false,
      log: () => {},
      persistState: (p) => cancelledStates.push({ status: p.status, stopReason: p.stopReason }),
    });
    expect(cancelExit).toBe(RUNNER_EXIT_CODES.CANCELLED);
    expect(cancelledStates[0]).toEqual({ status: "cancelled", stopReason: "SIGINT" });
  });

  test("Phase 46 P1 fixes: resume interrupted turn, atomic stale lock reclaim, and signal catch preservation", () => {
    const baseState: RunnerState = {
      version: 1,
      runId: "r1",
      status: "running",
      pid: 123,
      turn: 3,
      phase: "think",
      workspace: "/tmp/ws",
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    expect(resolveResumeStartTurn(baseState)).toBe(3);
    expect(resolveResumeStartTurn({ ...baseState, phase: "code-apply" })).toBe(3);
    expect(resolveResumeStartTurn({ ...baseState, phase: "turn-complete" })).toBe(4);
    expect(resolveResumeStartTurn({ ...baseState, status: "done", phase: "halted" })).toBe(1);
    expect(resolveResumeStartTurn(null)).toBe(1);

    expect(resolveCatchOutcome(true)).toEqual({ status: "cancelled", exitCode: RUNNER_EXIT_CODES.CANCELLED });
    expect(resolveCatchOutcome(false)).toEqual({ status: "error", exitCode: RUNNER_EXIT_CODES.ERROR });

    const ws = makeTempDir("runner-stale-atomic");
    const lockPath = path.join(ws, ".orchestrator", "runner.lock");
    acquireRunnerLock(lockPath, { pid: 1111, runId: "stale-1", workspace: ws, startedAt: new Date().toISOString() });
    // Reclaim stale lock and verify no .stale.* temp files remain and subsequent live-PID contender fails closed
    acquireRunnerLock(
      lockPath,
      { pid: 2222, runId: "winner-2", workspace: ws, startedAt: new Date().toISOString() },
      { isPidAlive: () => false }
    );
    expect(fs.readdirSync(path.dirname(lockPath))).toEqual(["runner.lock"]);
    expect(() =>
      acquireRunnerLock(
        lockPath,
        { pid: 3333, runId: "loser-3", workspace: ws, startedAt: new Date().toISOString() },
        { isPidAlive: (pid) => pid === 2222 }
      )
    ).toThrow(/Active runner lock/i);
    releaseRunnerLock(lockPath, "winner-2");
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test("Phase 47 P1 fix: acquireRunnerLock fails closed if lock is replaced with a live runner between inspect and rename", () => {
    const ws = makeTempDir("runner-lock-toctou");
    const lockPath = path.join(ws, ".orchestrator", "runner.lock");

    // Seed initial stale lock (PID 1111)
    acquireRunnerLock(lockPath, {
      pid: 1111,
      runId: "stale-1",
      workspace: ws,
      startedAt: new Date().toISOString(),
    });

    // Simulate TOCTOU race: during isPidAlive(1111) check, another live runner (PID 4444) replaces lockPath
    let checkCount = 0;
    expect(() =>
      acquireRunnerLock(
        lockPath,
        { pid: 2222, runId: "racer-2", workspace: ws, startedAt: new Date().toISOString() },
        {
          isPidAlive: (pid) => {
            checkCount += 1;
            if (checkCount === 1 && pid === 1111) {
              // Live runner 4444 sneaks in before renameSync
              fs.writeFileSync(
                lockPath,
                JSON.stringify({
                  pid: 4444,
                  runId: "live-4444",
                  workspace: ws,
                  startedAt: new Date().toISOString(),
                }),
                "utf8"
              );
              return false;
            }
            return pid === 4444;
          },
        }
      )
    ).toThrow(/failing closed|Active runner lock/i);

    // Live runner's lock must be preserved intact
    const preserved = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number; runId: string };
    expect(preserved.pid).toBe(4444);
    expect(preserved.runId).toBe("live-4444");
    releaseRunnerLock(lockPath, "live-4444");
  });
});
