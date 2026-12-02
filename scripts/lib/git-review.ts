import { spawnSync } from "node:child_process";

export interface CommitReviewBundle {
  sha: string;
  shortSha: string;
  subject: string;
  authorDate: string;
  commitUrl: string | null;
  changedFiles: string[];
  diffStat: string;
  diff: string;
  totalDiffChars: number;
  truncated: boolean;
}

export interface ParsedReviewSummary {
  verdict: string;
  p0Count: number;
  p1Count: number;
  p2Count: number;
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/~^-]+$/;

function runGit(workspaceRoot: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd: workspaceRoot,
    shell: false,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 15_000,
  });
  if (res.error) {
    return { ok: false, stdout: "", stderr: res.error.message };
  }
  return {
    ok: res.status === 0,
    stdout: (res.stdout || "").trimEnd(),
    stderr: (res.stderr || "").trim(),
  };
}

/**
 * Normalizes HTTPS or SSH GitHub remote URLs into a canonical commit permalink.
 */
export function normalizeGitHubCommitUrl(remoteUrl: string, sha: string): string | null {
  const raw = remoteUrl.trim();
  const cleanSha = sha.trim();
  if (!raw || !/^[0-9a-fA-F]{7,40}$/.test(cleanSha)) {
    return null;
  }
  const httpsMatch = raw.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (httpsMatch) {
    return `https://github.com/${httpsMatch[1]}/${httpsMatch[2]}/commit/${cleanSha}`;
  }
  const sshMatch = raw.match(/^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
  if (sshMatch) {
    return `https://github.com/${sshMatch[1]}/${sshMatch[2]}/commit/${cleanSha}`;
  }
  return null;
}

/**
 * Collects deterministic commit metadata and a bounded unified diff using shell-free git invocations.
 */
export function collectCommitReviewBundle(
  workspaceRoot: string,
  opts?: { commitRef?: string; maxDiffChars?: number }
): CommitReviewBundle {
  const commitRef = (opts?.commitRef ?? "HEAD").trim() || "HEAD";
  if (commitRef.startsWith("-") || !SAFE_GIT_REF_RE.test(commitRef)) {
    throw new Error(`Unsafe or invalid git commitRef: '${commitRef}'`);
  }
  const maxDiffChars = Math.min(120_000, Math.max(100, Math.floor(opts?.maxDiffChars ?? 24_000)));

  const rev = runGit(workspaceRoot, ["rev-parse", "--verify", `${commitRef}^{commit}`]);
  if (!rev.ok || !rev.stdout) {
    throw new Error(`Failed to resolve git commit '${commitRef}': ${rev.stderr || "unknown error"}`);
  }
  const sha = rev.stdout.trim();
  const shortSha = sha.slice(0, 7);

  const meta = runGit(workspaceRoot, ["show", "-s", "--format=%s%n%aI", sha]);
  if (!meta.ok) {
    throw new Error(`Failed to read commit metadata for ${shortSha}: ${meta.stderr}`);
  }
  const [subject = "", authorDate = ""] = meta.stdout.split(/\r?\n/);

  const nameStatus = runGit(workspaceRoot, ["show", "--name-status", "--format=", sha]);
  const changedFiles = nameStatus.ok
    ? nameStatus.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    : [];

  const statRes = runGit(workspaceRoot, ["show", "--stat", "--format=", sha]);
  const diffStat = statRes.ok ? statRes.stdout.trim() : "";

  const diffRes = runGit(workspaceRoot, [
    "show",
    "--format=",
    "--unified=3",
    sha,
    "--",
    ".",
    ":(exclude)bun.lock",
    ":(exclude)package-lock.json",
    ":(exclude)yarn.lock",
    ":(exclude)pnpm-lock.yaml",
    ":(exclude)*.min.js",
    ":(exclude)*.min.css",
  ]);
  if (!diffRes.ok) {
    throw new Error(`Failed to extract commit diff for ${shortSha}: ${diffRes.stderr}`);
  }

  const fullDiff = diffRes.stdout;
  const totalDiffChars = fullDiff.length;
  let diff = fullDiff;
  let truncated = false;
  if (totalDiffChars > maxDiffChars) {
    const omitted = totalDiffChars - maxDiffChars;
    diff = `${fullDiff.slice(0, maxDiffChars)}\n\n[DIFF TRUNCATED: omitted ${omitted} chars out of ${totalDiffChars} total chars]`;
    truncated = true;
  }

  const remoteRes = runGit(workspaceRoot, ["remote", "get-url", "origin"]);
  const commitUrl = remoteRes.ok ? normalizeGitHubCommitUrl(remoteRes.stdout, sha) : null;

  return {
    sha,
    shortSha,
    subject,
    authorDate,
    commitUrl,
    changedFiles,
    diffStat,
    diff,
    totalDiffChars,
    truncated,
  };
}

export function buildReviewerSystemPrompt(): string {
  return [
    "You are an independent, unbiased senior code reviewer and critic.",
    "Inspect ONLY the provided commit metadata, changed file list, and unified diff.",
    "Focus on correctness bugs, security/path-traversal/injection risks, race conditions, error-handling gaps, contract drift, and missing tests.",
    "Output structured Markdown with these exact sections:",
    "## Verdict",
    "One of: APPROVE | APPROVE_WITH_NOTES | CHANGES_RECOMMENDED",
    "",
    "## Findings",
    "Group findings by [P0] (Critical/Security/Data-loss), [P1] (Bug/Contract/Reliability), and [P2] (Minor/Maintainability).",
    "For each finding, cite file:line (or file + symbol), concrete impact, and minimal fix. If none, write 'None'.",
    "",
    "## Test Coverage Gaps",
    "Concise bullet points of missing tests, or 'None'.",
    "",
    "Do NOT rewrite whole files and do NOT output ORCHESTRATOR_STATUS.",
  ].join("\n");
}

export function buildReviewerUserPrompt(bundle: CommitReviewBundle): string {
  const lines = [
    `## Commit Metadata`,
    `- **SHA**: ${bundle.sha} (${bundle.shortSha})`,
    `- **Subject**: ${bundle.subject}`,
    `- **Date**: ${bundle.authorDate}`,
    ...(bundle.commitUrl ? [`- **Reference URL (metadata only)**: ${bundle.commitUrl}`] : []),
    "",
    "## Changed Files (`--name-status`)",
    bundle.changedFiles.length > 0 ? bundle.changedFiles.join("\n") : "(none)",
    "",
    "## Diff Stat",
    bundle.diffStat || "(none)",
    "",
    "## Unified Diff",
    "```diff",
    bundle.diff || "(empty diff)",
    "```",
  ];
  return lines.join("\n");
}

const NEGATIVE_PLACEHOLDER_RE =
  /^(?:none|n\/a|na|nil|no\s+findings|no\s+issues|no\s+p[012]\s+findings|no\s+p[012]\s+issues|none\s+found)\.?$/i;

function isEmptyOrNegativeFindingLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed === "---" || /^#{1,6}\s/.test(trimmed) || /^```/.test(trimmed)) {
    return true;
  }
  const stripped = trimmed
    .replace(/^(?:[-*+•]|\d+[.)])\s+/, "")
    .replace(/^(?:\*\*|__)(.*?)(?:\*\*|__)$/, "$1")
    .trim();
  if (!stripped) {
    return true;
  }
  return NEGATIVE_PLACEHOLDER_RE.test(stripped);
}

function normalizeParsedVerdict(raw?: string): string {
  if (!raw) return "UNKNOWN";
  const upper = raw.toUpperCase();
  if (upper === "APPROVED") return "APPROVE";
  if (upper === "REQUEST_CHANGES") return "CHANGES_RECOMMENDED";
  return upper;
}

function isApprovingVerdict(verdict: string): boolean {
  const upper = verdict.trim().toUpperCase();
  return upper === "APPROVE" || upper === "APPROVED" || upper === "APPROVE_WITH_NOTES";
}

export function extractReviewCommitSha(markdown: string): string | null {
  const patterns = [
    /-\s*\*\*SHA\*\*:\s*`?([0-9a-fA-F]{7,40})`?/i,
    /-\s*\*\*Commit(?:\s+SHA)?\*\*:\s*`?([0-9a-fA-F]{7,40})`?/i,
    /^#+\s*.*?\bcommit\b[\s:`(-]+([0-9a-fA-F]{7,40})\b/im,
    /\b(?:commit|sha)\s*:\s*`?([0-9a-fA-F]{7,40})`?/i,
  ];
  for (const re of patterns) {
    const match = markdown.match(re);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

export function parseReviewSummary(markdown: string): ParsedReviewSummary {
  const verdictMatch = markdown.match(
    /##\s*Verdict[\s\S]{0,160}?\b(APPROVE_WITH_NOTES|CHANGES_RECOMMENDED|REQUEST_CHANGES|APPROVED|APPROVE)\b/i
  );
  const verdict = normalizeParsedVerdict(verdictMatch?.[1]);

  const counts = { P0: 0, P1: 0, P2: 0 };
  const lines = markdown.split(/\r?\n/);
  let currentBucket: "P0" | "P1" | "P2" | null = null;
  let inFindingsSection = false;
  let inCodeFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) {
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();

      if (level <= 2) {
        inFindingsSection = /^findings\b/i.test(headingText);
      }

      const bucketHeading = headingText.match(/\[(P[012])\]/i);
      if (bucketHeading) {
        const key = bucketHeading[1].toUpperCase() as "P0" | "P1" | "P2";
        currentBucket = key;
        const remainder = headingText.replace(/\[P[012]\]/i, "").replace(/^[:\s-]+/, "").trim();
        if (remainder && !isEmptyOrNegativeFindingLine(remainder) && !/^(critical|bug|minor|findings|issues)\b/i.test(remainder)) {
          counts[key] += 1;
        }
        continue;
      }

      if (level <= 2) {
        currentBucket = null;
      } else if (currentBucket) {
        currentBucket = null;
      }
      continue;
    }

    if (currentBucket) {
      if (isEmptyOrNegativeFindingLine(trimmed)) {
        continue;
      }
      const isListItem = /^(?:[-*+•]|\d+[.)])\s+/.test(trimmed);
      if (isListItem) {
        const inlineTag = trimmed.match(/\[(P[012])\]/i);
        const targetKey = inlineTag ? (inlineTag[1].toUpperCase() as "P0" | "P1" | "P2") : currentBucket;
        const contentAfterTag = trimmed
          .replace(/^(?:[-*+•]|\d+[.)])\s+/, "")
          .replace(/\[P[012]\]\s*:?\s*/i, "")
          .trim();
        if (!isEmptyOrNegativeFindingLine(contentAfterTag)) {
          counts[targetKey] += 1;
        }
      }
      continue;
    }

    const inlineMatch = trimmed.match(/^(?:[-*+•]|\d+[.)])?\s*(?:\*\*|__)?\[(P[012])\](?:\*\*|__)?\s*:?\s*(.*)$/i);
    if (inlineMatch) {
      const key = inlineMatch[1].toUpperCase() as "P0" | "P1" | "P2";
      const rest = inlineMatch[2].trim();
      if (!isEmptyOrNegativeFindingLine(rest)) {
        counts[key] += 1;
      }
    } else if (inFindingsSection && isEmptyOrNegativeFindingLine(trimmed)) {
      continue;
    }
  }

  return {
    verdict,
    p0Count: counts.P0,
    p1Count: counts.P1,
    p2Count: counts.P2,
  };
}

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

function commitShaMatches(expected: string, actual: string): boolean {
  const exp = expected.trim().toLowerCase();
  const act = actual.trim().toLowerCase();
  if (!HEX_SHA_RE.test(exp) || !HEX_SHA_RE.test(act)) return false;
  return exp === act || act.startsWith(exp) || exp.startsWith(act);
}

export function evaluateUnanimousDoneGate(
  brainStatus: "CONTINUE" | "DONE" | "NEED_HUMAN",
  reviewSummary: ReviewGateSummary | null,
  opts?: { expectedCommitSha?: string; requireReview?: boolean; reviewCommitSha?: string | null }
): UnanimousDoneGateResult {
  if (brainStatus !== "DONE") {
    return { effectiveStatus: brainStatus, doneBlockedByReview: false, reason: null };
  }

  if (opts?.requireReview === false) {
    return { effectiveStatus: "DONE", doneBlockedByReview: false, reason: null };
  }

  if (!reviewSummary) {
    return {
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: true,
      reason: "Post-commit review summary is missing.",
    };
  }

  const expectedSha = opts?.expectedCommitSha?.trim() ?? "";
  if (!HEX_SHA_RE.test(expectedSha)) {
    return {
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: true,
      reason: "Current repository HEAD commit SHA could not be determined.",
    };
  }

  const actualCommitSha = (reviewSummary.commitSha ?? opts?.reviewCommitSha ?? "").trim();
  if (!actualCommitSha) {
    return {
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: true,
      reason: `Review summary is missing commit SHA (expected ${expectedSha.slice(0, 7)}).`,
    };
  }
  if (!commitShaMatches(expectedSha, actualCommitSha)) {
    return {
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: true,
      reason: `Review commit SHA (${actualCommitSha.slice(0, 7)}) does not match expected commit (${expectedSha.slice(0, 7)}).`,
    };
  }

  if (!isApprovingVerdict(reviewSummary.verdict)) {
    return {
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: true,
      reason: `Review verdict is ${reviewSummary.verdict} (requires APPROVE or APPROVE_WITH_NOTES).`,
    };
  }

  const p0 = reviewSummary.p0Count ?? reviewSummary.p0 ?? 0;
  const p1 = reviewSummary.p1Count ?? reviewSummary.p1 ?? 0;
  if (p0 > 0 || p1 > 0) {
    return {
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: true,
      reason: `Review reported blocking findings (P0: ${p0}, P1: ${p1}).`,
    };
  }

  return { effectiveStatus: "DONE", doneBlockedByReview: false, reason: null };
}
