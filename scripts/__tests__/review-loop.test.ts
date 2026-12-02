import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildConsultBrainSystemPrompt, buildConsultBrainUserPrompt, resolveReviewRequestModel } from "../brain-mcp.ts";
import {
  ensureHeadReviewBeforeDone,
  parseArgs as parseRunnerArgs,
  runHeadlessLoop,
  type McpClientLike,
} from "../brain-runner.ts";
import { computeSettingsRestartRequired, selectReviewComboTargets } from "../control-panel.ts";
import { renderControlPanelHtml } from "../control-panel-ui.ts";
import {
  collectCommitReviewBatches,
  collectCommitReviewBundle,
  evaluateUnanimousDoneGate,
  extractReviewCommitSha,
  getGitWorkingTreeStatus,
  normalizeGitHubCommitUrl,
  parseReviewMetadata,
  parseReviewSummary,
  parseStrictVerdict,
} from "../lib/git-review.ts";
import { DEFAULT_BRAIN_SETTINGS, normalizeBrainSettings, saveBrainSettings } from "../lib/settings.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = path.resolve(".tmp-runtime", `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]) {
  const res = spawnSync("git", args, { cwd, shell: false, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || "").trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("Phase 33: review settings & UI parity", () => {
  test("review defaults, clamping, backward compatibility, and zero restartRequired", () => {
    expect(DEFAULT_BRAIN_SETTINGS.review).toEqual({
      enabled: false,
      model: "brain-review",
      reviewerModel: "auto",
      maxDiffChars: 24000,
      timeoutSec: 180,
    });

    const clamped = normalizeBrainSettings({
      review: {
        enabled: true,
        model: "   ",
        reviewerModel: "   ",
        maxDiffChars: 10,
        timeoutSec: 99999,
      },
    });
    expect(clamped.review).toEqual({
      enabled: true,
      model: "brain-review",
      reviewerModel: "auto",
      maxDiffChars: 4000,
      timeoutSec: 600,
    });

    const repoDir = makeTempDir("review-settings");
    const saved = saveBrainSettings(
      { review: { enabled: true, model: "chatgpt-review", reviewerModel: "codex/gpt-6-luna-high" } },
      repoDir
    );
    expect(saved.review.enabled).toBe(true);
    expect(saved.review.model).toBe("chatgpt-review");
    expect(saved.review.reviewerModel).toBe("codex/gpt-6-luna-high");
    expect(computeSettingsRestartRequired()).toEqual([]);

    const html = renderControlPanelHtml();
    expect(html).toContain("setReviewEnabled");
    expect(html).toContain("setReviewModel");
    expect(html).toContain("setReviewerModel");
    const scriptMatches = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/gi));
    for (const m of scriptMatches) {
      expect(() => new Function(m[1])).not.toThrow();
    }
  });
});

describe("Phase 33: git-review deterministic bundle & parser", () => {
  test("normalizeGitHubCommitUrl handles HTTPS, SSH, .git, and non-GitHub remotes", () => {
    const sha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    expect(normalizeGitHubCommitUrl("https://github.com/evinelias/antigravity-brain.git", sha)).toBe(
      `https://github.com/evinelias/antigravity-brain/commit/${sha}`
    );
    expect(normalizeGitHubCommitUrl("git@github.com:evinelias/antigravity-brain.git", sha)).toBe(
      `https://github.com/evinelias/antigravity-brain/commit/${sha}`
    );
    expect(normalizeGitHubCommitUrl("https://gitlab.com/org/repo.git", sha)).toBeNull();
  });

  test("collectCommitReviewBundle extracts SHA, excludes lockfiles, rejects flag injection, and truncates cleanly", () => {
    const repoDir = makeTempDir("review-git");
    git(repoDir, ["init"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);
    git(repoDir, ["config", "user.name", "Test User"]);
    git(repoDir, ["remote", "add", "origin", "https://github.com/evinelias/antigravity-brain.git"]);

    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const x = 1;\n".repeat(40), "utf8");
    fs.writeFileSync(path.join(repoDir, "bun.lock"), "lock-data-should-be-excluded\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "feat: add app"]);

    const bundle = collectCommitReviewBundle(repoDir, { commitRef: "HEAD", maxDiffChars: 150 });
    expect(bundle.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(bundle.shortSha).toHaveLength(7);
    expect(bundle.subject).toBe("feat: add app");
    expect(bundle.commitUrl).toBe(`https://github.com/evinelias/antigravity-brain/commit/${bundle.sha}`);
    expect(bundle.changedFiles.some((f) => f.includes("app.ts"))).toBe(true);
    expect(bundle.diff).not.toContain("lock-data-should-be-excluded");
    expect(bundle.truncated).toBe(true);
    expect(bundle.diff).toContain("[DIFF TRUNCATED:");

    expect(() => collectCommitReviewBundle(repoDir, { commitRef: "--all" })).toThrow(/Unsafe or invalid/);
    expect(() => collectCommitReviewBundle(repoDir, { commitRef: "-n" })).toThrow(/Unsafe or invalid/);
  });

  test("parseReviewSummary extracts verdict and P0/P1/P2 counts", () => {
    const md = [
      "## Verdict",
      "CHANGES_RECOMMENDED",
      "",
      "## Findings",
      "- [P0] `scripts/a.ts:10` path traversal risk",
      "- [P1] `scripts/b.ts:20` missing null guard",
      "- [P1] `scripts/c.ts:30` race condition",
      "- [P2] `scripts/d.ts:40` unused var",
    ].join("\n");
    expect(parseReviewSummary(md)).toEqual({
      verdict: "CHANGES_RECOMMENDED",
      p0Count: 1,
      p1Count: 2,
      p2Count: 1,
    });
  });
});

describe("Phase 33: consult_brain prompt upgrade", () => {
  test("buildConsultBrainSystemPrompt and buildConsultBrainUserPrompt include review contract and REVIEW.md", () => {
    const sys = buildConsultBrainSystemPrompt();
    expect(sys).toContain("REVIEW.md");
    expect(sys).toContain("## Phase Objective");
    expect(sys).toContain("## Verification Plan");
    expect(sys).toContain("ORCHESTRATOR_STATUS: CONTINUE");

    const withReview = buildConsultBrainUserPrompt({
      memory: "mem",
      handout: "hand",
      review: "## Verdict\nAPPROVE",
      workerNote: "note",
    });
    expect(withReview).toContain("## REVIEW.md (Independent Critic)");
    expect(withReview).toContain("APPROVE");

    const withoutReview = buildConsultBrainUserPrompt({
      memory: "mem",
      handout: "hand",
    });
    expect(withoutReview).not.toContain("REVIEW.md");
  });
});

describe("Phase 34: selectReviewComboTargets ranked selection & [P1] empty-combo guard", () => {
  test("prefers Tier 1 paid models when available and Tier 2 on current live catalog", () => {
    expect(
      selectReviewComboTargets(["codex/gpt-6-luna-high", "codex/gpt-6.2-sol-medium", "codex/codex-auto-review"])
    ).toEqual(["codex/gpt-6.2-sol-medium", "codex/gpt-6-luna-high", "codex/codex-auto-review"]);

    const liveCatalog = [
      "codex/codex-auto-review",
      "codex/gpt-5.6-terra",
      "codex/gpt-5.6-luna",
      "codex/gpt-6-luna",
      "codex/gpt-6-luna-medium",
      "codex/gpt-6-luna-high",
      "codex/gpt-reserve-high",
    ];
    expect(selectReviewComboTargets(liveCatalog, "auto", 3)).toEqual([
      "codex/gpt-6-luna-high",
      "codex/gpt-5.6-terra",
      "codex/gpt-6-luna-medium",
    ]);
  });

  test("never returns empty when unrecognized codex/* models exist ([P1] fix) and returns [] for zero codex models", () => {
    expect(selectReviewComboTargets(["codex/future-x", "codex/future-y"])).toEqual([
      "codex/future-x",
      "codex/future-y",
    ]);
    expect(selectReviewComboTargets(["gemini-4-neon-thinking"])).toEqual([]);
  });

  test("honors valid pinned preferredModel and falls back gracefully when absent", () => {
    const liveCatalog = ["codex/codex-auto-review", "codex/gpt-5.6-terra", "codex/gpt-6-luna-high"];
    expect(selectReviewComboTargets(liveCatalog, "codex/codex-auto-review", 3)).toEqual([
      "codex/codex-auto-review",
      "codex/gpt-6-luna-high",
      "codex/gpt-5.6-terra",
    ]);
    expect(selectReviewComboTargets(liveCatalog, "codex/nonexistent", 3)).toEqual([
      "codex/gpt-6-luna-high",
      "codex/gpt-5.6-terra",
      "codex/codex-auto-review",
    ]);
  });
});

describe("Phase 37: REVIEW.md placeholder parser & unanimous DONE gate", () => {
  test("ignores None./N/A placeholders under severity headings and counts real findings", () => {
    const emptyReview = [
      "# Independent Commit Review",
      "- **Commit**: `a238e1cee5c0650aea5d2f917615a14d3c894a11` (a238e1c)",
      "## Verdict",
      "APPROVE_WITH_NOTES",
      "## Findings",
      "### [P0]",
      "None.",
      "### [P1]",
      "- None.",
      "### [P2]",
      "* N/A",
    ].join("\n");
    expect(parseReviewSummary(emptyReview)).toEqual({
      verdict: "APPROVE_WITH_NOTES",
      p0Count: 0,
      p1Count: 0,
      p2Count: 0,
    });
    expect(extractReviewCommitSha(emptyReview)).toBe("a238e1cee5c0650aea5d2f917615a14d3c894a11");

    const realFindings = [
      "## Verdict",
      "CHANGES_RECOMMENDED",
      "## Findings",
      "### [P0]",
      "1. Auth bypass on admin route",
      "### [P1]",
      "- Missing null check in parser",
      "- Unbounded retry loop",
      "### [P2]",
      "None found.",
    ].join("\n");
    expect(parseReviewSummary(realFindings)).toEqual({
      verdict: "CHANGES_RECOMMENDED",
      p0Count: 1,
      p1Count: 2,
      p2Count: 0,
    });

    const parenthesizedHeadings = [
      "## Verdict",
      "APPROVE_WITH_NOTES",
      "## Findings",
      "### [P0] (Critical/Security/Data-loss)",
      "None.",
      "### [P1] (Bug/Contract/Reliability)",
      "None.",
      "### [P2] (Minor/Maintainability)",
      "None.",
    ].join("\n");
    expect(parseReviewSummary(parenthesizedHeadings)).toEqual({
      verdict: "APPROVE_WITH_NOTES",
      p0Count: 0,
      p1Count: 0,
      p2Count: 0,
    });
  });

  test("evaluateUnanimousDoneGate enforces unanimous Neon + ChatGPT DONE agreement", () => {
    const sha = "a238e1cee5c0650aea5d2f917615a14d3c894a11";
    expect(
      evaluateUnanimousDoneGate(
        "DONE",
        { verdict: "APPROVED", p0Count: 0, p1Count: 0, commitSha: sha },
        { expectedCommitSha: sha, workingTreeClean: true, reviewComplete: true }
      )
    ).toEqual({ effectiveStatus: "DONE", doneBlockedByReview: false, reason: null });

    expect(
      evaluateUnanimousDoneGate(
        "DONE",
        { verdict: "APPROVE_WITH_NOTES", p0Count: 0, p1Count: 0, commitSha: sha },
        { expectedCommitSha: "a238e1c", workingTreeClean: true, reviewComplete: true }
      )
    ).toEqual({ effectiveStatus: "DONE", doneBlockedByReview: false, reason: null });

    const blockedP1 = evaluateUnanimousDoneGate(
      "DONE",
      { verdict: "APPROVE_WITH_NOTES", p0Count: 0, p1Count: 1, commitSha: sha },
      { expectedCommitSha: sha }
    );
    expect(blockedP1.effectiveStatus).toBe("CONTINUE");
    expect(blockedP1.doneBlockedByReview).toBe(true);

    const blockedVerdict = evaluateUnanimousDoneGate(
      "DONE",
      { verdict: "REQUEST_CHANGES", p0Count: 0, p1Count: 0, commitSha: sha },
      { expectedCommitSha: sha }
    );
    expect(blockedVerdict.effectiveStatus).toBe("CONTINUE");
    expect(blockedVerdict.doneBlockedByReview).toBe(true);

    const blockedMissing = evaluateUnanimousDoneGate("DONE", null, { expectedCommitSha: sha });
    expect(blockedMissing.effectiveStatus).toBe("CONTINUE");
    expect(blockedMissing.doneBlockedByReview).toBe(true);

    const blockedMismatch = evaluateUnanimousDoneGate(
      "DONE",
      { verdict: "APPROVED", p0Count: 0, p1Count: 0, commitSha: "1111111" },
      { expectedCommitSha: sha }
    );
    expect(blockedMismatch.effectiveStatus).toBe("CONTINUE");
    expect(blockedMismatch.doneBlockedByReview).toBe(true);

    const blockedMissingHead = evaluateUnanimousDoneGate(
      "DONE",
      { verdict: "APPROVED", p0Count: 0, p1Count: 0, commitSha: sha },
      { expectedCommitSha: "", requireReview: true }
    );
    expect(blockedMissingHead.effectiveStatus).toBe("CONTINUE");
    expect(blockedMissingHead.doneBlockedByReview).toBe(true);

    const blockedMalformedSha = evaluateUnanimousDoneGate(
      "DONE",
      { verdict: "APPROVED", p0Count: 0, p1Count: 0, commitSha: "not-a-sha" },
      { expectedCommitSha: sha, requireReview: true }
    );
    expect(blockedMalformedSha.effectiveStatus).toBe("CONTINUE");
    expect(blockedMalformedSha.doneBlockedByReview).toBe(true);

    const blockedMissingReviewSha = evaluateUnanimousDoneGate(
      "DONE",
      { verdict: "APPROVED", p0Count: 0, p1Count: 0, commitSha: null },
      { expectedCommitSha: sha, requireReview: true }
    );
    expect(blockedMissingReviewSha.effectiveStatus).toBe("CONTINUE");
    expect(blockedMissingReviewSha.doneBlockedByReview).toBe(true);

    expect(evaluateUnanimousDoneGate("CONTINUE", null)).toEqual({
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: false,
      reason: null,
    });
    expect(evaluateUnanimousDoneGate("NEED_HUMAN", null)).toEqual({
      effectiveStatus: "NEED_HUMAN",
      doneBlockedByReview: false,
      reason: null,
    });
  });
});

describe("Phase 39: strict verdict parsing, diff batching, and clean-tree gate", () => {
  test("rejects negated verdicts, prose substrings, and conflicting verdict lines", () => {
    expect(
      parseReviewSummary("## Verdict\nThe change is NOT APPROVED.\nAPPROVE_WITH_NOTES would be wrong.").verdict
    ).toBe("UNKNOWN");
    expect(parseReviewSummary("Verdict: NOT APPROVED").verdict).toBe("UNKNOWN");
    expect(parseReviewSummary("## Verdict\nThis cannot be APPROVED until fixed.").verdict).toBe("UNKNOWN");
    expect(parseReviewSummary("Verdict: APPROVE\nVerdict: CHANGES_REQUESTED").verdict).toBe("UNKNOWN");

    expect(parseReviewSummary("Verdict: APPROVE").verdict).toBe("APPROVE");
    expect(parseReviewSummary("## Verdict\nAPPROVE_WITH_NOTES").verdict).toBe("APPROVE_WITH_NOTES");
    expect(parseReviewSummary("## Verdict\nCHANGES_REQUESTED").verdict).toBe("CHANGES_RECOMMENDED");
    expect(parseReviewSummary('```json\n{"verdict":"APPROVE_WITH_NOTES"}\n```').verdict).toBe("APPROVE_WITH_NOTES");
  });

  test("parseReviewMetadata and evaluateUnanimousDoneGate reject incomplete or truncated reviews", () => {
    const sha = "a238e1cee5c0650aea5d2f917615a14d3c894a11";
    const incompleteMd = [
      `Commit: ${sha}`,
      "ReviewComplete: false",
      "ReviewedFiles: 2/5",
      "Truncated: true",
      "Verdict: APPROVE",
    ].join("\n");
    const meta = parseReviewMetadata(incompleteMd);
    expect(meta).toEqual({
      reviewComplete: false,
      reviewedFileCount: 2,
      totalFileCount: 5,
      truncated: true,
      commitSha: sha,
    });

    const blockedIncomplete = evaluateUnanimousDoneGate(
      "DONE",
      { verdict: "APPROVE", p0Count: 0, p1Count: 0, ...meta },
      { expectedCommitSha: sha, workingTreeClean: true, requireReview: true }
    );
    expect(blockedIncomplete.effectiveStatus).toBe("CONTINUE");
    expect(blockedIncomplete.doneBlockedByReview).toBe(true);

    const blockedPartialFiles = evaluateUnanimousDoneGate(
      "DONE",
      {
        verdict: "APPROVE",
        p0Count: 0,
        p1Count: 0,
        commitSha: sha,
        reviewComplete: true,
        truncated: false,
        reviewedFileCount: 3,
        totalFileCount: 5,
      },
      { expectedCommitSha: sha, workingTreeClean: true, requireReview: true }
    );
    expect(blockedPartialFiles.effectiveStatus).toBe("CONTINUE");
    expect(blockedPartialFiles.doneBlockedByReview).toBe(true);

    const blockedDirty = evaluateUnanimousDoneGate(
      "DONE",
      {
        verdict: "APPROVE",
        p0Count: 0,
        p1Count: 0,
        commitSha: sha,
        reviewComplete: true,
        truncated: false,
        reviewedFileCount: 5,
        totalFileCount: 5,
      },
      { expectedCommitSha: sha, workingTreeClean: false, requireReview: true }
    );
    expect(blockedDirty.effectiveStatus).toBe("CONTINUE");
    expect(blockedDirty.doneBlockedByReview).toBe(true);
  });

  test("collectCommitReviewBatches splits multi-file commits and getGitWorkingTreeStatus enforces clean tree", () => {
    const repoDir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-phase39-git-"));
    tempDirs.push(repoDir);

    const run = (args: string[]) =>
      spawnSync("git", args, { cwd: repoDir, shell: false, encoding: "utf8" });

    expect(run(["init"]).status).toBe(0);
    run(["config", "user.email", "test@example.com"]);
    run(["config", "user.name", "Test User"]);

    fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = " + "'x'".repeat(30) + ";\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "b.ts"), "export const b = " + "'y'".repeat(30) + ";\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "c.ts"), "export const c = " + "'z'".repeat(30) + ";\n", "utf8");
    expect(run(["add", "a.ts", "b.ts", "c.ts"]).status).toBe(0);
    expect(run(["commit", "-m", "feat: three files"]).status).toBe(0);

    const batchBundle = collectCommitReviewBatches(repoDir, "HEAD", { maxDiffChars: 220 });
    expect(batchBundle.totalFileCount).toBe(3);
    expect(batchBundle.batches.length).toBeGreaterThanOrEqual(2);
    expect(batchBundle.batches.flatMap((b) => b.files).sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(batchBundle.truncated).toBe(false);

    // Only .orchestrator/ changes -> still clean
    fs.mkdirSync(path.join(repoDir, ".orchestrator"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".orchestrator", "REVIEW.md"), "ok\n", "utf8");
    expect(getGitWorkingTreeStatus(repoDir).clean).toBe(true);

    // Non-.orchestrator/ modification -> dirty
    fs.writeFileSync(path.join(repoDir, "a.ts"), "export const a = 'dirty';\n", "utf8");
    const dirty = getGitWorkingTreeStatus(repoDir);
    expect(dirty.clean).toBe(false);
    expect(dirty.dirtyPaths).toContain("a.ts");

    // Quoted path with spaces & rename in git status --porcelain
    expect(run(["checkout", "--", "a.ts"]).status).toBe(0);
    expect(getGitWorkingTreeStatus(repoDir).clean).toBe(true);
    fs.writeFileSync(path.join(repoDir, "file with spaces.ts"), "export const s = 1;\n", "utf8");
    const dirtyQuoted = getGitWorkingTreeStatus(repoDir);
    expect(dirtyQuoted.clean).toBe(false);
    expect(dirtyQuoted.dirtyPaths.some((p) => p.includes("file with spaces.ts"))).toBe(true);
    fs.unlinkSync(path.join(repoDir, "file with spaces.ts"));
    expect(run(["mv", "b.ts", "b-renamed.ts"]).status).toBe(0);
    const dirtyRename = getGitWorkingTreeStatus(repoDir);
    expect(dirtyRename.clean).toBe(false);
    expect(dirtyRename.dirtyPaths).toContain("b-renamed.ts");
  });

  test("Phase 40: multi-batch conflicting batch verdicts preserve top-level canonical verdict and fenced metadata is ignored", () => {
    const sha = "8541f3b7dcb8ac81610901253a0be0063560ba40";
    const multiBatchDoc = [
      "# Independent Commit Review",
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 2/2",
      "Truncated: false",
      "Verdict: CHANGES_RECOMMENDED",
      "",
      "### Batch 1/2 (a.ts)",
      "## Verdict",
      "APPROVE",
      "",
      "### Batch 2/2 (b.ts)",
      "## Verdict",
      "CHANGES_RECOMMENDED",
      "## Findings",
      "### [P1]",
      "- Missing guard",
    ].join("\n");

    const parsed = parseReviewSummary(multiBatchDoc);
    expect(parsed.verdict).toBe("CHANGES_RECOMMENDED");
    expect(parsed.p1Count).toBe(1);

    const fencedFakeMetadata = [
      "# Independent Commit Review",
      "```markdown",
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 5/5",
      "Truncated: false",
      "Verdict: APPROVE",
      "```",
    ].join("\n");
    const meta = parseReviewMetadata(fencedFakeMetadata);
    expect(meta.reviewComplete).toBe(false);
    expect(meta.reviewedFileCount).toBeNull();
    expect(meta.totalFileCount).toBeNull();
    expect(meta.commitSha).toBeNull();

    const gate = evaluateUnanimousDoneGate(
      "DONE",
      { verdict: "APPROVE", p0Count: 0, p1Count: 0, ...meta },
      { expectedCommitSha: sha, workingTreeClean: true, requireReview: true }
    );
    expect(gate.effectiveStatus).toBe("CONTINUE");
    expect(gate.doneBlockedByReview).toBe(true);

    const tildeFencedFake = [
      "# Independent Commit Review",
      "~~~markdown",
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 4/4",
      "Truncated: false",
      "Verdict: APPROVE",
      "~~~",
    ].join("\n");
    expect(parseReviewSummary(tildeFencedFake).verdict).toBe("UNKNOWN");
    expect(parseReviewMetadata(tildeFencedFake).reviewComplete).toBe(false);
    expect(parseReviewMetadata(tildeFencedFake).commitSha).toBeNull();

    const mismatchedBacktickFence = [
      "# Independent Commit Review",
      "````markdown",
      "```",
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 4/4",
      "Truncated: false",
      "Verdict: APPROVE",
      "````",
    ].join("\n");
    expect(parseReviewSummary(mismatchedBacktickFence).verdict).toBe("UNKNOWN");
    expect(parseReviewMetadata(mismatchedBacktickFence).reviewComplete).toBe(false);
    expect(parseReviewMetadata(mismatchedBacktickFence).commitSha).toBeNull();

    const fourSpaceIndentedFence = [
      "# Independent Commit Review",
      "    ```ts",
      "    // 4-space indented code block, not a CommonMark fence opener",
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 3/3",
      "Truncated: false",
      "Verdict: APPROVE",
    ].join("\n");
    expect(parseReviewSummary(fourSpaceIndentedFence).verdict).toBe("APPROVE");
    expect(parseReviewMetadata(fourSpaceIndentedFence)).toEqual({
      reviewComplete: true,
      reviewedFileCount: 3,
      totalFileCount: 3,
      truncated: false,
      commitSha: sha,
    });
  });
});

describe("Phase 43: review.reviewerModel resolution & headless ensureHeadReviewBeforeDone", () => {
  test("resolveReviewRequestModel maps auto/blank to review.model and preserves pinned reviewerModel", () => {
    expect(
      resolveReviewRequestModel({
        review: { ...DEFAULT_BRAIN_SETTINGS.review, model: "brain-review", reviewerModel: "auto" },
      })
    ).toBe("brain-review");
    expect(
      resolveReviewRequestModel({
        review: { ...DEFAULT_BRAIN_SETTINGS.review, model: "brain-review", reviewerModel: "   " },
      })
    ).toBe("brain-review");
    expect(
      resolveReviewRequestModel({
        review: { ...DEFAULT_BRAIN_SETTINGS.review, model: "brain-review", reviewerModel: "codex/gpt-6-luna-high" },
      })
    ).toBe("codex/gpt-6-luna-high");
  });

  test("ensureHeadReviewBeforeDone enforces clean, complete, matching HEAD review", async () => {
    const repoDir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-phase43-runner-"));
    tempDirs.push(repoDir);
    const run = (args: string[]) =>
      spawnSync("git", args, { cwd: repoDir, shell: false, encoding: "utf8" });

    expect(run(["init"]).status).toBe(0);
    run(["config", "user.email", "test@example.com"]);
    run(["config", "user.name", "Test User"]);
    fs.writeFileSync(path.join(repoDir, "app.ts"), "export const x = 1;\n", "utf8");
    expect(run(["add", "app.ts"]).status).toBe(0);
    expect(run(["commit", "-m", "init"]).status).toBe(0);
    const headSha = run(["rev-parse", "HEAD"]).stdout.trim();

    const schemaMap = new Map<string, unknown>([
      ["review_commit", { properties: { workspaceRoot: {}, commitRef: {} } }],
    ]);
    let calls = 0;
    const noopClient: McpClientLike = {
      callTool: async () => {
        calls += 1;
        return { content: [] };
      },
    };

    // 1. requireReview: false skips review_commit
    const disabled = await ensureHeadReviewBeforeDone(repoDir, noopClient, schemaMap, { requireReview: false });
    expect(disabled).toEqual({ allowed: true, reason: null, invokedReview: false, reviewBlockedByFindings: false });
    expect(calls).toBe(0);

    // 2. Existing valid REVIEW.md for HEAD is reused without calling review_commit
    fs.mkdirSync(path.join(repoDir, ".orchestrator"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".orchestrator", "REVIEW.md"),
      [
        `Commit: ${headSha}`,
        "ReviewComplete: true",
        "ReviewedFiles: 1/1",
        "Truncated: false",
        "Verdict: APPROVE",
      ].join("\n"),
      "utf8"
    );
    const reused = await ensureHeadReviewBeforeDone(repoDir, noopClient, schemaMap, { requireReview: true });
    expect(reused).toEqual({ allowed: true, reason: null, invokedReview: false, reviewBlockedByFindings: false });
    expect(calls).toBe(0);

    // 3. Stale REVIEW.md triggers review_commit; APPROVE_WITH_NOTES allows DONE
    fs.writeFileSync(
      path.join(repoDir, ".orchestrator", "REVIEW.md"),
      `Commit: 0000000\nReviewComplete: true\nReviewedFiles: 1/1\nTruncated: false\nVerdict: APPROVE\n`,
      "utf8"
    );
    const approveClient: McpClientLike = {
      callTool: async () => {
        calls += 1;
        fs.writeFileSync(
          path.join(repoDir, ".orchestrator", "REVIEW.md"),
          `Commit: ${headSha}\nReviewComplete: true\nReviewedFiles: 1/1\nTruncated: false\nVerdict: APPROVE_WITH_NOTES\n`,
          "utf8"
        );
        return { content: [] };
      },
    };
    const refreshed = await ensureHeadReviewBeforeDone(repoDir, approveClient, schemaMap, { requireReview: true });
    expect(refreshed).toEqual({ allowed: true, reason: null, invokedReview: true, reviewBlockedByFindings: false });
    expect(calls).toBe(1);

    // 4. Invoked review_commit returning CHANGES_RECOMMENDED + P1 blocks DONE
    fs.unlinkSync(path.join(repoDir, ".orchestrator", "REVIEW.md"));
    const changesClient: McpClientLike = {
      callTool: async () => {
        fs.writeFileSync(
          path.join(repoDir, ".orchestrator", "REVIEW.md"),
          [
            `Commit: ${headSha}`,
            "ReviewComplete: true",
            "ReviewedFiles: 1/1",
            "Truncated: false",
            "Verdict: CHANGES_RECOMMENDED",
            "## Findings",
            "### [P1]",
            "- Fix edge case",
          ].join("\n"),
          "utf8"
        );
        return { content: [] };
      },
    };
    const blockedFindings = await ensureHeadReviewBeforeDone(repoDir, changesClient, schemaMap, { requireReview: true });
    expect(blockedFindings.allowed).toBe(false);
    expect(blockedFindings.invokedReview).toBe(true);
    expect(blockedFindings.reviewBlockedByFindings).toBe(true);

    // 5. Failing review_commit fails closed
    fs.unlinkSync(path.join(repoDir, ".orchestrator", "REVIEW.md"));
    const failingClient: McpClientLike = {
      callTool: async () => {
        throw new Error("network down");
      },
    };
    const blockedErr = await ensureHeadReviewBeforeDone(repoDir, failingClient, schemaMap, { requireReview: true });
    expect(blockedErr.allowed).toBe(false);
    expect(blockedErr.invokedReview).toBe(true);
    expect(blockedErr.reason).toContain("network down");

    // 6. Phase 44 P1 fix: unreadable REVIEW.md (directory in place of file) fails closed without throwing
    fs.mkdirSync(path.join(repoDir, ".orchestrator", "REVIEW.md"), { recursive: true });
    const blockedUnreadable = await ensureHeadReviewBeforeDone(repoDir, noopClient, schemaMap, { requireReview: true });
    expect(blockedUnreadable.allowed).toBe(false);
    expect(blockedUnreadable.reason).toContain("Failed to read .orchestrator/REVIEW.md");
    fs.rmSync(path.join(repoDir, ".orchestrator", "REVIEW.md"), { recursive: true, force: true });

    // 7. Phase 44 P2 fix: runHeadlessLoop intercepts DONE when review blocks, and exits 0 when review approves
    let consultCalls = 0;
    const states: Array<{ status?: string; phase?: string }> = [];
    const loopClient: McpClientLike = {
      callTool: async ({ name }) => {
        if (name === "consult_brain") {
          consultCalls += 1;
          if (consultCalls === 2 && fs.existsSync(path.join(repoDir, ".orchestrator", "REVIEW.md"))) {
            fs.unlinkSync(path.join(repoDir, ".orchestrator", "REVIEW.md"));
          }
          return {
            content: [{ type: "text", text: "ORCHESTRATOR_STATUS: DONE\nShouldStop: true\nStopReason: status_done" }],
          };
        }
        if (name === "review_commit") {
          // Turn 1 returns CHANGES_RECOMMENDED, Turn 2 returns APPROVE
          const verdict = consultCalls === 1 ? "CHANGES_RECOMMENDED\n## Findings\n### [P1]\n- Need fix" : "APPROVE";
          fs.writeFileSync(
            path.join(repoDir, ".orchestrator", "REVIEW.md"),
            `Commit: ${headSha}\nReviewComplete: true\nReviewedFiles: 1/1\nTruncated: false\nVerdict: ${verdict}\n`,
            "utf8"
          );
          return { content: [] };
        }
        return { content: [] };
      },
    };
    const cfg = parseRunnerArgs(["--workspace", repoDir, "--max-turns", "3"]);
    const exitCode = await runHeadlessLoop(cfg, loopClient, schemaMap, {
      requireReview: true,
      log: () => {},
      persistState: (p) => states.push({ status: p.status, phase: p.phase }),
    });
    expect(exitCode).toBe(0);
    expect(consultCalls).toBe(2);
    expect(states.some((s) => s.phase === "review-blocked" && s.status === "running")).toBe(true);
    expect(states[states.length - 1]).toEqual({ status: "done", phase: "halted" });
  });

  test("Phase 48: collectCommitReviewBatches includes bounded lockfile dependency summary alongside source diff", () => {
    const repoDir = fs.mkdtempSync(path.join(process.cwd(), ".tmp-phase48-lockfile-"));
    tempDirs.push(repoDir);
    const run = (args: string[]) =>
      spawnSync("git", args, { cwd: repoDir, shell: false, encoding: "utf8" });

    expect(run(["init"]).status).toBe(0);
    run(["config", "user.email", "test@example.com"]);
    run(["config", "user.name", "Test User"]);

    fs.writeFileSync(path.join(repoDir, "index.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(
      path.join(repoDir, "bun.lock"),
      Array.from({ length: 10 }, (_, i) => `pkg-${i}: "1.0.${i}"`).join("\n") + "\n",
      "utf8"
    );
    expect(run(["add", "index.ts", "bun.lock"]).status).toBe(0);
    expect(run(["commit", "-m", "chore: update small deps and index"]).status).toBe(0);

    const batches = collectCommitReviewBatches(repoDir, "HEAD", { maxDiffChars: 6000 });
    expect(batches.totalFileCount).toBe(2);
    expect(batches.files.sort()).toEqual(["bun.lock", "index.ts"]);
    expect(batches.truncated).toBe(false);
    const combinedDiff = batches.batches.map((b) => b.diff).join("\n");
    expect(combinedDiff).toContain("[LOCKFILE DEPENDENCY SUMMARY: bun.lock]");
    expect(combinedDiff).not.toContain("[LOCKFILE PREVIEW TRUNCATED:");
    expect(combinedDiff).toContain("export const v = 1;");

    // Phase 51: large lockfile whose summary is truncated sets truncated=true and blocks DONE gate
    fs.writeFileSync(
      path.join(repoDir, "bun.lock"),
      Array.from({ length: 120 }, (_, i) => `pkg-${i}: "2.0.${i}"`).join("\n") + "\n",
      "utf8"
    );
    expect(run(["add", "bun.lock"]).status).toBe(0);
    expect(run(["commit", "-m", "chore: large lockfile update"]).status).toBe(0);
    const largeLock = collectCommitReviewBatches(repoDir, "HEAD", { maxDiffChars: 3000 });
    expect(largeLock.truncated).toBe(true);
    expect(largeLock.batches.map((b) => b.diff).join("\n")).toContain("[LOCKFILE PREVIEW TRUNCATED:");

    const largeSha = run(["rev-parse", "HEAD"]).stdout.trim();
    const truncatedMeta = parseReviewMetadata(
      `Commit: ${largeSha}\nReviewComplete: false\nReviewedFiles: 1/1\nTruncated: true\nVerdict: APPROVE\n`
    );
    const gate = evaluateUnanimousDoneGate(
      "DONE",
      { verdict: "APPROVE", p0Count: 0, p1Count: 0, ...truncatedMeta },
      { expectedCommitSha: largeSha, workingTreeClean: true, requireReview: true }
    );
    expect(gate.effectiveStatus).toBe("CONTINUE");
    expect(gate.doneBlockedByReview).toBe(true);

    // Phase 49: minified assets remain visible and small maxDiffChars bounds total lockfile summary
    fs.writeFileSync(path.join(repoDir, "app.min.js"), "console.log(1);\n", "utf8");
    expect(run(["add", "app.min.js"]).status).toBe(0);
    expect(run(["commit", "-m", "chore: add minified asset"]).status).toBe(0);
    const minBatches = collectCommitReviewBatches(repoDir, "HEAD", { maxDiffChars: 6000 });
    expect(minBatches.files).toContain("app.min.js");

    const smallLock = collectCommitReviewBatches(repoDir, "HEAD~1", { maxDiffChars: 260 });
    const lockBatch = smallLock.batches.find((b) => b.files.includes("bun.lock"));
    expect(lockBatch).toBeDefined();
    expect(lockBatch!.diff.length).toBeLessThanOrEqual(260);
  });
});

describe("Phase 56: structured JSON review verdicts, fail-closed validation, and multi-batch aggregation", () => {
  const sha = "a238e1cee5c0650aea5d2f917615a14d3c894a11";

  test("parses valid standalone and top-level structured JSON verdicts (DONE/APPROVE, CONTINUE, NEED_HUMAN) with metadata and counts", () => {
    const doneJson = JSON.stringify({
      verdict: "DONE",
      commitSha: sha,
      reviewComplete: true,
      reviewedFiles: "3/3",
      truncated: false,
      p0Count: 0,
      p1Count: 0,
      p2Count: 1,
    });
    expect(parseReviewSummary(doneJson)).toEqual({
      verdict: "APPROVE",
      p0Count: 0,
      p1Count: 0,
      p2Count: 1,
    });
    const doneMeta = parseReviewMetadata(doneJson);
    expect(doneMeta).toEqual({
      reviewComplete: true,
      reviewedFileCount: 3,
      totalFileCount: 3,
      truncated: false,
      commitSha: sha,
    });
    expect(
      evaluateUnanimousDoneGate(
        "DONE",
        { ...parseReviewSummary(doneJson), ...doneMeta },
        { expectedCommitSha: sha, workingTreeClean: true, requireReview: true }
      )
    ).toEqual({ effectiveStatus: "DONE", doneBlockedByReview: false, reason: null });

    const continueJson = [
      "# Independent Commit Review",
      "## Verdict",
      "```json",
      JSON.stringify({
        verdict: "CONTINUE",
        commitSha: sha,
        reviewComplete: true,
        reviewedFiles: ["a.ts", "b.ts"],
        totalFiles: 2,
        findings: [
          { severity: "P1", file: "a.ts", message: "Missing bounds check" },
          { severity: "P2", file: "b.ts", message: "Rename helper" },
        ],
      }),
      "```",
    ].join("\n");
    const continueSummary = parseReviewSummary(continueJson);
    expect(continueSummary).toEqual({
      verdict: "CONTINUE",
      p0Count: 0,
      p1Count: 1,
      p2Count: 1,
    });
    const continueMeta = parseReviewMetadata(continueJson);
    expect(continueMeta.reviewedFileCount).toBe(2);
    expect(continueMeta.totalFileCount).toBe(2);
    expect(continueMeta.reviewComplete).toBe(true);
    expect(
      evaluateUnanimousDoneGate(
        "DONE",
        { ...continueSummary, ...continueMeta },
        { expectedCommitSha: sha, workingTreeClean: true, requireReview: true }
      ).doneBlockedByReview
    ).toBe(true);

    const needHumanJson = JSON.stringify({
      verdict: "NEED_HUMAN",
      commitSha: sha,
      reviewComplete: true,
      reviewedFiles: 2,
      totalFiles: 2,
      findings: {
        P0: ["Ambiguous auth policy"],
        P1: ["None"],
        P2: [],
      },
    });
    const needHumanSummary = parseReviewSummary(needHumanJson);
    expect(needHumanSummary).toEqual({
      verdict: "NEED_HUMAN",
      p0Count: 1,
      p1Count: 0,
      p2Count: 0,
    });
    expect(
      evaluateUnanimousDoneGate(
        "DONE",
        { ...needHumanSummary, ...parseReviewMetadata(needHumanJson) },
        { expectedCommitSha: sha, workingTreeClean: true, requireReview: true }
      ).doneBlockedByReview
    ).toBe(true);
  });

  test("fails closed on malformed JSON, unknown/negated JSON verdicts, and conflicting JSON-vs-prose verdicts", () => {
    const malformedStandalone = '{"verdict": "APPROVE", "reviewComplete": true';
    expect(parseStrictVerdict(malformedStandalone)).toBe("UNKNOWN");
    expect(parseReviewMetadata(malformedStandalone).reviewComplete).toBe(false);

    const malformedInVerdictBlock = [
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 2/2",
      "## Verdict",
      "APPROVE",
      "```json",
      '{"verdict": "APPROVE",',
      "```",
    ].join("\n");
    expect(parseStrictVerdict(malformedInVerdictBlock)).toBe("UNKNOWN");
    expect(parseReviewMetadata(malformedInVerdictBlock).reviewComplete).toBe(false);

    const unknownVerdictJson = JSON.stringify({ verdict: "LGTM", reviewComplete: true, reviewedFiles: "1/1" });
    expect(parseStrictVerdict(unknownVerdictJson)).toBe("UNKNOWN");
    expect(parseReviewMetadata(unknownVerdictJson).reviewComplete).toBe(false);

    const negatedVerdictJson = JSON.stringify({ verdict: "NOT APPROVED", reviewComplete: true, reviewedFiles: "1/1" });
    expect(parseStrictVerdict(negatedVerdictJson)).toBe("UNKNOWN");
    expect(parseReviewMetadata(negatedVerdictJson).reviewComplete).toBe(false);

    const conflictingProseAndJson = [
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 2/2",
      "## Verdict",
      "APPROVE",
      "```json",
      JSON.stringify({ verdict: "CHANGES_RECOMMENDED", p1Count: 1 }),
      "```",
    ].join("\n");
    const conflictSummary = parseReviewSummary(conflictingProseAndJson);
    expect(conflictSummary.verdict).toBe("UNKNOWN");
    expect(conflictSummary.p1Count).toBe(1);
    expect(
      evaluateUnanimousDoneGate(
        "DONE",
        { ...conflictSummary, ...parseReviewMetadata(conflictingProseAndJson) },
        { expectedCommitSha: sha, workingTreeClean: true, requireReview: true }
      ).doneBlockedByReview
    ).toBe(true);
  });

  test("fenced example JSON inside review commentary or findings does not override the real top-level verdict", () => {
    const changesWithExampleApprove = [
      "# Independent Commit Review",
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 2/2",
      "Truncated: false",
      "## Verdict",
      "CHANGES_RECOMMENDED",
      "## Findings",
      "- [P1] Parser must ignore illustrative example payloads:",
      "```json",
      JSON.stringify({ verdict: "APPROVE", reviewComplete: true, reviewedFiles: "2/2", p0Count: 0, p1Count: 0 }),
      "```",
      "## Commentary",
      "```json",
      JSON.stringify({ verdict: "DONE" }),
      "```",
    ].join("\n");
    expect(parseReviewSummary(changesWithExampleApprove)).toEqual({
      verdict: "CHANGES_RECOMMENDED",
      p0Count: 0,
      p1Count: 1,
      p2Count: 0,
    });

    const approveWithExampleFailure = [
      "# Independent Commit Review",
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 2/2",
      "Truncated: false",
      "## Verdict",
      "APPROVE",
      "## Notes",
      "Example rejected payload from test fixture:",
      "```json",
      JSON.stringify({ verdict: "CHANGES_RECOMMENDED", p0Count: 3, reviewComplete: false }),
      "```",
    ].join("\n");
    expect(parseReviewSummary(approveWithExampleFailure)).toEqual({
      verdict: "APPROVE",
      p0Count: 0,
      p1Count: 0,
      p2Count: 0,
    });
    expect(parseReviewMetadata(approveWithExampleFailure).reviewComplete).toBe(true);
  });

  test("multi-batch review aggregation prevents one batch's DONE/APPROVE from masking another batch's CONTINUE, NEED_HUMAN, or P1", () => {
    const batchContinueMaskedByTopApprove = [
      "# Independent Commit Review",
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 2/2",
      "Truncated: false",
      "Verdict: APPROVE",
      "",
      "### Batch 1/2 (a.ts)",
      "```json",
      JSON.stringify({ verdict: "DONE", p0Count: 0, p1Count: 0 }),
      "```",
      "",
      "### Batch 2/2 (b.ts)",
      "```json",
      JSON.stringify({ verdict: "CONTINUE", findings: [{ severity: "P1", message: "Race in lock reclaim" }] }),
      "```",
    ].join("\n");
    const maskedSummary = parseReviewSummary(batchContinueMaskedByTopApprove);
    expect(maskedSummary.verdict).toBe("CONTINUE");
    expect(maskedSummary.p1Count).toBe(1);
    expect(
      evaluateUnanimousDoneGate(
        "DONE",
        { ...maskedSummary, ...parseReviewMetadata(batchContinueMaskedByTopApprove) },
        { expectedCommitSha: sha, workingTreeClean: true, requireReview: true }
      ).doneBlockedByReview
    ).toBe(true);

    const batchApprovePlusP1 = [
      "# Independent Commit Review",
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 2/2",
      "Truncated: false",
      "",
      "### Batch 1/2 (a.ts)",
      "## Verdict",
      "APPROVE",
      "",
      "### Batch 2/2 (b.ts)",
      "## Verdict",
      "APPROVE_WITH_NOTES",
      "## Findings",
      "### [P1]",
      "- Unhandled rejection in stream reader",
    ].join("\n");
    const batchP1Summary = parseReviewSummary(batchApprovePlusP1);
    expect(batchP1Summary.verdict).toBe("APPROVE_WITH_NOTES");
    expect(batchP1Summary.p1Count).toBe(1);
    expect(
      evaluateUnanimousDoneGate(
        "DONE",
        { ...batchP1Summary, ...parseReviewMetadata(batchApprovePlusP1) },
        { expectedCommitSha: sha, workingTreeClean: true, requireReview: true }
      ).doneBlockedByReview
    ).toBe(true);

    const batchNeedHuman = [
      "### Batch 1/2 (a.ts)",
      "```json",
      JSON.stringify({ verdict: "APPROVE" }),
      "```",
      "### Batch 2/2 (b.ts)",
      "```json",
      JSON.stringify({ verdict: "NEED_HUMAN" }),
      "```",
    ].join("\n");
    expect(parseStrictVerdict(batchNeedHuman)).toBe("NEED_HUMAN");

    const batchMalformedJson = [
      `Commit: ${sha}`,
      "ReviewComplete: true",
      "ReviewedFiles: 2/2",
      "Verdict: APPROVE",
      "### Batch 1/2 (a.ts)",
      "```json",
      JSON.stringify({ verdict: "APPROVE" }),
      "```",
      "### Batch 2/2 (b.ts)",
      "```json",
      '{"verdict": "APPROVE",',
      "```",
    ].join("\n");
    expect(parseStrictVerdict(batchMalformedJson)).toBe("UNKNOWN");
    expect(parseReviewMetadata(batchMalformedJson).reviewComplete).toBe(false);
  });
});
