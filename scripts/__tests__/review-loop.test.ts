import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildConsultBrainSystemPrompt, buildConsultBrainUserPrompt } from "../brain-mcp.ts";
import { computeSettingsRestartRequired, selectReviewComboTargets } from "../control-panel.ts";
import { renderControlPanelHtml } from "../control-panel-ui.ts";
import {
  collectCommitReviewBundle,
  normalizeGitHubCommitUrl,
  parseReviewSummary,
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
