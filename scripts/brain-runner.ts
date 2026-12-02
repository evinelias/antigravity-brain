import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveSafeOrchestratorPath } from "./brain-mcp.ts";
import {
  evaluateUnanimousDoneGate,
  extractReviewCommitSha,
  getGitWorkingTreeStatus,
  parseReviewMetadata,
  parseReviewSummary,
} from "./lib/git-review.ts";
import { redactSensitiveOutput } from "./lib/redaction.ts";
import { loadBrainSettings, normalizeLimitValue, type BrainSettings, type LimitValue } from "./lib/settings.ts";

export const DEFAULT_MAX_TURNS = 10;

export const RUNNER_EXIT_CODES = {
  DONE: 0,
  ERROR: 1,
  NEED_HUMAN: 2,
  CANCELLED: 3,
  BUDGET_EXHAUSTED: 4,
} as const;

export function resolveRunnerExitCode(result: { status?: string; stopReason?: string }): number {
  const status = (result.status ?? "").toLowerCase();
  const reason = (result.stopReason ?? "").toLowerCase();
  if (status === "done") return RUNNER_EXIT_CODES.DONE;
  if (status === "need_human" || status === "human") return RUNNER_EXIT_CODES.NEED_HUMAN;
  if (status === "cancelled") return RUNNER_EXIT_CODES.CANCELLED;
  if (
    reason === "max_turns_reached" ||
    reason === "repair_time_budget_exhausted" ||
    reason === "repair_circuit_breaker" ||
    reason === "budget_exhausted"
  ) {
    return RUNNER_EXIT_CODES.BUDGET_EXHAUSTED;
  }
  if (status === "stopped") {
    return reason === "runner.stop" || reason === "sigint" || reason === "sigterm"
      ? RUNNER_EXIT_CODES.CANCELLED
      : RUNNER_EXIT_CODES.BUDGET_EXHAUSTED;
  }
  return RUNNER_EXIT_CODES.ERROR;
}

export interface RunnerConfig {
  workspace: string;
  goal?: string;
  verifyCmd?: string;
  maxTurns: LimitValue;
  maxRepair: LimitValue;
  thinkModel: string;
  codeModel: string;
  dryRun: boolean;
  resume: boolean;
  forceResume: boolean;
}

export interface RunnerConfigSnapshot {
  workspace: string;
  taskHash: string;
  targetFiles: string[];
  contextFiles: string[];
  verifyCmd: string | null;
  maxTurns: LimitValue;
  maxRepair: LimitValue;
  maxRepairDurationSec: number;
  reviewEnabled: boolean;
  reviewModel: string;
  thinkModel: string;
  codeModel: string;
  requestTimeoutSec: number;
  redactionPolicyHash: string;
  requireVerifyProfile: boolean;
  verifyProfilesHash: string;
}

export interface RunnerState {
  version: 1;
  runId: string;
  status: "starting" | "running" | "done" | "need_human" | "stopped" | "cancelled" | "error";
  pid: number;
  turn: number;
  maxTurns?: LimitValue;
  phase: string;
  lastOrchestratorStatus?: string;
  stopReason?: string;
  workspace: string;
  verifyCmd?: string;
  startedAt: string;
  updatedAt: string;
  lastError?: string;
  configSnapshot?: RunnerConfigSnapshot;
  configHash?: string;
}

export interface RunnerLockMetadata {
  pid: number;
  runId: string;
  workspace: string;
  startedAt: string;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

export function saveRunnerStateAtomic(statePath: string, state: RunnerState): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const payload = redactSecrets(JSON.stringify(state, null, 2));
  try {
    fs.writeFileSync(tmpPath, payload, "utf8");
    fs.renameSync(tmpPath, statePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export function loadRunnerState(statePath: string, expectedWorkspace: string): RunnerState | null {
  if (!fs.existsSync(statePath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Corrupt runner-state.json at ${statePath}: ${msg}`);
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`Invalid runner-state.json structure at ${statePath}`);
  }
  const obj = parsed as Partial<RunnerState>;
  if (typeof obj.workspace !== "string" || typeof obj.turn !== "number" || !Number.isFinite(obj.turn)) {
    throw new Error(`Incomplete runner-state.json fields at ${statePath}`);
  }
  const expectedResolved = path.resolve(expectedWorkspace);
  const actualResolved = path.resolve(obj.workspace);
  const sameWorkspace =
    process.platform === "win32"
      ? expectedResolved.toLowerCase() === actualResolved.toLowerCase()
      : expectedResolved === actualResolved;
  if (!sameWorkspace) {
    throw new Error(
      `Workspace mismatch in runner-state.json: expected '${expectedResolved}', got '${actualResolved}'`
    );
  }
  return obj as RunnerState;
}

export function acquireRunnerLock(
  lockPath: string,
  metadata: RunnerLockMetadata,
  opts?: { isPidAlive?: (pid: number) => boolean; staleGraceMs?: number }
): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const isAlive = opts?.isPidAlive ?? defaultIsPidAlive;
  const staleGraceMs = opts?.staleGraceMs ?? 5000;

  const tryCreate = () => {
    const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(metadata, null, 2), "utf8");
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    tryCreate();
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
      throw err;
    }
  }

  let existing: Partial<RunnerLockMetadata> | null = null;
  let lockStatMtimeMs = Date.now();
  try {
    lockStatMtimeMs = fs.statSync(lockPath).mtimeMs;
    existing = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<RunnerLockMetadata>;
  } catch {
    existing = null;
  }

  if (existing && typeof existing.pid === "number" && existing.pid > 0) {
    if (isAlive(existing.pid)) {
      throw new Error(
        `Active runner lock held by PID ${existing.pid} (runId: ${existing.runId ?? "unknown"}) at ${lockPath}`
      );
    }
  } else if (Date.now() - lockStatMtimeMs < staleGraceMs) {
    throw new Error(`Runner lock at ${lockPath} is unreadable/uninitialized within grace window`);
  }

  const claimPath = `${lockPath}.stale.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.renameSync(lockPath, claimPath);
  } catch (renameErr) {
    const code = (renameErr as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      throw renameErr;
    }
    tryCreate();
    return;
  }

  // Verify the claimed file is still the same stale lock (prevent TOCTOU replacement by a live runner)
  let claimed: Partial<RunnerLockMetadata> | null = null;
  try {
    claimed = JSON.parse(fs.readFileSync(claimPath, "utf8")) as Partial<RunnerLockMetadata>;
  } catch {
    claimed = null;
  }
  const sameInspectedLock =
    claimed !== null &&
    claimed.pid === existing?.pid &&
    claimed.runId === existing?.runId &&
    claimed.startedAt === existing?.startedAt;
  const claimedLive =
    claimed !== null && typeof claimed.pid === "number" && claimed.pid > 0 && isAlive(claimed.pid);

  if (claimedLive || (!sameInspectedLock && existing !== null)) {
    try {
      const claimedRaw = fs.readFileSync(claimPath, "utf8");
      const restoreFd = fs.openSync(
        lockPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
      try {
        fs.writeFileSync(restoreFd, claimedRaw, "utf8");
      } finally {
        fs.closeSync(restoreFd);
      }
    } catch {
      // Another contender already created lockPath or claimPath disappeared; never clobber
    }
    try {
      fs.unlinkSync(claimPath);
    } catch {
      // Ignore cleanup error
    }
    throw new Error(
      `Lock changed during stale-lock reclamation (claimed PID ${claimed?.pid ?? "unknown"}); failing closed`
    );
  }

  try {
    fs.unlinkSync(claimPath);
  } catch {
    // Ignore cleanup failure on claimed stale file
  }
  tryCreate();
}

export function resolveResumeStartTurn(prior: RunnerState | null): number {
  if (!prior || prior.status === "done") return 1;
  if (prior.turn < 1) return 1;
  return prior.phase === "turn-complete" ? prior.turn + 1 : prior.turn;
}

export function resolveCatchOutcome(shuttingDown: boolean): {
  status: "cancelled" | "error";
  exitCode: number;
} {
  return shuttingDown
    ? { status: "cancelled", exitCode: RUNNER_EXIT_CODES.CANCELLED }
    : { status: "error", exitCode: RUNNER_EXIT_CODES.ERROR };
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function normalizeSnapshotPaths(paths?: readonly string[]): string[] {
  if (!paths || paths.length === 0) return [];
  return Array.from(
    new Set(paths.map((p) => p.trim().replace(/\\/g, "/").replace(/^\.\//, "")).filter(Boolean))
  ).sort();
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export function computeRedactionPolicyHash(patterns?: readonly string[]): string {
  const normalized = Array.from(
    new Set((patterns ?? []).map((p) => String(p).trim()).filter(Boolean))
  ).sort();
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export function computeVerifyProfilesHash(profiles?: Readonly<Record<string, string>>): string {
  const entries = Object.entries(profiles ?? {})
    .filter(
      ([k, v]) =>
        typeof k === "string" &&
        typeof v === "string" &&
        k.trim().length > 0 &&
        v.trim().length > 0
    )
    .map(([k, v]) => [k.trim(), v.trim()] as [string, string])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function extractSettingsSnapshotFields(settings?: BrainSettings): {
  maxRepairDurationSec: number;
  reviewEnabled: boolean;
  reviewModel: string;
  requestTimeoutSec: number;
  redactionPatterns: string[];
  requireVerifyProfile: boolean;
  verifyProfiles: Record<string, string>;
} {
  const s = settings as
    | (BrainSettings & {
        workflow?: { maxRepairDurationSec?: number; requestTimeoutSec?: number };
        execution?: { maxRepairDurationSec?: number; requestTimeoutSec?: number };
        timeouts?: { requestTimeoutSec?: number };
        review?: { enabled?: boolean; reviewerModel?: string; model?: string };
        security?: {
          redactionPatterns?: string[];
          requireVerifyProfile?: boolean;
          verifyProfiles?: Record<string, string>;
        };
      })
    | undefined;
  const rawMaxRepairDuration =
    s?.workflow?.maxRepairDurationSec ?? s?.execution?.maxRepairDurationSec ?? 600;
  const maxRepairDurationSec =
    typeof rawMaxRepairDuration === "number" && Number.isFinite(rawMaxRepairDuration)
      ? Math.max(1, Math.floor(rawMaxRepairDuration))
      : 600;
  const rawRequestTimeout =
    s?.execution?.requestTimeoutSec ??
    s?.workflow?.requestTimeoutSec ??
    s?.timeouts?.requestTimeoutSec ??
    300;
  const requestTimeoutSec =
    typeof rawRequestTimeout === "number" && Number.isFinite(rawRequestTimeout)
      ? Math.max(1, Math.floor(rawRequestTimeout))
      : 300;
  const reviewEnabled = Boolean(s?.review?.enabled ?? false);
  const rawReviewModel = s?.review?.reviewerModel ?? s?.review?.model ?? "auto";
  const reviewModel =
    typeof rawReviewModel === "string" && rawReviewModel.trim() ? rawReviewModel.trim() : "auto";
  const redactionPatterns = Array.isArray(s?.security?.redactionPatterns)
    ? s.security.redactionPatterns.filter((p): p is string => typeof p === "string")
    : [];
  const requireVerifyProfile = Boolean(s?.security?.requireVerifyProfile ?? false);
  const rawVerifyProfiles = s?.security?.verifyProfiles;
  const verifyProfiles: Record<string, string> = {};
  if (rawVerifyProfiles && typeof rawVerifyProfiles === "object" && !Array.isArray(rawVerifyProfiles)) {
    for (const [k, v] of Object.entries(rawVerifyProfiles)) {
      if (typeof v === "string") {
        verifyProfiles[k] = v;
      }
    }
  }
  return {
    maxRepairDurationSec,
    reviewEnabled,
    reviewModel,
    requestTimeoutSec,
    redactionPatterns,
    requireVerifyProfile,
    verifyProfiles,
  };
}

function resolveCanonicalWorkspace(workspace: string): string {
  const resolved = path.resolve(workspace);
  let canonical = resolved;
  try {
    if (fs.existsSync(resolved)) {
      canonical = fs.realpathSync(resolved);
    }
  } catch {
    canonical = resolved;
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

export function buildRunnerConfigSnapshot(params: {
  workspace: string;
  goal?: string;
  targetFiles?: readonly string[];
  contextFiles?: readonly string[];
  verifyCmd?: string | null;
  maxTurns: LimitValue;
  maxRepair?: LimitValue;
  maxRepairDurationSec?: number;
  reviewEnabled?: boolean;
  reviewModel?: string;
  thinkModel?: string;
  codeModel?: string;
  requestTimeoutSec?: number;
  redactionPatterns?: readonly string[];
  redactionPolicyHash?: string;
  requireVerifyProfile?: boolean;
  verifyProfiles?: Readonly<Record<string, string>>;
  verifyProfilesHash?: string;
  settings?: BrainSettings;
}): RunnerConfigSnapshot {
  const defaults = extractSettingsSnapshotFields(params.settings);
  const normalizedWorkspace = resolveCanonicalWorkspace(params.workspace);
  const taskHash = createHash("sha256").update((params.goal ?? "").trim()).digest("hex");
  const maxRepair: LimitValue = params.maxRepair ?? 2;
  const maxRepairDurationSec =
    typeof params.maxRepairDurationSec === "number" && Number.isFinite(params.maxRepairDurationSec)
      ? Math.max(1, Math.floor(params.maxRepairDurationSec))
      : defaults.maxRepairDurationSec;
  const requestTimeoutSec =
    typeof params.requestTimeoutSec === "number" && Number.isFinite(params.requestTimeoutSec)
      ? Math.max(1, Math.floor(params.requestTimeoutSec))
      : defaults.requestTimeoutSec;
  const reviewEnabled = params.reviewEnabled ?? defaults.reviewEnabled;
  const reviewModel = (params.reviewModel ?? defaults.reviewModel).trim() || "auto";
  const redactionPolicyHash =
    typeof params.redactionPolicyHash === "string" && SHA256_HEX_RE.test(params.redactionPolicyHash.trim())
      ? params.redactionPolicyHash.trim().toLowerCase()
      : computeRedactionPolicyHash(params.redactionPatterns ?? defaults.redactionPatterns);
  const requireVerifyProfile = params.requireVerifyProfile ?? defaults.requireVerifyProfile;
  const verifyProfilesHash =
    typeof params.verifyProfilesHash === "string" && SHA256_HEX_RE.test(params.verifyProfilesHash.trim())
      ? params.verifyProfilesHash.trim().toLowerCase()
      : computeVerifyProfilesHash(params.verifyProfiles ?? defaults.verifyProfiles);

  return {
    workspace: normalizedWorkspace,
    taskHash,
    targetFiles: normalizeSnapshotPaths(params.targetFiles),
    contextFiles: normalizeSnapshotPaths(params.contextFiles),
    verifyCmd: params.verifyCmd?.trim() ? params.verifyCmd.trim() : null,
    maxTurns: params.maxTurns,
    maxRepair,
    maxRepairDurationSec,
    reviewEnabled,
    reviewModel,
    thinkModel: (params.thinkModel ?? "brain-think").trim() || "brain-think",
    codeModel: (params.codeModel ?? "brain-code").trim() || "brain-code",
    requestTimeoutSec,
    redactionPolicyHash,
    requireVerifyProfile,
    verifyProfilesHash,
  };
}

export function computeRunnerConfigHash(snapshot: RunnerConfigSnapshot): string {
  const canonical = {
    codeModel: (snapshot.codeModel ?? "brain-code").trim() || "brain-code",
    contextFiles: normalizeSnapshotPaths(snapshot.contextFiles),
    maxRepair: snapshot.maxRepair,
    maxRepairDurationSec: snapshot.maxRepairDurationSec,
    maxTurns: snapshot.maxTurns,
    redactionPolicyHash: (snapshot.redactionPolicyHash ?? "").trim().toLowerCase(),
    requestTimeoutSec: snapshot.requestTimeoutSec,
    requireVerifyProfile: Boolean(snapshot.requireVerifyProfile),
    reviewEnabled: Boolean(snapshot.reviewEnabled),
    reviewModel: (snapshot.reviewModel ?? "auto").trim() || "auto",
    targetFiles: normalizeSnapshotPaths(snapshot.targetFiles),
    taskHash: snapshot.taskHash,
    thinkModel: (snapshot.thinkModel ?? "brain-think").trim() || "brain-think",
    verifyCmd: snapshot.verifyCmd?.trim() ? snapshot.verifyCmd.trim() : null,
    verifyProfilesHash: (snapshot.verifyProfilesHash ?? "").trim().toLowerCase(),
    workspace: snapshot.workspace,
  };
  return createHash("sha256").update(stableStringify(canonical)).digest("hex");
}

function isValidLimitValue(value: unknown): value is LimitValue {
  return value === "unlimited" || (typeof value === "number" && Number.isFinite(value));
}

function isValidConfigSnapshotShape(value: unknown): value is RunnerConfigSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const s = value as Partial<RunnerConfigSnapshot>;
  return (
    typeof s.workspace === "string" &&
    s.workspace.length > 0 &&
    typeof s.taskHash === "string" &&
    SHA256_HEX_RE.test(s.taskHash) &&
    Array.isArray(s.targetFiles) &&
    s.targetFiles.every((item) => typeof item === "string") &&
    Array.isArray(s.contextFiles) &&
    s.contextFiles.every((item) => typeof item === "string") &&
    (s.verifyCmd === null || typeof s.verifyCmd === "string") &&
    isValidLimitValue(s.maxTurns) &&
    isValidLimitValue(s.maxRepair) &&
    typeof s.maxRepairDurationSec === "number" &&
    Number.isFinite(s.maxRepairDurationSec) &&
    typeof s.reviewEnabled === "boolean" &&
    typeof s.reviewModel === "string" &&
    typeof s.thinkModel === "string" &&
    typeof s.codeModel === "string" &&
    typeof s.requestTimeoutSec === "number" &&
    Number.isFinite(s.requestTimeoutSec) &&
    typeof s.redactionPolicyHash === "string" &&
    SHA256_HEX_RE.test(s.redactionPolicyHash) &&
    typeof s.requireVerifyProfile === "boolean" &&
    typeof s.verifyProfilesHash === "string" &&
    SHA256_HEX_RE.test(s.verifyProfilesHash)
  );
}

export function validateResumeConfigBinding(
  savedState: RunnerState | null,
  currentSnapshot: RunnerConfigSnapshot,
  options?: { forceResume?: boolean }
): { ok: boolean; mismatches: string[] } {
  if (!savedState) {
    return { ok: true, mismatches: [] };
  }

  const structuralIssues: string[] = [];
  if (savedState.configSnapshot === undefined || savedState.configSnapshot === null) {
    structuralIssues.push("missing_config_snapshot");
  } else if (!isValidConfigSnapshotShape(savedState.configSnapshot)) {
    structuralIssues.push("corrupt_config_snapshot");
  }

  if (
    savedState.configHash === undefined ||
    savedState.configHash === null ||
    savedState.configHash === ""
  ) {
    structuralIssues.push("missing_config_hash");
  } else if (
    typeof savedState.configHash !== "string" ||
    !SHA256_HEX_RE.test(savedState.configHash.trim())
  ) {
    structuralIssues.push("corrupt_config_hash");
  }

  if (structuralIssues.length > 0) {
    return {
      ok: Boolean(options?.forceResume),
      mismatches: structuralIssues,
    };
  }

  const prev = savedState.configSnapshot as RunnerConfigSnapshot;
  const savedHash = (savedState.configHash as string).trim().toLowerCase();
  const mismatches: string[] = [];

  if (savedHash !== computeRunnerConfigHash(prev)) {
    mismatches.push("corrupt_config_hash");
  }

  if (prev.workspace !== currentSnapshot.workspace) mismatches.push("workspace");
  if (prev.taskHash !== currentSnapshot.taskHash) mismatches.push("taskHash");
  if (
    JSON.stringify(normalizeSnapshotPaths(prev.targetFiles)) !==
    JSON.stringify(normalizeSnapshotPaths(currentSnapshot.targetFiles))
  ) {
    mismatches.push("targetFiles");
  }
  if (
    JSON.stringify(normalizeSnapshotPaths(prev.contextFiles)) !==
    JSON.stringify(normalizeSnapshotPaths(currentSnapshot.contextFiles))
  ) {
    mismatches.push("contextFiles");
  }
  if (prev.verifyCmd !== currentSnapshot.verifyCmd) mismatches.push("verifyCmd");
  if (prev.maxTurns !== currentSnapshot.maxTurns) mismatches.push("maxTurns");
  if (prev.maxRepair !== currentSnapshot.maxRepair) mismatches.push("maxRepair");
  if (prev.maxRepairDurationSec !== currentSnapshot.maxRepairDurationSec) {
    mismatches.push("maxRepairDurationSec");
  }
  if (prev.reviewEnabled !== currentSnapshot.reviewEnabled) mismatches.push("reviewEnabled");
  if (prev.reviewModel !== currentSnapshot.reviewModel) mismatches.push("reviewModel");
  if (prev.thinkModel !== currentSnapshot.thinkModel) mismatches.push("thinkModel");
  if (prev.codeModel !== currentSnapshot.codeModel) mismatches.push("codeModel");
  if (prev.requestTimeoutSec !== currentSnapshot.requestTimeoutSec) {
    mismatches.push("requestTimeoutSec");
  }
  if (prev.redactionPolicyHash !== currentSnapshot.redactionPolicyHash) {
    mismatches.push("redactionPolicyHash");
  }
  if (prev.requireVerifyProfile !== currentSnapshot.requireVerifyProfile) {
    mismatches.push("requireVerifyProfile");
  }
  if (prev.verifyProfilesHash !== currentSnapshot.verifyProfilesHash) {
    mismatches.push("verifyProfilesHash");
  }

  const expectedHash = computeRunnerConfigHash(currentSnapshot);
  if (mismatches.length === 0 && savedHash !== expectedHash) {
    mismatches.push("configHash");
  }
  return {
    ok: mismatches.length === 0 || Boolean(options?.forceResume),
    mismatches,
  };
}

export function releaseRunnerLock(lockPath: string, ownerRunId: string): void {
  try {
    if (!fs.existsSync(lockPath)) return;
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<RunnerLockMetadata>;
    if (parsed?.runId === ownerRunId) {
      fs.unlinkSync(lockPath);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    // Do not unlink lock if unreadable or owned by another process
  }
}

interface ParsedConsultResult {
  rawText: string;
  status: string;
  shouldStop: boolean;
  stopReason: string;
}

const CALL_TIMEOUT_MS = 600_000;

function redactSecrets(input: string): string {
  try {
    const patterns = loadBrainSettings(path.resolve(import.meta.dir, "..")).security.redactionPatterns;
    return redactSensitiveOutput(input, patterns);
  } catch {
    return redactSensitiveOutput(input);
  }
}

export function parseArgs(argv: string[], settingsOverride?: BrainSettings): RunnerConfig {
  const settings = settingsOverride ?? loadBrainSettings(path.resolve(import.meta.dir, ".."));
  const cfg: RunnerConfig = {
    workspace: process.cwd(),
    maxTurns: settings.execution.runnerMaxTurns ?? DEFAULT_MAX_TURNS,
    maxRepair: settings.execution.maxRepairAttempts ?? 2,
    thinkModel: "brain-think",
    codeModel: "brain-code",
    dryRun: false,
    resume: false,
    forceResume: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === "--workspace") cfg.workspace = path.resolve(next());
    else if (arg === "--goal") cfg.goal = next();
    else if (arg === "--verify" || arg === "--verify-cmd") cfg.verifyCmd = next();
    else if (arg === "--maxTurns" || arg === "--max-turns") {
      const rawVal = next();
      if (rawVal.trim().toLowerCase() === "unlimited") {
        cfg.maxTurns = "unlimited";
      } else {
        const parsed = normalizeLimitValue(rawVal, 1, -1);
        if (parsed === -1) {
          throw new Error(`Invalid --max-turns value: must be a positive integer or 'unlimited'`);
        }
        cfg.maxTurns = parsed;
      }
    } else if (arg === "--maxRepair" || arg === "--max-repair") {
      const rawVal = next();
      if (rawVal.trim().toLowerCase() === "unlimited") {
        cfg.maxRepair = "unlimited";
      } else {
        const parsed = normalizeLimitValue(rawVal, 0, -1);
        if (parsed === -1) {
          throw new Error(`Invalid --max-repair value: must be a non-negative integer or 'unlimited'`);
        }
        cfg.maxRepair = parsed;
      }
    } else if (arg === "--thinkModel" || arg === "--think-model") cfg.thinkModel = next();
    else if (arg === "--codeModel" || arg === "--code-model") cfg.codeModel = next();
    else if (arg === "--dryRun" || arg === "--dry-run") cfg.dryRun = true;
    else if (arg === "--resume") cfg.resume = true;
    else if (arg === "--forceResume" || arg === "--force-resume") cfg.forceResume = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        `Usage: bun run scripts/brain-runner.ts [--workspace <dir>] [--goal <text>] [--verify <cmd>] [--maxTurns <n|unlimited> (default: ${DEFAULT_MAX_TURNS})] [--maxRepair <n|unlimited>] [--thinkModel <id>] [--codeModel <id>] [--resume] [--force-resume] [--dryRun]`
      );
      process.exit(0);
    }
  }
  return cfg;
}

export function filterExistingContextFiles(
  workspace: string,
  candidates: string[] = [".orchestrator/NEXT_TASK.md", ".orchestrator/HANDOUT.md"]
): string[] {
  return candidates.filter((rel) => fs.existsSync(path.join(workspace, rel)));
}

export interface ParsedApplyResult {
  rawText: string;
  isError: boolean;
  parsedStatus: "CONTINUE" | "DONE" | "NEED_HUMAN" | "INVALID_OR_MISSING";
  verifyStatus: "PASS" | "FAIL" | "SKIPPED" | "UNKNOWN";
  verifyPassed: boolean;
  appliedCount: number | null;
  appliedFiles: string[];
  rejectedCount: number;
  rejectedPaths: string[];
  needHuman: boolean;
  shouldStop: boolean;
  stopReason?: string;
  shouldHalt: boolean;
  haltReason?: string;
}

export function parseApplyResult(
  result: unknown,
  opts?: { verifyRequested?: boolean }
): ParsedApplyResult {
  const res = result as { isError?: boolean; structuredContent?: Record<string, unknown> } | null | undefined;
  const rawText = extractTextContent(result);
  const structured = res?.structuredContent;
  const isError = Boolean(res?.isError);

  const statusMatch = rawText.match(/(?:^|\r?\n)\s*(?:ORCHESTRATOR_STATUS|Status)\s*:\s*(CONTINUE|DONE|NEED_HUMAN)/i);
  const rawStatus = String(structured?.parsedStatus ?? statusMatch?.[1] ?? "INVALID_OR_MISSING").toUpperCase();
  const parsedStatus: ParsedApplyResult["parsedStatus"] =
    rawStatus === "CONTINUE" || rawStatus === "DONE" || rawStatus === "NEED_HUMAN"
      ? rawStatus
      : "INVALID_OR_MISSING";

  const verifyMatch = rawText.match(/VerifyStatus\s*:\s*(PASS|FAIL|SKIPPED|UNKNOWN)/i);
  const verifyRaw = String(structured?.verifyStatus ?? verifyMatch?.[1] ?? "UNKNOWN").toUpperCase();
  const verifyStatus: ParsedApplyResult["verifyStatus"] =
    verifyRaw === "PASS" || verifyRaw === "FAIL" || verifyRaw === "SKIPPED" ? verifyRaw : "UNKNOWN";

  const appliedFiles: string[] = Array.isArray(structured?.appliedFiles)
    ? structured.appliedFiles.map((x) => String(x))
    : Array.from(rawText.matchAll(/^-\s+([^\s(]+)\s+\(/gm)).map((m) => m[1]);

  const appliedMatch = rawText.match(/AppliedCount\s*:\s*(\d+)/i);
  const appliedCount =
    typeof structured?.appliedCount === "number"
      ? structured.appliedCount
      : appliedMatch
      ? Number(appliedMatch[1])
      : null;

  const rejectedPaths: string[] = Array.isArray(structured?.rejectedPaths)
    ? structured.rejectedPaths.map((x) => String(x))
    : [];
  const rejectedCount =
    typeof structured?.rejectedCount === "number"
      ? structured.rejectedCount
      : rejectedPaths.length;

  const effectiveApplied = appliedCount ?? appliedFiles.length;
  const verifyRequested = Boolean(opts?.verifyRequested);
  const unverifiedWithVerifyCmd = verifyRequested && effectiveApplied > 0 && verifyStatus !== "PASS";
  const verifyPassed =
    typeof structured?.verifyPassed === "boolean" && !unverifiedWithVerifyCmd
      ? structured.verifyPassed
      : verifyStatus === "PASS";

  const needHuman = parsedStatus === "NEED_HUMAN";
  const structuredShouldStop = typeof structured?.shouldStop === "boolean" ? structured.shouldStop : false;
  const structuredStopReason =
    typeof structured?.stopReason === "string" && structured.stopReason.trim().length > 0
      ? structured.stopReason.trim()
      : undefined;
  let haltReason: string | undefined;
  if (isError) haltReason = "APPLY_TOOL_ERROR";
  else if (rejectedCount > 0 || structuredStopReason === "REJECTED_PATHS") haltReason = "REJECTED_PATHS";
  else if (verifyStatus === "FAIL") haltReason = "VERIFY_FAILED";
  else if (unverifiedWithVerifyCmd) haltReason = `VERIFY_${verifyStatus}_WITH_VERIFY_CMD`;
  else if (needHuman) haltReason = "NEED_HUMAN";
  else if (parsedStatus === "INVALID_OR_MISSING") haltReason = structuredStopReason ?? "INVALID_OR_MISSING_STATUS";
  else if (parsedStatus === "DONE") haltReason = structuredStopReason ?? "status_done";
  else if (structuredShouldStop) haltReason = structuredStopReason ?? "STRUCTURED_SHOULD_STOP";

  const shouldHalt = Boolean(haltReason);
  const shouldStop = shouldHalt || structuredShouldStop;

  return {
    rawText,
    isError,
    parsedStatus,
    verifyStatus,
    verifyPassed,
    appliedCount,
    appliedFiles,
    rejectedCount,
    rejectedPaths,
    needHuman,
    shouldStop,
    stopReason: haltReason ?? structuredStopReason,
    shouldHalt,
    haltReason,
  };
}

export function formatRunnerHandout(opts: {
  turn: number;
  timestamp?: string;
  applyResult: ParsedApplyResult;
  verifyCmd?: string;
}): string {
  const ts = opts.timestamp ?? new Date().toISOString();
  const r = opts.applyResult;
  const filesList =
    r.appliedFiles.length > 0
      ? r.appliedFiles.map((f) => `- \`${f}\``).join("\n")
      : "- None";
  const rejectedSection =
    r.rejectedPaths.length > 0
      ? ["", "## Rejected Paths", ...r.rejectedPaths.map((p) => `- \`${redactSecrets(p)}\``)]
      : [];
  const excerpt = redactSecrets(r.rawText).split(/\r?\n/).slice(0, 12).join("\n");

  return [
    `# Execution Handout — Headless Runner Turn ${opts.turn}`,
    "",
    `- **Timestamp (UTC)**: ${ts}`,
    `- **Apply Status**: ${r.parsedStatus}`,
    ...(r.stopReason ? [`- **Stop Reason**: ${r.stopReason}`] : []),
    `- **Tool Error**: ${r.isError ? "yes" : "no"}`,
    `- **Applied Count**: ${r.appliedCount ?? r.appliedFiles.length}`,
    `- **Rejected Count**: ${r.rejectedCount}`,
    `- **Verify Command**: ${opts.verifyCmd ? `\`${opts.verifyCmd}\`` : "none"}`,
    `- **Verify Status**: ${r.verifyStatus}`,
    "",
    "## Files Created / Modified",
    filesList,
    ...rejectedSection,
    "",
    "## Apply Output Excerpt",
    "```text",
    excerpt,
    "```",
    "",
  ].join("\n");
}

export function writeRunnerHandout(
  workspace: string,
  opts: {
    turn: number;
    timestamp?: string;
    applyResult: ParsedApplyResult;
    verifyCmd?: string;
  }
): string {
  const orchDir = ensureOrchestratorWorkspace(workspace);
  const content = formatRunnerHandout(opts);
  const handoutPath = path.join(orchDir, "HANDOUT.md");
  fs.writeFileSync(handoutPath, content, "utf8");

  const stamp = (opts.timestamp ?? new Date().toISOString()).replace(/[:.]/g, "-");
  const historyPath = path.join(orchDir, "history", `${stamp}-runner-turn-${opts.turn}-HANDOUT.md`);
  fs.writeFileSync(historyPath, content, "utf8");
  return handoutPath;
}

function resolveBridgePath(workspace: string): string | null {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const candidates = [
    process.env.OMNIROUTE_BRIDGE_PATH,
    path.join(workspace, ".omniroute-data", "mcp-bridge.json"),
    path.join(repoRoot, ".omniroute-data", "mcp-bridge.json"),
  ].filter((p): p is string => Boolean(p && p.trim()));

  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0] ?? null;
}

export function ensureOrchestratorWorkspace(workspace: string): string {
  const canonicalRoot = fs.existsSync(path.resolve(workspace))
    ? fs.realpathSync(path.resolve(workspace))
    : path.resolve(workspace);
  const orchDir = resolveSafeOrchestratorPath(canonicalRoot, ".orchestrator");
  const historyDir = resolveSafeOrchestratorPath(canonicalRoot, ".orchestrator/history");
  fs.mkdirSync(historyDir, { recursive: true });
  for (const [file, fallback] of [
    ["MEMORY.md", "# Project Memory\n"],
    ["NEXT_TASK.md", "# Next Task\n"],
    ["HANDOUT.md", "# Handout\n"],
  ] as const) {
    const target = resolveSafeOrchestratorPath(canonicalRoot, `.orchestrator/${file}`);
    if (!fs.existsSync(target)) fs.writeFileSync(target, fallback, "utf8");
  }
  return orchDir;
}

function extractTextContent(result: unknown): string {
  const res = result as { content?: Array<{ type?: string; text?: string }> };
  if (!Array.isArray(res?.content)) return JSON.stringify(result ?? {});
  return res.content
    .filter((c) => c?.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

function parseConsultResult(result: unknown): ParsedConsultResult {
  const rawText = extractTextContent(result);
  const structured = (result as { structuredContent?: Record<string, unknown> })?.structuredContent;

  const statusMatch = rawText.match(/(?:ORCHESTRATOR_STATUS|Status)\s*:\s*(CONTINUE|DONE|NEED_HUMAN|INVALID_OR_MISSING)/i);
  const shouldStopMatch = rawText.match(/ShouldStop\s*:\s*(true|false)/i);
  const stopReasonMatch = rawText.match(/StopReason\s*:\s*([^\r\n]+)/i);

  const status = String(structured?.status ?? structured?.orchestratorStatus ?? statusMatch?.[1] ?? "INVALID_OR_MISSING").toUpperCase();
  const shouldStop =
    typeof structured?.shouldStop === "boolean"
      ? structured.shouldStop
      : typeof structured?.ShouldStop === "boolean"
      ? structured.ShouldStop
      : shouldStopMatch
      ? shouldStopMatch[1].toLowerCase() === "true"
      : status !== "CONTINUE";
  const stopReason = String(structured?.stopReason ?? structured?.StopReason ?? stopReasonMatch?.[1]?.trim() ?? status);

  return { rawText, status, shouldStop, stopReason };
}

function checkAndClearStopFlag(workspace: string): boolean {
  const stopFile = path.join(workspace, ".orchestrator", "runner.stop");
  if (!fs.existsSync(stopFile)) return false;
  try { fs.unlinkSync(stopFile); } catch {}
  return true;
}

function pickArgs(schemaProps: Record<string, unknown> | undefined, values: Record<string, unknown>): Record<string, unknown> {
  if (!schemaProps) return values;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (v !== undefined && k in schemaProps) out[k] = v;
  }
  return out;
}

export interface McpClientLike {
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: unknown,
    options?: {
      timeout?: number;
      resetTimeoutOnProgress?: boolean;
      onprogress?: (p: { message?: string; progress?: number }) => void;
    }
  ): Promise<unknown>;
}

function checkRunnerReviewGate(workspace: string, requireReview: boolean) {
  if (!requireReview) {
    return evaluateUnanimousDoneGate("DONE", null, { requireReview: false });
  }
  const reviewPath = path.join(workspace, ".orchestrator", "REVIEW.md");
  let reviewContent = "";
  if (fs.existsSync(reviewPath)) {
    try {
      reviewContent = fs.readFileSync(reviewPath, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        effectiveStatus: "CONTINUE" as const,
        doneBlockedByReview: true,
        reason: `Failed to read .orchestrator/REVIEW.md: ${msg}`,
      };
    }
  }
  const reviewMeta = reviewContent ? parseReviewMetadata(reviewContent) : null;
  const reviewSummary = reviewContent
    ? {
        ...parseReviewSummary(reviewContent),
        commitSha: reviewMeta?.commitSha ?? extractReviewCommitSha(reviewContent),
        reviewComplete: reviewMeta?.reviewComplete ?? false,
        truncated: reviewMeta?.truncated ?? false,
        reviewedFileCount: reviewMeta?.reviewedFileCount ?? null,
        totalFileCount: reviewMeta?.totalFileCount ?? null,
      }
    : null;
  let headSha = "";
  try {
    const rev = spawnSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: workspace,
      shell: false,
      encoding: "utf8",
      timeout: 5000,
    });
    if (rev.status === 0 && rev.stdout?.trim()) {
      headSha = rev.stdout.trim();
    }
  } catch {
    // Non-git workspace
  }
  const treeStatus = getGitWorkingTreeStatus(workspace);
  return evaluateUnanimousDoneGate("DONE", reviewSummary, {
    expectedCommitSha: headSha,
    requireReview: true,
    workingTreeClean: treeStatus.clean,
    reviewComplete: reviewMeta?.reviewComplete ?? false,
    truncated: reviewMeta?.truncated ?? false,
    reviewedFileCount: reviewMeta?.reviewedFileCount ?? null,
    totalFileCount: reviewMeta?.totalFileCount ?? null,
  });
}

export interface HeadReviewGateOutcome {
  allowed: boolean;
  reason: string | null;
  invokedReview: boolean;
  reviewBlockedByFindings: boolean;
}

export async function ensureHeadReviewBeforeDone(
  workspace: string,
  client: McpClientLike,
  schemaMap: Map<string, unknown>,
  opts: { requireReview: boolean; log?: (msg: string) => void }
): Promise<HeadReviewGateOutcome> {
  if (!opts.requireReview) {
    return { allowed: true, reason: null, invokedReview: false, reviewBlockedByFindings: false };
  }

  const initialGate = checkRunnerReviewGate(workspace, true);
  if (initialGate.effectiveStatus === "DONE") {
    return { allowed: true, reason: null, invokedReview: false, reviewBlockedByFindings: false };
  }

  const treeStatus = getGitWorkingTreeStatus(workspace);
  if (!treeStatus.clean) {
    return {
      allowed: false,
      reason: initialGate.reason ?? "Git working tree is not clean.",
      invokedReview: false,
      reviewBlockedByFindings: false,
    };
  }

  const reviewPath = path.join(workspace, ".orchestrator", "REVIEW.md");
  let existingText = "";
  if (fs.existsSync(reviewPath)) {
    try {
      existingText = fs.readFileSync(reviewPath, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        allowed: false,
        reason: `Failed to read .orchestrator/REVIEW.md: ${msg}`,
        invokedReview: false,
        reviewBlockedByFindings: false,
      };
    }
  }
  const existingMeta = existingText ? parseReviewMetadata(existingText) : null;
  let headSha = "";
  try {
    const rev = spawnSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: workspace,
      shell: false,
      encoding: "utf8",
      timeout: 5000,
    });
    if (rev.status === 0 && rev.stdout?.trim()) {
      headSha = rev.stdout.trim();
    }
  } catch {
    // Non-git workspace
  }

  const hasValidCurrentReview =
    Boolean(headSha) &&
    Boolean(existingMeta?.reviewComplete) &&
    existingMeta?.truncated !== true &&
    Boolean(existingMeta?.commitSha) &&
    (existingMeta!.commitSha === headSha.toLowerCase() ||
      headSha.toLowerCase().startsWith(existingMeta!.commitSha!) ||
      existingMeta!.commitSha!.startsWith(headSha.toLowerCase()));

  if (hasValidCurrentReview) {
    const reason = initialGate.reason ?? "Post-commit review blocked DONE.";
    return {
      allowed: false,
      reason,
      invokedReview: false,
      reviewBlockedByFindings: /verdict|findings/i.test(reason),
    };
  }

  opts.log?.("Invoking review_commit for HEAD before finalizing DONE...");
  try {
    const reviewArgs = pickArgs(schemaMap.get("review_commit"), {
      workspaceRoot: workspace,
      workspace,
      commitRef: "HEAD",
    });
    const revRes = (await client.callTool(
      { name: "review_commit", arguments: reviewArgs },
      undefined,
      { timeout: CALL_TIMEOUT_MS, resetTimeoutOnProgress: true }
    )) as { isError?: boolean; content?: Array<{ text?: string }> };
    if (revRes?.isError) {
      const errText = revRes.content?.map((c) => c.text ?? "").join("\n").trim() || "review_commit failed";
      return {
        allowed: false,
        reason: errText,
        invokedReview: true,
        reviewBlockedByFindings: false,
      };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      allowed: false,
      reason: `review_commit error: ${msg}`,
      invokedReview: true,
      reviewBlockedByFindings: false,
    };
  }

  const finalGate = checkRunnerReviewGate(workspace, true);
  if (finalGate.effectiveStatus === "DONE") {
    return { allowed: true, reason: null, invokedReview: true, reviewBlockedByFindings: false };
  }
  const finalReason = finalGate.reason ?? "Post-commit review blocked DONE.";
  return {
    allowed: false,
    reason: finalReason,
    invokedReview: true,
    reviewBlockedByFindings: /verdict|findings/i.test(finalReason),
  };
}

export function validateBrainStatusReadiness(
  statusRes: unknown,
  opts?: { thinkModel?: string; codeModel?: string; requireReview?: boolean }
): { ok: boolean; reason?: string } {
  const raw = extractTextContent(statusRes);
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "check_brain_status returned non-JSON response" };
  }
  if (parsed.ok !== true) {
    return {
      ok: false,
      reason: `OmniRoute not ready (ok=${String(parsed.ok)}, httpStatus=${String(parsed.httpStatus ?? "null")})`,
    };
  }
  if (parsed.apiKeyConfigured !== true) {
    return { ok: false, reason: "OmniRoute API key is not configured (apiKeyConfigured=false)" };
  }

  const think = opts?.thinkModel ?? "brain-think";
  const code = opts?.codeModel ?? "brain-code";

  if (think === "brain-think" && parsed.brainThinkReady === false) {
    return { ok: false, reason: "Required model 'brain-think' is marked not ready (brainThinkReady=false)" };
  }
  if (code === "brain-code" && parsed.brainCodeReady === false) {
    return { ok: false, reason: "Required model 'brain-code' is marked not ready (brainCodeReady=false)" };
  }

  if (!Array.isArray(parsed.models)) {
    return { ok: false, reason: "OmniRoute status response missing models catalog" };
  }
  const models = parsed.models.filter((m): m is string => typeof m === "string");

  if (!models.includes(think) && !(think === "brain-think" && parsed.brainThinkReady === true)) {
    return { ok: false, reason: `Required model '${think}' is unavailable in OmniRoute` };
  }
  if (!models.includes(code) && !(code === "brain-code" && parsed.brainCodeReady === true)) {
    return { ok: false, reason: `Required model '${code}' is unavailable in OmniRoute` };
  }
  if (opts?.requireReview && !models.includes("brain-review")) {
    return { ok: false, reason: "Required review model 'brain-review' is unavailable in OmniRoute" };
  }
  return { ok: true };
}

export async function runHeadlessLoop(
  cfg: RunnerConfig,
  client: McpClientLike,
  schemaMap: Map<string, unknown>,
  hooks?: {
    log?: (msg: string) => void;
    persistState?: (patch: Partial<RunnerState>) => void;
    requireReview?: boolean;
    startTurn?: number;
    isCancelled?: () => boolean;
    priorState?: RunnerState | null;
    statePath?: string;
    settingsOverride?: BrainSettings;
  }
): Promise<number> {
  const logFn = hooks?.log ?? ((msg: string) => console.log(`[runner] ${msg}`));
  const persistFn = hooks?.persistState ?? (() => {});
  const brainSettings =
    hooks?.settingsOverride ?? loadBrainSettings(path.resolve(import.meta.dir, ".."));
  const requireReview = hooks?.requireReview ?? brainSettings.review.enabled;

  if (cfg.resume && hooks?.priorState) {
    const currentSnapshot = buildRunnerConfigSnapshot({
      workspace: cfg.workspace,
      goal: cfg.goal,
      verifyCmd: cfg.verifyCmd,
      maxTurns: cfg.maxTurns,
      maxRepair: cfg.maxRepair,
      reviewEnabled: requireReview,
      thinkModel: cfg.thinkModel,
      codeModel: cfg.codeModel,
      settings: brainSettings,
    });
    const currentConfigHash = computeRunnerConfigHash(currentSnapshot);
    const binding = validateResumeConfigBinding(hooks.priorState, currentSnapshot, {
      forceResume: cfg.forceResume,
    });
    if (!binding.ok) {
      logFn(
        `Resume config binding failed (${binding.mismatches.join(", ")}); pass --force-resume to override.`
      );
      return RUNNER_EXIT_CODES.ERROR;
    }
    if (binding.mismatches.length > 0 && cfg.forceResume) {
      logFn(
        `Warning: --force-resume overriding config mismatches (${binding.mismatches.join(", ")}).`
      );
      const updatedState: RunnerState = {
        ...hooks.priorState,
        verifyCmd: cfg.verifyCmd,
        maxTurns: cfg.maxTurns,
        configSnapshot: currentSnapshot,
        configHash: currentConfigHash,
        updatedAt: new Date().toISOString(),
      };
      const targetStatePath =
        hooks.statePath ??
        (fs.existsSync(path.join(cfg.workspace, ".orchestrator", "runner-state.json"))
          ? path.join(cfg.workspace, ".orchestrator", "runner-state.json")
          : null);
      if (targetStatePath) {
        saveRunnerStateAtomic(targetStatePath, updatedState);
      }
      persistFn({
        verifyCmd: cfg.verifyCmd,
        maxTurns: cfg.maxTurns,
        configSnapshot: currentSnapshot,
        configHash: currentConfigHash,
      });
    }
  }

  const startTurn = Math.max(1, Math.floor(hooks?.startTurn ?? 1));
  const turnLimit = cfg.maxTurns === "unlimited" ? Number.POSITIVE_INFINITY : cfg.maxTurns;
  for (let turn = startTurn; turn <= turnLimit; turn++) {
    if (hooks?.isCancelled?.()) {
      logFn("Cancellation requested; exiting.");
      persistFn({ status: "cancelled", turn, phase: "cancelled", stopReason: "SIGINT" });
      return RUNNER_EXIT_CODES.CANCELLED;
    }
    if (checkAndClearStopFlag(cfg.workspace)) {
      logFn("Stop flag detected (.orchestrator/runner.stop); exiting.");
      persistFn({ status: "stopped", turn, phase: "stopped", stopReason: "runner.stop" });
      return RUNNER_EXIT_CODES.CANCELLED;
    }

    persistFn({ status: "running", turn, phase: "think" });
    logFn(`Turn ${turn}: consulting ${cfg.thinkModel}...`);

    const thinkNote = turn === 1
      ? cfg.goal ?? "Review .orchestrator/MEMORY.md and .orchestrator/HANDOUT.md and determine the next task."
      : "Review the latest .orchestrator/HANDOUT.md and continue execution or finalize if complete.";

    const thinkArgs = pickArgs(schemaMap.get("consult_brain"), {
      note: thinkNote,
      prompt: thinkNote,
      goal: thinkNote,
      model: cfg.thinkModel,
      turn,
      maxTurns: cfg.maxTurns === "unlimited" ? undefined : cfg.maxTurns,
      workspaceRoot: cfg.workspace,
      workspace: cfg.workspace,
    });

    const thinkRes = await client.callTool(
      { name: "consult_brain", arguments: thinkArgs },
      undefined,
      {
        timeout: CALL_TIMEOUT_MS,
        resetTimeoutOnProgress: true,
        onprogress: (p) => logFn(`Turn ${turn} [think]: ${p.message ?? `progress ${p.progress ?? ""}`}`),
      }
    );

    const parsed = parseConsultResult(thinkRes);
    logFn(`Turn ${turn} [think] status=${parsed.status} shouldStop=${parsed.shouldStop} reason=${parsed.stopReason}`);
    persistFn({ lastOrchestratorStatus: parsed.status, stopReason: parsed.stopReason });

    if (parsed.shouldStop) {
      if (parsed.status === "DONE") {
        const reviewCheck = await ensureHeadReviewBeforeDone(cfg.workspace, client, schemaMap, {
          requireReview,
          log: logFn,
        });
        if (!reviewCheck.allowed) {
          logFn(`Turn ${turn} [think] DONE blocked by review gate: ${reviewCheck.reason}`);
          writeRunnerHandout(cfg.workspace, {
            turn,
            verifyCmd: cfg.verifyCmd,
            applyResult: {
              appliedFiles: [],
              rejectedPaths: [],
              rejectedCount: 0,
              verifyStatus: "SKIPPED",
              parsedStatus: "CONTINUE",
              needHuman: false,
              shouldStop: false,
              stopReason: "review_blocked",
              isError: false,
              cleanDone: false,
              haltReason: `DONE blocked by review gate: ${reviewCheck.reason ?? "review required"}`,
              rawText: `DONE blocked by review gate: ${reviewCheck.reason ?? "review required"}`,
            },
          });
          persistFn({
            status: "running",
            phase: "review-blocked",
            lastOrchestratorStatus: "CONTINUE",
            stopReason: reviewCheck.reason ?? "review_blocked",
          });
          continue;
        }
      }
      const finalStatus =
        parsed.status === "DONE" ? "done" : parsed.status === "NEED_HUMAN" ? "need_human" : "error";
      persistFn({
        status: finalStatus,
        phase: "halted",
      });
      return resolveRunnerExitCode({ status: finalStatus, stopReason: parsed.stopReason });
    }

    if (hooks?.isCancelled?.()) {
      logFn("Cancellation requested before apply phase; exiting.");
      persistFn({ status: "cancelled", turn, phase: "cancelled", stopReason: "SIGINT" });
      return RUNNER_EXIT_CODES.CANCELLED;
    }
    if (checkAndClearStopFlag(cfg.workspace)) {
      logFn("Stop flag detected before apply phase; exiting.");
      persistFn({ status: "stopped", turn, phase: "stopped", stopReason: "runner.stop" });
      return RUNNER_EXIT_CODES.CANCELLED;
    }

    persistFn({ phase: "code-apply" });
    logFn(`Turn ${turn}: running consult_brain_apply (${cfg.codeModel})...`);
    const applyInstruction = [
      `Execute Turn ${turn} based on .orchestrator/NEXT_TASK.md and .orchestrator/HANDOUT.md.`,
      cfg.goal && turn === 1 ? `Goal: ${cfg.goal}` : undefined,
      "Prefer surgical ===PATCH:=== blocks for existing files and ===FILE:=== for new files.",
    ].filter(Boolean).join("\n");

    const contextFiles = filterExistingContextFiles(cfg.workspace, [
      ".orchestrator/NEXT_TASK.md",
      ".orchestrator/HANDOUT.md",
    ]);

    const applyArgs = pickArgs(schemaMap.get("consult_brain_apply"), {
      instruction: applyInstruction,
      note: applyInstruction,
      prompt: applyInstruction,
      model: cfg.codeModel,
      workspaceRoot: cfg.workspace,
      workspace: cfg.workspace,
      contextFiles,
      verifyCmd: cfg.verifyCmd,
      maxRepairAttempts: cfg.maxRepair,
    });

    const applyRes = await client.callTool(
      { name: "consult_brain_apply", arguments: applyArgs },
      undefined,
      {
        timeout: CALL_TIMEOUT_MS,
        resetTimeoutOnProgress: true,
        onprogress: (p) => logFn(`Turn ${turn} [apply]: ${p.message ?? `progress ${p.progress ?? ""}`}`),
      }
    );

    const applyParsed = parseApplyResult(applyRes, { verifyRequested: Boolean(cfg.verifyCmd) });
    writeRunnerHandout(cfg.workspace, {
      turn,
      applyResult: applyParsed,
      verifyCmd: cfg.verifyCmd,
    });
    logFn(
      `Turn ${turn} [apply] summary: status=${applyParsed.parsedStatus} applied=${applyParsed.appliedCount ?? "unknown"} verify=${applyParsed.verifyStatus} isError=${applyParsed.isError} needHuman=${applyParsed.needHuman} shouldStop=${applyParsed.shouldStop}`
    );
    if (applyParsed.shouldHalt) {
      const firstLine = applyParsed.rawText.split(/\r?\n/)[0] ?? applyParsed.haltReason ?? "apply failed";
      const isCleanDone =
        applyParsed.parsedStatus === "DONE" &&
        !applyParsed.isError &&
        applyParsed.rejectedCount === 0 &&
        applyParsed.verifyStatus !== "FAIL" &&
        !(Boolean(cfg.verifyCmd) && (applyParsed.appliedCount ?? applyParsed.appliedFiles.length) > 0 && applyParsed.verifyStatus !== "PASS");
      const isIntentionalStop =
        !isCleanDone &&
        !applyParsed.needHuman &&
        !applyParsed.isError &&
        applyParsed.verifyStatus !== "FAIL" &&
        applyParsed.parsedStatus !== "INVALID_OR_MISSING" &&
        !(Boolean(cfg.verifyCmd) && (applyParsed.appliedCount ?? applyParsed.appliedFiles.length) > 0 && applyParsed.verifyStatus !== "PASS") &&
        (applyParsed.haltReason === "max_turns_reached" || applyParsed.stopReason === "max_turns_reached");
      if (isCleanDone) {
        const reviewCheck = await ensureHeadReviewBeforeDone(cfg.workspace, client, schemaMap, {
          requireReview,
          log: logFn,
        });
        if (!reviewCheck.allowed) {
          logFn(`Turn ${turn} [apply] DONE blocked by review gate: ${reviewCheck.reason}`);
          writeRunnerHandout(cfg.workspace, {
            turn,
            verifyCmd: cfg.verifyCmd,
            applyResult: {
              ...applyParsed,
              parsedStatus: "CONTINUE",
              shouldStop: false,
              stopReason: "review_blocked",
              cleanDone: false,
              haltReason: `DONE blocked by review gate: ${reviewCheck.reason ?? "review required"}`,
            },
          });
          persistFn({
            status: "running",
            phase: "review-blocked",
            lastOrchestratorStatus: "CONTINUE",
            stopReason: reviewCheck.reason ?? "review_blocked",
          });
          continue;
        }
      }
      const termStatus = isCleanDone
        ? "done"
        : applyParsed.needHuman
        ? "need_human"
        : isIntentionalStop
        ? "stopped"
        : "error";
      logFn(`Halting loop after Turn ${turn} [apply] (${applyParsed.haltReason}): ${firstLine}`);
      persistFn({
        status: termStatus,
        phase: "apply-halted",
        lastOrchestratorStatus: applyParsed.parsedStatus,
        stopReason: applyParsed.haltReason,
        lastError: isCleanDone || applyParsed.needHuman || isIntentionalStop ? undefined : redactSecrets(firstLine),
      });
      return resolveRunnerExitCode({ status: termStatus, stopReason: applyParsed.haltReason });
    }
    persistFn({ status: "running", turn, phase: "turn-complete" });
  }

  logFn(`Reached maxTurns (${cfg.maxTurns}); stopping.`);
  persistFn({ status: "stopped", phase: "max-turns", stopReason: "MAX_TURNS_REACHED" });
  return RUNNER_EXIT_CODES.BUDGET_EXHAUSTED;
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(cfg.workspace)) {
    console.error(`[brain-runner] Workspace does not exist: ${cfg.workspace}`);
    process.exit(1);
  }

  const bridgePath = resolveBridgePath(cfg.workspace);
  const bridgeExists = Boolean(bridgePath && fs.existsSync(bridgePath));
  let bridgeValid = false;
  if (bridgeExists && bridgePath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(bridgePath, "utf8")) as Record<string, unknown>;
      bridgeValid = Boolean(parsed && (parsed.apiKey || parsed.baseUrl || parsed.url));
    } catch {
      bridgeValid = false;
    }
  }

  if (cfg.dryRun) {
    const orchExists = fs.existsSync(path.join(cfg.workspace, ".orchestrator"));
    console.log(JSON.stringify({
      dryRun: true,
      workspace: cfg.workspace,
      orchestratorExists: orchExists,
      bridgePath: bridgePath ? redactSecrets(bridgePath) : null,
      bridgeExists,
      bridgeValid,
      thinkModel: cfg.thinkModel,
      codeModel: cfg.codeModel,
      maxTurns: cfg.maxTurns ?? null,
      maxRepair: cfg.maxRepair,
      verifyCmd: cfg.verifyCmd ?? null,
      goalProvided: Boolean(cfg.goal),
    }, null, 2));
    process.exit(bridgeExists && bridgeValid ? 0 : 1);
  }

  const orchDir = ensureOrchestratorWorkspace(cfg.workspace);
  const statePath = path.join(orchDir, "runner-state.json");
  const lockPath = path.join(orchDir, "runner.lock");
  const logPath = path.join(orchDir, "history", "runner.log");
  const runId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const brainSettings = loadBrainSettings(path.resolve(import.meta.dir, ".."));
  const currentSnapshot = buildRunnerConfigSnapshot({
    workspace: cfg.workspace,
    goal: cfg.goal,
    verifyCmd: cfg.verifyCmd,
    maxTurns: cfg.maxTurns,
    maxRepair: cfg.maxRepair,
    thinkModel: cfg.thinkModel,
    codeModel: cfg.codeModel,
    settings: brainSettings,
  });
  const currentConfigHash = computeRunnerConfigHash(currentSnapshot);

  let startTurn = 1;
  let priorStartedAt = new Date().toISOString();
  let priorState: RunnerState | null = null;
  let resumeMismatches: string[] = [];
  if (cfg.resume) {
    try {
      priorState = loadRunnerState(statePath, cfg.workspace);
      const binding = validateResumeConfigBinding(priorState, currentSnapshot, {
        forceResume: cfg.forceResume,
      });
      resumeMismatches = binding.mismatches;
      if (!binding.ok) {
        console.error(
          `[brain-runner] Cannot resume: config binding failed (${binding.mismatches.join(", ")}). Pass --force-resume to override.`
        );
        process.exitCode = RUNNER_EXIT_CODES.ERROR;
        return;
      }
      startTurn = resolveResumeStartTurn(priorState);
      if (priorState?.startedAt) {
        priorStartedAt = priorState.startedAt;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[brain-runner] Cannot resume: ${message}`);
      process.exitCode = RUNNER_EXIT_CODES.ERROR;
      return;
    }
  }

  try {
    acquireRunnerLock(lockPath, {
      pid: process.pid,
      runId,
      workspace: cfg.workspace,
      startedAt: new Date().toISOString(),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[brain-runner] Lock error: ${message}`);
    process.exitCode = RUNNER_EXIT_CODES.ERROR;
    return;
  }

  const state: RunnerState = {
    version: 1,
    runId,
    status: "starting",
    pid: process.pid,
    turn: Math.max(0, startTurn - 1),
    maxTurns: cfg.maxTurns,
    phase: "init",
    workspace: cfg.workspace,
    verifyCmd: cfg.verifyCmd,
    startedAt: priorStartedAt,
    updatedAt: new Date().toISOString(),
    configSnapshot: currentSnapshot,
    configHash: currentConfigHash,
  };

  const persistState = (patch: Partial<RunnerState>) => {
    Object.assign(state, patch, { updatedAt: new Date().toISOString() });
    saveRunnerStateAtomic(statePath, state);
  };

  if (cfg.resume && cfg.forceResume && priorState && resumeMismatches.length > 0) {
    saveRunnerStateAtomic(statePath, state);
  }

  const log = (msg: string) => {
    const line = `[${new Date().toISOString()}] ${redactSecrets(msg)}`;
    console.log(line);
    try { fs.appendFileSync(logPath, line + "\n", "utf8"); } catch {}
  };

  const brainMcpPath = path.resolve(import.meta.dir, "brain-mcp.ts");
  const transport = new StdioClientTransport({
    command: "bun",
    args: ["run", brainMcpPath],
    cwd: cfg.workspace,
    env: {
      ...process.env,
      ...(bridgePath ? { OMNIROUTE_BRIDGE_PATH: bridgePath } : {}),
    } as Record<string, string>,
  });
  const client = new Client({ name: "brain-runner", version: "1.0.0" }, { capabilities: {} });

  let shuttingDown = false;
  const onSigInt = () => void shutdown("SIGINT");
  const onSigTerm = () => void shutdown("SIGTERM");
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Received ${signal}; stopping cleanly...`);
    persistState({ status: "cancelled", phase: "signal", stopReason: signal });
    releaseRunnerLock(lockPath, runId);
    try { await client.close(); } catch {}
    process.exitCode = RUNNER_EXIT_CODES.CANCELLED;
  };
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  try {
    persistState({ status: "running", phase: "mcp-connect" });
    await client.connect(transport);
    const { tools } = await client.listTools();
    const schemaMap = new Map(tools.map((t) => [t.name, (t.inputSchema as { properties?: Record<string, unknown> })?.properties]));

    const statusRes = await client.callTool({
      name: "check_brain_status",
      arguments: pickArgs(schemaMap.get("check_brain_status"), { workspaceRoot: cfg.workspace, workspace: cfg.workspace }),
    });
    const readiness = validateBrainStatusReadiness(statusRes, {
      thinkModel: cfg.thinkModel,
      codeModel: cfg.codeModel,
      requireReview: brainSettings.review.enabled,
    });
    if (!readiness.ok) {
      const msg = `Brain readiness check failed: ${readiness.reason}`;
      log(msg);
      persistState({ status: "error", phase: "preflight", lastError: redactSecrets(msg) });
      process.exitCode = RUNNER_EXIT_CODES.ERROR;
      return;
    }
    log(`Brain status ready: ${extractTextContent(statusRes).split(/\r?\n/)[0] ?? "ok"}`);

    const exitCode = await runHeadlessLoop(cfg, client, schemaMap, {
      log,
      persistState,
      startTurn,
      isCancelled: () => shuttingDown,
      priorState,
      statePath,
      settingsOverride: brainSettings,
    });
    process.exitCode = exitCode;
  } catch (err) {
    const outcome = resolveCatchOutcome(shuttingDown);
    if (outcome.status === "cancelled") {
      log("In-flight operation aborted due to cancellation signal.");
      persistState({ status: "cancelled", phase: "signal" });
      process.exitCode = outcome.exitCode;
    } else {
      const message = err instanceof Error ? err.message : String(err);
      log(`Fatal error: ${message}`);
      persistState({ status: "error", phase: "error", lastError: redactSecrets(message) });
      process.exitCode = outcome.exitCode;
    }
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    releaseRunnerLock(lockPath, runId);
    try { await client.close(); } catch {}
    try { await transport.close(); } catch {}
  }
}

if (import.meta.main) {
  void main();
}
