import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  applyFileBlocks,
  applyPatchBlocks,
  parseVerifyCommandArgv,
  readHandoutFile,
  resolveApprovedWorkspaceRoot,
  resolveSafeOrchestratorPath,
  resolveSafeTargetPath,
  stageAndCommitChanges,
} from "../brain-mcp.ts";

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

describe("Phase 26: workspace allowlist & path containment", () => {
  test("resolveApprovedWorkspaceRoot allows startup root and configured allowlist, rejects outside paths", () => {
    const base = makeTempDir("ws-allow");
    const startup = path.join(base, "startup");
    const sub = path.join(startup, "packages", "app");
    const extraAllowed = path.join(base, "extra-repo");
    const forbidden = path.join(base, "forbidden-repo");

    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(extraAllowed, { recursive: true });
    fs.mkdirSync(forbidden, { recursive: true });

    expect(resolveApprovedWorkspaceRoot(undefined, { defaultRoot: startup, envAllowed: "", settingsAllowed: [] })).toBe(
      fs.realpathSync(startup)
    );
    expect(resolveApprovedWorkspaceRoot(sub, { defaultRoot: startup, envAllowed: "", settingsAllowed: [] })).toBe(
      fs.realpathSync(sub)
    );
    // Empty allowlist (default) allows any valid non-root directory globally
    expect(resolveApprovedWorkspaceRoot(forbidden, { defaultRoot: startup, envAllowed: "", settingsAllowed: [] })).toBe(
      fs.realpathSync(forbidden)
    );

    // Explicit allowlist restricts to startup + configured entries
    expect(() =>
      resolveApprovedWorkspaceRoot(forbidden, {
        defaultRoot: startup,
        envAllowed: "",
        settingsAllowed: [extraAllowed],
      })
    ).toThrow(/allowlist/i);

    expect(
      resolveApprovedWorkspaceRoot(extraAllowed, {
        defaultRoot: startup,
        envAllowed: extraAllowed,
        settingsAllowed: [],
      })
    ).toBe(fs.realpathSync(extraAllowed));

    expect(
      resolveApprovedWorkspaceRoot(extraAllowed, {
        defaultRoot: startup,
        envAllowed: "",
        settingsAllowed: [extraAllowed],
      })
    ).toBe(fs.realpathSync(extraAllowed));

    // Symlink inside startup pointing to forbidden directory must be rejected when allowlist is active
    const linked = path.join(startup, "linked-forbidden");
    fs.symlinkSync(forbidden, linked, process.platform === "win32" ? "junction" : "dir");
    expect(() =>
      resolveApprovedWorkspaceRoot(linked, {
        defaultRoot: startup,
        envAllowed: "",
        settingsAllowed: [extraAllowed],
      })
    ).toThrow(/allowlist/i);
  });

  test("readHandoutFile blocks traversal, symlink escapes, and .env reads", async () => {
    const base = makeTempDir("handout-sec");
    const ws = path.join(base, "ws");
    const orch = path.join(ws, ".orchestrator");
    const outside = path.join(base, "outside");
    fs.mkdirSync(orch, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(orch, "HANDOUT.md"), "# Valid Handout\n", "utf8");
    fs.writeFileSync(path.join(ws, ".env"), "SECRET=123\n", "utf8");
    fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret\n", "utf8");

    const ok = await readHandoutFile(undefined, ws, orch);
    expect(ok.content).toContain("Valid Handout");

    await expect(readHandoutFile("../outside/secret.txt", ws, orch)).rejects.toThrow(/escapes/i);
    await expect(readHandoutFile(".env", ws, orch)).rejects.toThrow(/blocked/i);

    const linkedDir = path.join(ws, "out-link");
    fs.symlinkSync(outside, linkedDir, process.platform === "win32" ? "junction" : "dir");
    await expect(readHandoutFile("out-link/secret.txt", ws, orch)).rejects.toThrow(/escapes/i);
  });

  test(".orchestrator is protected from worker writes and symlinked .orchestrator is blocked", () => {
    const base = makeTempDir("orch-prot");
    const ws = path.join(base, "ws");
    const outside = path.join(base, "outside");
    fs.mkdirSync(path.join(ws, ".orchestrator"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    expect(() => resolveSafeTargetPath(ws, ".orchestrator/MEMORY.md")).toThrow(/Protected path/i);
    expect(() => resolveSafeTargetPath(ws, ".orchestrator/NEXT_TASK.md")).toThrow(/Protected path/i);
    expect(() => resolveSafeTargetPath(ws, ".orchestrator/HANDOUT.md")).toThrow(/Protected path/i);

    const fileRes = applyFileBlocks(ws, [{ relPath: ".orchestrator/MEMORY.md", content: "hacked\n" }]);
    expect(fileRes.applied).toHaveLength(0);
    expect(fileRes.rejectedPaths).toHaveLength(1);

    const wsSym = path.join(base, "ws-sym");
    fs.mkdirSync(wsSym, { recursive: true });
    fs.symlinkSync(outside, path.join(wsSym, ".orchestrator"), process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveSafeOrchestratorPath(wsSym, ".orchestrator/MEMORY.md")).toThrow(/escapes/i);
  });
});

describe("Phase 26: parseVerifyCommandArgv shell-free execution", () => {
  test("parses standard and quoted arguments and rejects shell metacharacters", () => {
    expect(parseVerifyCommandArgv("bun run test")).toEqual(["bun", "run", "test"]);
    expect(parseVerifyCommandArgv('bun test "scripts/__tests__/review fixes.test.ts"')).toEqual([
      "bun",
      "test",
      "scripts/__tests__/review fixes.test.ts",
    ]);

    for (const bad of [
      "",
      "bun test && whoami",
      "bun test; rm -rf /",
      "bun test | cat",
      "bun test > out.txt",
      "bun test < in.txt",
      "bun test $(whoami)",
      "bun test `whoami`",
      "bun test 'unclosed",
    ]) {
      expect(() => parseVerifyCommandArgv(bad)).toThrow();
    }
  });
});

describe("Phase 26: ambiguous hunks, transactional apply, and collision-free backups", () => {
  test("rejects ambiguous multi-match search blocks without modifying disk", () => {
    const ws = makeTempDir("ambiguous-hunk");
    const target = path.join(ws, "dup.ts");
    fs.writeFileSync(target, "const a = 1;\nconst b = 1;\n", "utf8");

    const res = applyPatchBlocks(ws, [
      {
        relPath: "dup.ts",
        hunks: [{ search: "= 1;", replace: "= 2;" }],
      },
    ]);
    expect(res.applied).toHaveLength(0);
    expect(res.rejectedPaths).toHaveLength(1);
    expect(res.rejectedPaths[0].reason).toMatch(/ambiguous/i);
    expect(fs.readFileSync(target, "utf8")).toBe("const a = 1;\nconst b = 1;\n");
  });

  test("aborts entire multi-file batch if any block fails validation or patching", () => {
    const ws = makeTempDir("tx-abort");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    fs.writeFileSync(path.join(ws, "src", "existing.ts"), "export const x = 1;\n", "utf8");

    const res = stageAndCommitChanges(
      ws,
      [
        { relPath: "src/new-file.ts", content: "export const y = 2;\n" },
        { relPath: ".orchestrator/MEMORY.md", content: "bad\n" },
      ],
      [
        {
          relPath: "src/existing.ts",
          hunks: [{ search: "x = 1", replace: "x = 99" }],
        },
      ]
    );

    expect(res.applied).toHaveLength(0);
    expect(res.rejectedPaths).toHaveLength(1);
    expect(fs.existsSync(path.join(ws, "src", "new-file.ts"))).toBe(false);
    expect(fs.readFileSync(path.join(ws, "src", "existing.ts"), "utf8")).toBe("export const x = 1;\n");
  });

  test("rolls back modified and created files on mid-commit write error", () => {
    const ws = makeTempDir("tx-rollback");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    const existing = path.join(ws, "src", "a.ts");
    const created = path.join(ws, "src", "b.ts");
    fs.writeFileSync(existing, "original-a\n", "utf8");

    expect(() =>
      stageAndCommitChanges(
        ws,
        [
          { relPath: "src/a.ts", content: "modified-a\n" },
          { relPath: "src/b.ts", content: "new-b\n" },
        ],
        [],
        { simulateWriteErrorOnIndex: 1 }
      )
    ).toThrow(/Simulated write failure/);

    expect(fs.readFileSync(existing, "utf8")).toBe("original-a\n");
    expect(fs.existsSync(created)).toBe(false);
  });

  test("creates distinct collision-free backup paths across repeated edits", () => {
    const ws = makeTempDir("tx-backups");
    fs.mkdirSync(path.join(ws, "src"), { recursive: true });
    const target = path.join(ws, "src", "counter.ts");
    fs.writeFileSync(target, "v0\n", "utf8");

    const r1 = stageAndCommitChanges(ws, [{ relPath: "src/counter.ts", content: "v1\n" }], [], {
      timestamp: "same-stamp",
      turn: 1,
    });
    const r2 = stageAndCommitChanges(ws, [{ relPath: "src/counter.ts", content: "v2\n" }], [], {
      timestamp: "same-stamp",
      turn: 1,
    });

    const b1 = r1.applied[0].backupPath!;
    const b2 = r2.applied[0].backupPath!;
    expect(b1).not.toBe(b2);
    expect(fs.readFileSync(path.join(ws, b1), "utf8")).toBe("v0\n");
    expect(fs.readFileSync(path.join(ws, b2), "utf8")).toBe("v1\n");
  });
});
