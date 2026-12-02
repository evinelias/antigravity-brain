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

export function parseReviewSummary(markdown: string): ParsedReviewSummary {
  const verdictMatch = markdown.match(/##\s*Verdict[\s\S]{0,120}?\b(APPROVE_WITH_NOTES|CHANGES_RECOMMENDED|APPROVE)\b/i);
  const verdict = verdictMatch ? verdictMatch[1].toUpperCase() : "UNKNOWN";
  const p0Count = (markdown.match(/\[P0\]/gi) ?? []).length;
  const p1Count = (markdown.match(/\[P1\]/gi) ?? []).length;
  const p2Count = (markdown.match(/\[P2\]/gi) ?? []).length;
  return { verdict, p0Count, p1Count, p2Count };
}
