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

const STRICT_VERDICT_ENUM = z.enum([
  "APPROVE",
  "APPROVED",
  "APPROVE_WITH_NOTES",
  "CHANGES_RECOMMENDED",
  "CHANGES_REQUESTED",
]);

const ReviewVerdictJsonSchema = z.object({
  verdict: STRICT_VERDICT_ENUM,
});

const STANDALONE_VERDICT_LINE_RE =
  /^\s*(?:[-*]\s*)?(?:\*\*)?(?:Verdict(?:\*\*)?\s*:\s*(?:\*\*)?\s*)?(?:\*\*)?(APPROVE|APPROVED|APPROVE_WITH_NOTES|CHANGES_RECOMMENDED|CHANGES_REQUESTED)(?:\*\*)?\s*$/;

const NEGATED_VERDICT_RE =
  /\b(?:not|cannot\s+be|can't\s+be|never|do\s+not|don't|unable\s+to)\s+(?:be\s+)?(?:approve|approved|approve_with_notes)\b/i;

function normalizeParsedVerdict(raw?: string): string {
  if (!raw) return "UNKNOWN";
  const upper = raw.toUpperCase();
  if (upper === "APPROVED") return "APPROVE";
  if (upper === "REQUEST_CHANGES" || upper === "CHANGES_REQUESTED") return "CHANGES_RECOMMENDED";
  return upper;
}

function isApprovingVerdict(verdict: string): boolean {
  const upper = verdict.trim().toUpperCase();
  return upper === "APPROVE" || upper === "APPROVED" || upper === "APPROVE_WITH_NOTES";
}

function extractStrictJsonVerdicts(markdown: string): string[] {
  const verdicts: string[] = [];
  const candidates: string[] = [];

  const trimmed = markdown.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    candidates.push(trimmed);
  }

  const fenceRe = /```(?:json)?\s*\r?\n([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(markdown)) !== null) {
    const body = match[1].trim();
    if (body.startsWith("{") && body.endsWith("}")) {
      candidates.push(body);
    }
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      const checked = ReviewVerdictJsonSchema.safeParse(parsed);
      if (checked.success) {
        verdicts.push(normalizeParsedVerdict(checked.data.verdict));
      }
    } catch {
      // Ignore invalid JSON blocks
    }
  }

  return verdicts;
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

function parseStrictVerdict(markdown: string): string {
  const matchedVerdicts = new Set<string>();
  const lines = stripCodeFences(markdown).split(/\r?\n/);
  let inVerdictSection = false;
  let inBatchSection = false;
  let hasNegatedVerdict = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (/^###\s+Batch\s+\d+\/\d+\b/i.test(trimmed)) {
      inBatchSection = true;
      inVerdictSection = false;
      continue;
    }
    if (inBatchSection) {
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      if (level <= 2) {
        inVerdictSection = /^verdict\b/i.test(headingText);
      }
      continue;
    }

    if (inVerdictSection && NEGATED_VERDICT_RE.test(trimmed)) {
      hasNegatedVerdict = true;
    }

    const standaloneMatch = line.match(STANDALONE_VERDICT_LINE_RE);
    if (standaloneMatch?.[1]) {
      matchedVerdicts.add(normalizeParsedVerdict(standaloneMatch[1]));
    }
  }

  for (const jsonVerdict of extractStrictJsonVerdicts(markdown)) {
    matchedVerdicts.add(jsonVerdict);
  }

  if (hasNegatedVerdict || matchedVerdicts.size !== 1) {
    return "UNKNOWN";
  }

  return Array.from(matchedVerdicts)[0];
}

export function extractReviewCommitSha(markdown: string): string | null {
  const unfenced = stripCodeFences(markdown);
  const patterns = [
    /-\s*\*\*SHA\*\*:\s*`?([0-9a-fA-F]{7,40})`?/i,
    /-\s*\*\*Commit(?:\s+SHA)?\*\*:\s*`?([0-9a-fA-F]{7,40})`?/i,
    /^#+\s*.*?\bcommit\b[\s:`(-]+([0-9a-fA-F]{7,40})\b/im,
    /\b(?:commit|sha)\s*:\s*`?([0-9a-fA-F]{7,40})`?/i,
  ];
  for (const re of patterns) {
    const match = unfenced.match(re);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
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
  const unfenced = stripCodeFences(markdown);
  const commitSha = extractReviewCommitSha(unfenced);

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

  const hasTruncatedMarker = /\[DIFF TRUNCATED\b/i.test(unfenced);
  const truncated = explicitTruncated === true || hasTruncatedMarker;

  let reviewComplete: boolean;
  if (truncated) {
    reviewComplete = false;
  } else if (explicitComplete !== null) {
    reviewComplete = explicitComplete;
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
  const verdict = parseStrictVerdict(markdown);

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
