import { spawnSync } from "node:child_process";
import { z } from "zod";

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

export interface CommitReviewBatch {
  batchIndex: number;
  totalBatches: number;
  files: string[];
  diff: string;
}

export interface CommitReviewBatchBundle {
  sha: string;
  shortSha: string;
  subject: string;
  author: string;
  date: string;
  commitUrl: string | null;
  totalFileCount: number;
  files: string[];
  batches: CommitReviewBatch[];
  oversizedFiles: string[];
  truncated: boolean;
}

export interface GitWorkingTreeStatus {
  clean: boolean;
  dirtyPaths: string[];
  error?: string;
}

export interface ParsedReviewSummary {
  verdict: string;
  p0Count: number;
  p1Count: number;
  p2Count: number;
}

export interface ParsedReviewMetadata {
  reviewComplete: boolean;
  reviewedFileCount: number | null;
  totalFileCount: number | null;
  truncated: boolean;
  commitSha: string | null;
}

export interface ReviewGateSummary {
  verdict: string;
  p0Count?: number;
  p1Count?: number;
  p2Count?: number;
  p0?: number;
  p1?: number;
  p2?: number;
  commitSha?: string | null;
  reviewComplete?: boolean;
  truncated?: boolean;
  reviewedFileCount?: number | null;
  totalFileCount?: number | null;
}

export interface EvaluateUnanimousDoneGateOptions {
  expectedCommitSha?: string;
  requireReview?: boolean;
  reviewCommitSha?: string | null;
  workingTreeClean?: boolean;
  reviewComplete?: boolean;
  truncated?: boolean;
  reviewedFileCount?: number | null;
  totalFileCount?: number | null;
}

export interface UnanimousDoneGateResult {
  effectiveStatus: "CONTINUE" | "DONE" | "NEED_HUMAN";
  doneBlockedByReview: boolean;
  reason: string | null;
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/~^-]+$/;

const LOCKFILE_BASENAMES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
]);

function isLockfilePath(filePath: string): boolean {
  const base = filePath.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  return LOCKFILE_BASENAMES.has(base);
}

const LOCKFILE_PATHSPEC_EXCLUDES = [
  ":(exclude)bun.lock",
  ":(exclude)bun.lockb",
  ":(exclude)package-lock.json",
  ":(exclude)yarn.lock",
  ":(exclude)pnpm-lock.yaml",
  ":(exclude)*.min.js",
  ":(exclude)*.min.css",
];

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
    ...LOCKFILE_PATHSPEC_EXCLUDES,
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

/**
 * Splits a commit's changed files into bounded diff batches <= maxDiffChars without silent truncation.
 * If any single file diff exceeds maxDiffChars, it is recorded in oversizedFiles and truncated is set to true.
 */
export function collectCommitReviewBatches(
  workspaceRoot: string,
  commitRef = "HEAD",
  opts?: { maxDiffChars?: number; excludeLockfiles?: boolean }
): CommitReviewBatchBundle {
  const ref = (commitRef ?? "HEAD").trim() || "HEAD";
  if (ref.startsWith("-") || !SAFE_GIT_REF_RE.test(ref)) {
    throw new Error(`Unsafe or invalid git commitRef: '${ref}'`);
  }
  const maxDiffChars = Math.min(120_000, Math.max(100, Math.floor(opts?.maxDiffChars ?? 24_000)));
  const excludeLockfiles = opts?.excludeLockfiles ?? true;

  const rev = runGit(workspaceRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!rev.ok || !rev.stdout) {
    throw new Error(`Failed to resolve git commit '${ref}': ${rev.stderr || "unknown error"}`);
  }
  const sha = rev.stdout.trim();
  const shortSha = sha.slice(0, 7);

  const meta = runGit(workspaceRoot, ["show", "-s", "--format=%s%n%an%n%aI", sha]);
  if (!meta.ok) {
    throw new Error(`Failed to read commit metadata for ${shortSha}: ${meta.stderr}`);
  }
  const [subject = "", author = "", date = ""] = meta.stdout.split(/\r?\n/);

  const remoteRes = runGit(workspaceRoot, ["remote", "get-url", "origin"]);
  const commitUrl = remoteRes.ok ? normalizeGitHubCommitUrl(remoteRes.stdout, sha) : null;

  const listArgs = [
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "-r",
    "-z",
    "--root",
    sha,
    "--",
    ".",
  ];
  const filesRes = runGit(workspaceRoot, listArgs);
  if (!filesRes.ok) {
    throw new Error(`Failed to list commit files for ${shortSha}: ${filesRes.stderr}`);
  }

  const files = filesRes.stdout
    .split("\0")
    .map((entry) => entry.replace(/^\r?\n+/, ""))
    .filter(Boolean);

  const rawBatches: Array<{ files: string[]; diff: string }> = [];
  const oversizedFiles: string[] = [];
  let lockfileTruncated = false;
  let currentFiles: string[] = [];
  let currentDiff = "";

  const flushCurrent = () => {
    if (currentFiles.length > 0) {
      rawBatches.push({ files: currentFiles, diff: currentDiff });
      currentFiles = [];
      currentDiff = "";
    }
  };

  for (const file of files) {
    let fileDiff: string;
    if (excludeLockfiles && isLockfilePath(file)) {
      const statRes = runGit(workspaceRoot, ["show", "--stat", "--format=", sha, "--", `:(literal)${file}`]);
      const rawDiffRes = runGit(workspaceRoot, [
        "show",
        "--format=",
        "--unified=0",
        sha,
        "--",
        `:(literal)${file}`,
      ]);
      if (!rawDiffRes.ok) {
        throw new Error(`Failed to extract lockfile summary for '${file}' in ${shortSha}: ${rawDiffRes.stderr}`);
      }
      const header = `[LOCKFILE DEPENDENCY SUMMARY: ${file}]\n`;
      const statLine = statRes.ok ? statRes.stdout.trim() : file;
      const body = rawDiffRes.stdout;
      const fullSummary = `${header}${statLine}\n${body}`;
      const cap = Math.min(maxDiffChars, Math.max(200, Math.floor(maxDiffChars * 0.4) + header.length + statLine.length + 80));
      const effectiveLimit = Math.min(maxDiffChars, cap);
      if (fullSummary.length > effectiveLimit) {
        lockfileTruncated = true;
        const marker = `\n[LOCKFILE PREVIEW TRUNCATED: omitted ${fullSummary.length - effectiveLimit} chars]`;
        const keep = Math.max(0, effectiveLimit - marker.length);
        fileDiff =
          keep > 0
            ? `${fullSummary.slice(0, keep)}${marker}`
            : fullSummary.slice(0, effectiveLimit);
      } else {
        fileDiff = fullSummary;
      }
    } else {
      const fileDiffRes = runGit(workspaceRoot, ["show", "--format=", "--unified=3", sha, "--", `:(literal)${file}`]);
      if (!fileDiffRes.ok) {
        throw new Error(`Failed to extract diff for '${file}' in ${shortSha}: ${fileDiffRes.stderr}`);
      }
      fileDiff = fileDiffRes.stdout;

      if (fileDiff.length > maxDiffChars) {
        flushCurrent();
        oversizedFiles.push(file);
        const marker = `\n\n[DIFF TRUNCATED: file '${file}' exceeded maxDiffChars (${maxDiffChars})]`;
        const keepChars = Math.max(0, maxDiffChars - marker.length);
        const boundedDiff =
          keepChars > 0 ? `${fileDiff.slice(0, keepChars)}${marker}` : marker.slice(0, maxDiffChars);
        rawBatches.push({ files: [file], diff: boundedDiff });
        continue;
      }
    }

    const separator = currentDiff.length > 0 ? "\n" : "";
    if (currentFiles.length > 0 && currentDiff.length + separator.length + fileDiff.length > maxDiffChars) {
      flushCurrent();
    }

    currentFiles.push(file);
    currentDiff = currentDiff.length > 0 ? `${currentDiff}\n${fileDiff}` : fileDiff;
  }

  flushCurrent();

  const totalBatches = rawBatches.length;
  const batches: CommitReviewBatch[] = rawBatches.map((batch, idx) => ({
    batchIndex: idx + 1,
    totalBatches,
    files: batch.files,
    diff: batch.diff,
  }));

  return {
    sha,
    shortSha,
    subject,
    author,
    date,
    commitUrl,
    totalFileCount: files.length,
    files,
    batches,
    oversizedFiles,
    truncated: oversizedFiles.length > 0 || lockfileTruncated,
  };
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function isOrchestratorPath(relPath: string): boolean {
  const normalized = unquoteGitPath(relPath).replace(/\\/g, "/").replace(/^\.\//, "");
  return normalized === ".orchestrator" || normalized.startsWith(".orchestrator/");
}

/**
 * Checks git working tree cleanliness, ignoring paths inside .orchestrator/.
 * Fails closed (clean: false) on git errors or any non-.orchestrator/ dirty/untracked path.
 */
export function getGitWorkingTreeStatus(workspaceRoot: string): GitWorkingTreeStatus {
  const res = runGit(workspaceRoot, ["status", "--porcelain", "--untracked-files=normal"]);
  if (!res.ok) {
    return {
      clean: false,
      dirtyPaths: [],
      error: res.stderr || "Failed to query git working tree status.",
    };
  }

  const dirtyPaths: string[] = [];
  const lines = res.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  for (const line of lines) {
    if (line.length < 4) {
      dirtyPaths.push(line.trim());
      continue;
    }
    const rawPathPart = line.slice(3).trim();
    const candidates = rawPathPart.includes(" -> ")
      ? rawPathPart.split(" -> ").map((p) => unquoteGitPath(p))
      : [unquoteGitPath(rawPathPart)];

    const nonOrchestrator = candidates.filter((p) => p.length > 0 && !isOrchestratorPath(p));
    if (nonOrchestrator.length > 0) {
      dirtyPaths.push(...nonOrchestrator);
    }
  }

  return {
    clean: dirtyPaths.length === 0,
    dirtyPaths,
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

const HEX_SHA_RE = /^[0-9a-f]{7,40}$/i;

function commitShaMatches(expected: string, actual: string): boolean {
  const exp = expected.trim().toLowerCase();
  const act = actual.trim().toLowerCase();
  if (!HEX_SHA_RE.test(exp) || !HEX_SHA_RE.test(act)) return false;
  return exp === act || act.startsWith(exp) || exp.startsWith(act);
}

const STRICT_VERDICT_ENUM = z.enum([
  "APPROVE",
  "APPROVED",
  "APPROVE_WITH_NOTES",
  "CHANGES_RECOMMENDED",
  "CHANGES_REQUESTED",
  "REQUEST_CHANGES",
  "DONE",
  "CONTINUE",
  "NEED_HUMAN",
]);

const STANDALONE_VERDICT_LINE_RE =
  /^\s*(?:[-*]\s*)?(?:\*\*)?(?:Verdict(?:\*\*)?\s*:\s*(?:\*\*)?\s*)?(?:\*\*)?(APPROVE|APPROVED|APPROVE_WITH_NOTES|CHANGES_RECOMMENDED|CHANGES_REQUESTED|REQUEST_CHANGES|DONE|CONTINUE|NEED_HUMAN)(?:\*\*)?\s*$/;

const NEGATED_VERDICT_RE =
  /\b(?:not|cannot\s+be|can't\s+be|never|do\s+not|don't|unable\s+to)\s+(?:be\s+)?(?:approve|approved|approve_with_notes|done)\b/i;

const VERDICT_SEVERITY_RANK: Record<string, number> = {
  APPROVE: 1,
  APPROVE_WITH_NOTES: 2,
  CONTINUE: 3,
  CHANGES_RECOMMENDED: 4,
  NEED_HUMAN: 5,
  UNKNOWN: 6,
};

function normalizeParsedVerdict(raw?: string): string {
  if (!raw) return "UNKNOWN";
  const upper = raw.trim().toUpperCase();
  if (upper === "APPROVED" || upper === "DONE") return "APPROVE";
  if (upper === "REQUEST_CHANGES" || upper === "CHANGES_REQUESTED") return "CHANGES_RECOMMENDED";
  return upper;
}

function isApprovingVerdict(verdict: string): boolean {
  const upper = verdict.trim().toUpperCase();
  return upper === "APPROVE" || upper === "APPROVED" || upper === "APPROVE_WITH_NOTES";
}

function pickStricterVerdict(a: string, b: string): string {
  const rankA = VERDICT_SEVERITY_RANK[a] ?? VERDICT_SEVERITY_RANK.UNKNOWN;
  const rankB = VERDICT_SEVERITY_RANK[b] ?? VERDICT_SEVERITY_RANK.UNKNOWN;
  return rankB > rankA ? b : a;
}

interface SeverityCounts {
  P0: number;
  P1: number;
  P2: number;
}

interface ParsedStructuredJsonPayload {
  verdict: string;
  commitSha: string | null;
  reviewComplete: boolean | null;
  truncated: boolean | null;
  reviewedFileCount: number | null;
  totalFileCount: number | null;
  counts: SeverityCounts;
}

const REVIEW_JSON_SIGNAL_KEYS = new Set([
  "verdict",
  "reviewComplete",
  "reviewedFiles",
  "reviewedFileCount",
  "totalFiles",
  "totalFileCount",
  "truncated",
  "commitSha",
  "findings",
  "counts",
  "p0Count",
  "p1Count",
  "p2Count",
  "p0",
  "p1",
  "p2",
  "P0",
  "P1",
  "P2",
]);

function readNonNegativeInt(value: unknown): { ok: true; value: number } | { ok: false } {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return { ok: true, value };
  }
  return { ok: false };
}

function parseJsonSeverityCounts(obj: Record<string, unknown>): { ok: true; counts: SeverityCounts } | { ok: false } {
  const counts: SeverityCounts = { P0: 0, P1: 0, P2: 0 };

  const applyCountField = (source: Record<string, unknown>, key: "P0" | "P1" | "P2", aliases: string[]): boolean => {
    for (const alias of aliases) {
      if (alias in source && source[alias] !== undefined) {
        const parsed = readNonNegativeInt(source[alias]);
        if (!parsed.ok) return false;
        counts[key] = Math.max(counts[key], parsed.value);
      }
    }
    return true;
  };

  if (
    !applyCountField(obj, "P0", ["p0Count", "p0", "P0"]) ||
    !applyCountField(obj, "P1", ["p1Count", "p1", "P1"]) ||
    !applyCountField(obj, "P2", ["p2Count", "p2", "P2"])
  ) {
    return { ok: false };
  }

  if ("counts" in obj && obj.counts !== undefined) {
    if (typeof obj.counts !== "object" || obj.counts === null || Array.isArray(obj.counts)) {
      return { ok: false };
    }
    const countsObj = obj.counts as Record<string, unknown>;
    if (
      !applyCountField(countsObj, "P0", ["p0Count", "p0", "P0"]) ||
      !applyCountField(countsObj, "P1", ["p1Count", "p1", "P1"]) ||
      !applyCountField(countsObj, "P2", ["p2Count", "p2", "P2"])
    ) {
      return { ok: false };
    }
  }

  if ("findings" in obj && obj.findings !== undefined) {
    const fromFindings: SeverityCounts = { P0: 0, P1: 0, P2: 0 };
    if (Array.isArray(obj.findings)) {
      for (const item of obj.findings) {
        if (typeof item === "string") {
          const m = item.match(/\[(P[012])\]/i);
          if (m?.[1]) {
            const rest = item.replace(/\[P[012]\]\s*:?\s*/i, "").trim();
            if (!isEmptyOrNegativeFindingLine(rest)) {
              fromFindings[m[1].toUpperCase() as "P0" | "P1" | "P2"] += 1;
            }
          }
        } else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          const sev = typeof rec.severity === "string" ? rec.severity.trim().toUpperCase() : "";
          if (sev !== "P0" && sev !== "P1" && sev !== "P2") {
            return { ok: false };
          }
          fromFindings[sev] += 1;
        } else {
          return { ok: false };
        }
      }
    } else if (typeof obj.findings === "object" && obj.findings !== null) {
      const grouped = obj.findings as Record<string, unknown>;
      const bucketAliases: Array<["P0" | "P1" | "P2", string[]]> = [
        ["P0", ["P0", "p0"]],
        ["P1", ["P1", "p1"]],
        ["P2", ["P2", "p2"]],
      ];
      for (const [sev, aliases] of bucketAliases) {
        for (const alias of aliases) {
          if (alias in grouped && grouped[alias] !== undefined) {
            const val = grouped[alias];
            if (Array.isArray(val)) {
              for (const entry of val) {
                if (typeof entry === "string" && isEmptyOrNegativeFindingLine(entry)) {
                  continue;
                }
                fromFindings[sev] += 1;
              }
            } else {
              const parsed = readNonNegativeInt(val);
              if (!parsed.ok) return { ok: false };
              fromFindings[sev] = Math.max(fromFindings[sev], parsed.value);
            }
          }
        }
      }
    } else {
      return { ok: false };
    }

    counts.P0 = Math.max(counts.P0, fromFindings.P0);
    counts.P1 = Math.max(counts.P1, fromFindings.P1);
    counts.P2 = Math.max(counts.P2, fromFindings.P2);
  }

  return { ok: true, counts };
}

function parseStructuredReviewJsonObject(
  raw: unknown
): { status: "valid"; payload: ParsedStructuredJsonPayload } | { status: "invalid" } | { status: "unrelated" } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { status: "invalid" };
  }
  const obj = raw as Record<string, unknown>;
  const hasSignalKey = Object.keys(obj).some((k) => REVIEW_JSON_SIGNAL_KEYS.has(k));
  if (!hasSignalKey) {
    return { status: "unrelated" };
  }

  if (typeof obj.verdict !== "string") {
    return { status: "invalid" };
  }
  if (NEGATED_VERDICT_RE.test(obj.verdict)) {
    return { status: "invalid" };
  }
  const checkedVerdict = STRICT_VERDICT_ENUM.safeParse(obj.verdict.trim().toUpperCase());
  if (!checkedVerdict.success) {
    return { status: "invalid" };
  }
  const verdict = normalizeParsedVerdict(checkedVerdict.data);

  let commitSha: string | null = null;
  for (const shaKey of ["commitSha", "commit", "sha"]) {
    if (shaKey in obj && obj[shaKey] !== undefined && obj[shaKey] !== null) {
      if (typeof obj[shaKey] !== "string") return { status: "invalid" };
      const trimmedSha = obj[shaKey].trim();
      if (trimmedSha.length > 0) {
        if (!HEX_SHA_RE.test(trimmedSha)) return { status: "invalid" };
        const normalizedSha = trimmedSha.toLowerCase();
        if (commitSha && !commitShaMatches(commitSha, normalizedSha)) {
          return { status: "invalid" };
        }
        commitSha = normalizedSha;
      }
    }
  }

  let reviewComplete: boolean | null = null;
  if ("reviewComplete" in obj && obj.reviewComplete !== undefined) {
    if (typeof obj.reviewComplete !== "boolean") return { status: "invalid" };
    reviewComplete = obj.reviewComplete;
  }

  let truncated: boolean | null = null;
  if ("truncated" in obj && obj.truncated !== undefined) {
    if (typeof obj.truncated !== "boolean") return { status: "invalid" };
    truncated = obj.truncated;
  }

  let reviewedFileCount: number | null = null;
  let totalFileCount: number | null = null;

  if ("reviewedFiles" in obj && obj.reviewedFiles !== undefined) {
    const rf = obj.reviewedFiles;
    if (typeof rf === "string") {
      const ratio = rf.match(/^\s*(\d+)\s*(?:\/|of)\s*(\d+)\s*$/i);
      if (!ratio) return { status: "invalid" };
      reviewedFileCount = Number.parseInt(ratio[1], 10);
      totalFileCount = Number.parseInt(ratio[2], 10);
    } else if (typeof rf === "number") {
      const n = readNonNegativeInt(rf);
      if (!n.ok) return { status: "invalid" };
      reviewedFileCount = n.value;
    } else if (Array.isArray(rf)) {
      if (!rf.every((entry) => typeof entry === "string" && entry.trim().length > 0)) {
        return { status: "invalid" };
      }
      reviewedFileCount = rf.length;
    } else {
      return { ok: false } as never;
    }
  }

  if ("reviewedFileCount" in obj && obj.reviewedFileCount !== undefined) {
    const n = readNonNegativeInt(obj.reviewedFileCount);
    if (!n.ok) return { status: "invalid" };
    reviewedFileCount = n.value;
  }

  for (const totalKey of ["totalFileCount", "totalFiles"]) {
    if (totalKey in obj && obj[totalKey] !== undefined) {
      const n = readNonNegativeInt(obj[totalKey]);
      if (!n.ok) return { status: "invalid" };
      totalFileCount = n.value;
    }
  }

  const parsedCounts = parseJsonSeverityCounts(obj);
  if (!parsedCounts.ok) {
    return { status: "invalid" };
  }

  return {
    status: "valid",
    payload: {
      verdict,
      commitSha,
      reviewComplete,
      truncated,
      reviewedFileCount,
      totalFileCount,
      counts: parsedCounts.counts,
    },
  };
}

function stripCodeFences(markdown: string): string {
  const out: string[] = [];
  let activeFence: { char: "`" | "~"; len: number } | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    if (activeFence) {
      const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFence.char &&
        closeMatch[1].length >= activeFence.len
      ) {
        activeFence = null;
      }
      continue;
    }
    const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const char = openMatch[1][0] as "`" | "~";
      const info = openMatch[2] ?? "";
      if (char === "`" && info.includes("`")) {
        out.push(line);
        continue;
      }
      activeFence = { char, len: openMatch[1].length };
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

interface ParsedScopeResult {
  verdict: string | null;
  hasMalformedOrInvalidJson: boolean;
  unfencedLines: string[];
  jsonPayloads: ParsedStructuredJsonPayload[];
  counts: SeverityCounts;
}

function splitTopLevelAndBatches(markdown: string): { topLevel: string; batches: string[] } {
  const topLines: string[] = [];
  const batches: string[][] = [];
  let currentBatch: string[] | null = null;
  let activeFence: { char: "`" | "~"; len: number } | null = null;

  for (const line of markdown.split(/\r?\n/)) {
    if (activeFence) {
      const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFence.char &&
        closeMatch[1].length >= activeFence.len
      ) {
        activeFence = null;
      }
      if (currentBatch) currentBatch.push(line);
      else topLines.push(line);
      continue;
    }

    const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const char = openMatch[1][0] as "`" | "~";
      const info = openMatch[2] ?? "";
      if (!(char === "`" && info.includes("`"))) {
        activeFence = { char, len: openMatch[1].length };
      }
      if (currentBatch) currentBatch.push(line);
      else topLines.push(line);
      continue;
    }

    if (/^###\s+Batch\s+\d+\/\d+\b/i.test(line.trim())) {
      currentBatch = [];
      batches.push(currentBatch);
      continue;
    }

    if (currentBatch) currentBatch.push(line);
    else topLines.push(line);
  }

  return {
    topLevel: topLines.join("\n"),
    batches: batches.map((b) => b.join("\n")),
  };
}

function parseMarkdownFindings(unfencedLines: string[]): SeverityCounts {
  const counts: SeverityCounts = { P0: 0, P1: 0, P2: 0 };
  let currentBucket: "P0" | "P1" | "P2" | null = null;
  let inFindingsSection = false;

  for (const line of unfencedLines) {
    const trimmed = line.trim();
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
        if (
          remainder &&
          !isEmptyOrNegativeFindingLine(remainder) &&
          !/^\(?(critical|bug|minor|findings|issues)\b/i.test(remainder)
        ) {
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

  return counts;
}

function parseScope(scopeText: string): ParsedScopeResult {
  const trimmed = scopeText.trim();
  const jsonPayloads: ParsedStructuredJsonPayload[] = [];
  let hasMalformedOrInvalidJson = false;

  // Standalone raw JSON payload (including truncated/malformed JSON starting with '{')
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const checked = parseStructuredReviewJsonObject(parsed);
      if (checked.status === "valid") {
        jsonPayloads.push(checked.payload);
        return {
          verdict: checked.payload.verdict,
          hasMalformedOrInvalidJson: false,
          unfencedLines: [],
          jsonPayloads,
          counts: { ...checked.payload.counts },
        };
      }
      hasMalformedOrInvalidJson = true;
    } catch {
      hasMalformedOrInvalidJson = true;
    }
    return {
      verdict: "UNKNOWN",
      hasMalformedOrInvalidJson,
      unfencedLines: [],
      jsonPayloads: [],
      counts: { P0: 0, P1: 0, P2: 0 },
    };
  }

  const unfencedLines: string[] = [];
  const matchedVerdicts = new Set<string>();
  let hasNegatedVerdict = false;
  let currentSection: "preamble" | "verdict" | "other" = "preamble";
  let activeFence: {
    char: "`" | "~";
    len: number;
    lang: string;
    section: "preamble" | "verdict" | "other";
    lines: string[];
  } | null = null;
  let inlineJsonBuffer: string[] | null = null;

  const evaluateJsonCandidate = (body: string, section: "preamble" | "verdict" | "other", explicitJsonLang: boolean) => {
    const cleanBody = body.trim();
    if (!cleanBody) {
      if (section === "verdict" && explicitJsonLang) {
        hasMalformedOrInvalidJson = true;
      }
      return;
    }
    if (!cleanBody.startsWith("{") && !explicitJsonLang) {
      return;
    }
    try {
      const parsed = JSON.parse(cleanBody);
      const checked = parseStructuredReviewJsonObject(parsed);
      if (checked.status === "valid") {
        jsonPayloads.push(checked.payload);
        matchedVerdicts.add(checked.payload.verdict);
      } else if (checked.status === "invalid") {
        hasMalformedOrInvalidJson = true;
      } else if (section === "verdict") {
        hasMalformedOrInvalidJson = true;
      }
    } catch {
      if (section === "verdict" || explicitJsonLang || cleanBody.startsWith("{")) {
        hasMalformedOrInvalidJson = true;
      }
    }
  };

  const flushInlineJsonBuffer = () => {
    if (inlineJsonBuffer) {
      evaluateJsonCandidate(inlineJsonBuffer.join("\n"), "verdict", true);
      inlineJsonBuffer = null;
    }
  };

  for (const line of scopeText.split(/\r?\n/)) {
    if (activeFence) {
      const closeMatch = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFence.char &&
        closeMatch[1].length >= activeFence.len
      ) {
        const isJsonLang = activeFence.lang === "json" || activeFence.lang === "";
        if (isJsonLang && (activeFence.section === "verdict" || activeFence.section === "preamble")) {
          evaluateJsonCandidate(
            activeFence.lines.join("\n"),
            activeFence.section,
            activeFence.lang === "json"
          );
        }
        activeFence = null;
      } else {
        activeFence.lines.push(line);
      }
      continue;
    }

    const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const char = openMatch[1][0] as "`" | "~";
      const info = openMatch[2] ?? "";
      if (!(char === "`" && info.includes("`"))) {
        flushInlineJsonBuffer();
        const lang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        activeFence = {
          char,
          len: openMatch[1].length,
          lang,
          section: currentSection,
          lines: [],
        };
        continue;
      }
    }

    const lineTrimmed = line.trim();
    const headingMatch = lineTrimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      flushInlineJsonBuffer();
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      if (level >= 2) {
        if (/^(?:(?:review|batch)\s+)?verdict\b/i.test(headingText)) {
          currentSection = "verdict";
        } else {
          currentSection = "other";
        }
      }
      unfencedLines.push(line);
      continue;
    }

    if (inlineJsonBuffer) {
      inlineJsonBuffer.push(line);
      if (lineTrimmed.endsWith("}")) {
        try {
          JSON.parse(inlineJsonBuffer.join("\n"));
          flushInlineJsonBuffer();
        } catch {
          // Keep buffering until verdict section ends or closing brace completes JSON
        }
      }
      continue;
    }

    if (currentSection === "verdict" && lineTrimmed.startsWith("{")) {
      inlineJsonBuffer = [line];
      if (lineTrimmed.endsWith("}")) {
        flushInlineJsonBuffer();
      }
      continue;
    }

    unfencedLines.push(line);

    if (currentSection === "verdict" && NEGATED_VERDICT_RE.test(lineTrimmed)) {
      hasNegatedVerdict = true;
    }

    const standaloneMatch = line.match(STANDALONE_VERDICT_LINE_RE);
    if (standaloneMatch?.[1]) {
      matchedVerdicts.add(normalizeParsedVerdict(standaloneMatch[1]));
    }
  }

  flushInlineJsonBuffer();

  // Fail closed if a JSON verdict fence was left unterminated (truncated)
  if (activeFence) {
    const isJsonLang = activeFence.lang === "json" || activeFence.lang === "";
    if (isJsonLang && (activeFence.section === "verdict" || activeFence.section === "preamble")) {
      const body = activeFence.lines.join("\n").trim();
      if (activeFence.lang === "json" || body.startsWith("{")) {
        hasMalformedOrInvalidJson = true;
      }
    }
  }

  const mdCounts = parseMarkdownFindings(unfencedLines);
  const jsonCounts: SeverityCounts = { P0: 0, P1: 0, P2: 0 };
  for (const payload of jsonPayloads) {
    jsonCounts.P0 = Math.max(jsonCounts.P0, payload.counts.P0);
    jsonCounts.P1 = Math.max(jsonCounts.P1, payload.counts.P1);
    jsonCounts.P2 = Math.max(jsonCounts.P2, payload.counts.P2);
  }
  const counts: SeverityCounts = {
    P0: Math.max(mdCounts.P0, jsonCounts.P0),
    P1: Math.max(mdCounts.P1, jsonCounts.P1),
    P2: Math.max(mdCounts.P2, jsonCounts.P2),
  };

  let verdict: string | null;
  if (hasMalformedOrInvalidJson || hasNegatedVerdict || matchedVerdicts.size > 1) {
    verdict = "UNKNOWN";
  } else if (matchedVerdicts.size === 1) {
    verdict = Array.from(matchedVerdicts)[0];
  } else {
    verdict = null;
  }

  return {
    verdict,
    hasMalformedOrInvalidJson,
    unfencedLines,
    jsonPayloads,
    counts,
  };
}

export function parseStrictVerdict(markdown: string): string {
  const { topLevel, batches } = splitTopLevelAndBatches(markdown);
  const topScope = parseScope(topLevel);
  const batchScopes = batches.map((b) => parseScope(b));

  const batchVerdicts = batchScopes
    .map((s) => s.verdict)
    .filter((v): v is string => v !== null);

  let strictestBatchVerdict: string | null = null;
  for (const bv of batchVerdicts) {
    strictestBatchVerdict = strictestBatchVerdict ? pickStricterVerdict(strictestBatchVerdict, bv) : bv;
  }

  if (topScope.verdict === null && strictestBatchVerdict === null) {
    return "UNKNOWN";
  }
  if (topScope.verdict === null) {
    return strictestBatchVerdict!;
  }
  if (strictestBatchVerdict === null) {
    return topScope.verdict;
  }
  return pickStricterVerdict(topScope.verdict, strictestBatchVerdict);
}

export function extractReviewCommitSha(markdown: string): string | null {
  const { topLevel } = splitTopLevelAndBatches(markdown);
  const topScope = parseScope(topLevel);
  const unfenced = stripCodeFences(markdown);
  const patterns = [
    /-\s*\*\*SHA\*\*:\s*`?([0-9a-fA-F]{7,40})`?/i,
    /-\s*\*\*Commit(?:\s+SHA)?\*\*:\s*`?([0-9a-fA-F]{7,40})`?/i,
    /^#+\s*.*?\bcommit\b[\s:`(-]+([0-9a-fA-F]{7,40})\b/im,
    /\b(?:commit|sha)\s*:\s*`?([0-9a-fA-F]{7,40})`?/i,
  ];
  let proseSha: string | null = null;
  for (const re of patterns) {
    const match = unfenced.match(re);
    if (match?.[1]) {
      proseSha = match[1].toLowerCase();
      break;
    }
  }

  let jsonSha: string | null = null;
  for (const payload of topScope.jsonPayloads) {
    if (payload.commitSha) {
      if (jsonSha && !commitShaMatches(jsonSha, payload.commitSha)) {
        return null;
      }
      jsonSha = payload.commitSha;
    }
  }

  if (proseSha && jsonSha && !commitShaMatches(proseSha, jsonSha)) {
    return null;
  }
  return proseSha ?? jsonSha;
}

function parseBooleanValue(raw: string): boolean | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "yes" || normalized === "complete") return true;
  if (normalized === "false" || normalized === "no" || normalized === "incomplete" || normalized === "partial") {
    return false;
  }
  return null;
}

export function parseReviewMetadata(markdown: string): ParsedReviewMetadata {
  const { topLevel, batches } = splitTopLevelAndBatches(markdown);
  const topScope = parseScope(topLevel);
  const batchScopes = batches.map((b) => parseScope(b));
  const hasAnyInvalidJson =
    topScope.hasMalformedOrInvalidJson || batchScopes.some((s) => s.hasMalformedOrInvalidJson);

  const unfenced = stripCodeFences(markdown);
  const commitSha = extractReviewCommitSha(markdown);

  let explicitComplete: boolean | null = null;
  let explicitTruncated: boolean | null = null;
  let reviewedFileCount: number | null = null;
  let totalFileCount: number | null = null;

  const completeMatch = unfenced.match(
    /(?:^|\r?\n)\s*(?:[-*]\s*)?(?:\*\*)?(?:Review\s+Complete|reviewComplete)(?:\*\*)?\s*:\s*(?:\*\*)?(true|false|yes|no|complete|incomplete|partial)(?:\*\*)?/i
  );
  if (completeMatch?.[1]) {
    explicitComplete = parseBooleanValue(completeMatch[1]);
  }

  const truncatedMatch = unfenced.match(
    /(?:^|\r?\n)\s*(?:[-*]\s*)?(?:\*\*)?(?:(?:Diff\s+)?Truncated|truncated)(?:\*\*)?\s*:\s*(?:\*\*)?(true|false|yes|no)(?:\*\*)?/i
  );
  if (truncatedMatch?.[1]) {
    explicitTruncated = parseBooleanValue(truncatedMatch[1]);
  }

  const ratioMatch = unfenced.match(
    /(?:^|\r?\n)\s*(?:[-*]\s*)?(?:\*\*)?(?:Reviewed\s*Files|Files\s+Reviewed|File\s+Coverage)(?:\*\*)?\s*:\s*(?:\*\*)?(\d+)\s*(?:\/|of)\s*(\d+)(?:\*\*)?/i
  );
  if (ratioMatch?.[1] && ratioMatch?.[2]) {
    reviewedFileCount = Number.parseInt(ratioMatch[1], 10);
    totalFileCount = Number.parseInt(ratioMatch[2], 10);
  } else {
    const reviewedMatch = unfenced.match(
      /(?:^|\r?\n)\s*(?:[-*]\s*)?(?:\*\*)?(?:Reviewed\s+File\s+Count|reviewedFileCount)(?:\*\*)?\s*:\s*(?:\*\*)?(\d+)(?:\*\*)?/i
    );
    if (reviewedMatch?.[1]) {
      reviewedFileCount = Number.parseInt(reviewedMatch[1], 10);
    }
    const totalMatch = unfenced.match(
      /(?:^|\r?\n)\s*(?:[-*]\s*)?(?:\*\*)?(?:Total\s+File\s+Count|Total\s+Files|totalFileCount)(?:\*\*)?\s*:\s*(?:\*\*)?(\d+)(?:\*\*)?/i
    );
    if (totalMatch?.[1]) {
      totalFileCount = Number.parseInt(totalMatch[1], 10);
    }
  }

  let jsonIncomplete = false;
  let jsonCompleteTrue = false;
  let jsonTruncated = false;

  for (const payload of topScope.jsonPayloads) {
    if (payload.reviewComplete === false) jsonIncomplete = true;
    if (payload.reviewComplete === true) jsonCompleteTrue = true;
    if (payload.truncated === true) jsonTruncated = true;
    if (payload.reviewedFileCount !== null) {
      reviewedFileCount =
        reviewedFileCount === null ? payload.reviewedFileCount : Math.min(reviewedFileCount, payload.reviewedFileCount);
    }
    if (payload.totalFileCount !== null) {
      totalFileCount =
        totalFileCount === null ? payload.totalFileCount : Math.max(totalFileCount, payload.totalFileCount);
    }
  }

  const hasTruncatedMarker = /\[DIFF TRUNCATED\b/i.test(unfenced);
  const truncated = explicitTruncated === true || jsonTruncated || hasTruncatedMarker;

  let reviewComplete: boolean;
  if (truncated || hasAnyInvalidJson || jsonIncomplete) {
    reviewComplete = false;
  } else if (explicitComplete !== null) {
    reviewComplete = explicitComplete;
  } else if (jsonCompleteTrue) {
    reviewComplete = true;
  } else if (reviewedFileCount !== null && totalFileCount !== null) {
    reviewComplete = reviewedFileCount >= totalFileCount;
  } else {
    reviewComplete = false;
  }

  if (reviewedFileCount !== null && totalFileCount !== null && reviewedFileCount < totalFileCount) {
    reviewComplete = false;
  }

  return {
    reviewComplete,
    reviewedFileCount,
    totalFileCount,
    truncated,
    commitSha,
  };
}

export function parseReviewSummary(markdown: string): ParsedReviewSummary {
  const { topLevel, batches } = splitTopLevelAndBatches(markdown);
  const topScope = parseScope(topLevel);
  const batchScopes = batches.map((b) => parseScope(b));

  const verdict = parseStrictVerdict(markdown);
  const counts: SeverityCounts = {
    P0: topScope.counts.P0,
    P1: topScope.counts.P1,
    P2: topScope.counts.P2,
  };

  for (const batchScope of batchScopes) {
    counts.P0 += batchScope.counts.P0;
    counts.P1 += batchScope.counts.P1;
    counts.P2 += batchScope.counts.P2;
  }

  return {
    verdict,
    p0Count: counts.P0,
    p1Count: counts.P1,
    p2Count: counts.P2,
  };
}

export function evaluateUnanimousDoneGate(
  brainStatus: "CONTINUE" | "DONE" | "NEED_HUMAN",
  reviewSummary: ReviewGateSummary | null,
  opts?: EvaluateUnanimousDoneGateOptions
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

  if (opts?.workingTreeClean !== true) {
    return {
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: true,
      reason: "Git working tree is not clean.",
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

  const reviewComplete = opts?.reviewComplete ?? reviewSummary.reviewComplete;
  if (reviewComplete !== true) {
    return {
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: true,
      reason: "Post-commit review is incomplete.",
    };
  }

  const truncated = opts?.truncated ?? reviewSummary.truncated;
  if (truncated === true) {
    return {
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: true,
      reason: "Post-commit review diff was truncated.",
    };
  }

  const totalFileCount = opts?.totalFileCount ?? reviewSummary.totalFileCount ?? null;
  const reviewedFileCount = opts?.reviewedFileCount ?? reviewSummary.reviewedFileCount ?? null;
  if (totalFileCount != null && reviewedFileCount != null && reviewedFileCount < totalFileCount) {
    return {
      effectiveStatus: "CONTINUE",
      doneBlockedByReview: true,
      reason: `Post-commit review covered ${reviewedFileCount}/${totalFileCount} files.`,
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
