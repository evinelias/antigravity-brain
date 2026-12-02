import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export const DEFAULT_LOCAL_GIT_TIMEOUT_MS = 5000;
export const DEFAULT_NETWORK_TIMEOUT_MS = 15000;
export const DEFAULT_BUN_INSTALL_TIMEOUT_MS = 60000;

const DEPENDENCY_MANIFEST_FILES = new Set(["package.json", "bun.lock", "bun.lockb"]);

export interface UpdateCheckResult {
  ok: boolean;
  currentCommit: string;
  remoteCommit: string;
  branch: string;
  behindCount: number;
  updateAvailable: boolean;
  dirty: boolean;
  canAutoUpdate: boolean;
  reason?: string;
  checkedAt: string;
}

export interface UpdateApplyResult {
  ok: boolean;
  updated: boolean;
  previousCommit: string;
  currentCommit: string;
  depsUpdated: boolean;
  restartRequired: boolean;
  message: string;
  reason?: string;
}

interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface UpstreamTarget {
  remoteName: string;
  remoteBranch: string;
  upstreamRef: string;
}

function resolveRepoRoot(workspaceRoot?: string): string {
  if (workspaceRoot && workspaceRoot.trim().length > 0) {
    return path.resolve(workspaceRoot);
  }
  return path.resolve(import.meta.dir, "..");
}

function normalizeTimeoutMs(timeoutMs: number | undefined, fallbackMs: number): number {
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.floor(timeoutMs);
  }
  return fallbackMs;
}

export function isAutoUpdateDisabledByEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const skipFlag = (env.OMNIROUTE_SKIP_AUTO_UPDATE ?? "").trim().toLowerCase();
  if (skipFlag === "1" || skipFlag === "true") {
    return true;
  }
  const legacyFlag = (env.BRAIN_AUTO_UPDATE ?? "").trim().toLowerCase();
  if (legacyFlag === "0" || legacyFlag === "false") {
    return true;
  }
  return false;
}

export function hasDependencyFileChanges(changedFiles: readonly string[]): boolean {
  return changedFiles.some((filePath) => {
    const normalized = filePath.replace(/\\/g, "/").trim();
    return DEPENDENCY_MANIFEST_FILES.has(normalized);
  });
}

function runCommand(
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  extraEnv?: Record<string, string>,
): CommandResult {
  try {
    const res = spawnSync(executable, args, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      shell: false,
      windowsHide: true,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    const errorCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
    const timedOut = errorCode === "ETIMEDOUT" || res.signal === "SIGTERM";
    const stderr = (res.stderr ?? res.error?.message ?? "").trim();
    return {
      ok: res.status === 0 && !res.error,
      stdout: (res.stdout ?? "").trim(),
      stderr: timedOut && !stderr ? `Command timed out after ${timeoutMs}ms` : stderr,
      timedOut,
    };
  } catch (err) {
    return {
      ok: false,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      timedOut: false,
    };
  }
}

function runGit(args: string[], cwd: string, timeoutMs = DEFAULT_LOCAL_GIT_TIMEOUT_MS): CommandResult {
  return runCommand("git", args, cwd, timeoutMs, {
    GIT_TERMINAL_PROMPT: "0",
  });
}

function runBunInstall(cwd: string, timeoutMs = DEFAULT_BUN_INSTALL_TIMEOUT_MS): CommandResult {
  const bunBin = process.versions?.bun && process.execPath ? process.execPath : "bun";
  return runCommand(bunBin, ["install"], cwd, timeoutMs);
}

function resolveUpstreamTarget(repoRoot: string, branch: string, localTimeoutMs: number): {
  target?: UpstreamTarget;
  reason?: string;
} {
  const upstreamRes = runGit(
    ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    repoRoot,
    localTimeoutMs,
  );

  if (upstreamRes.ok && upstreamRes.stdout.includes("/")) {
    const upstreamRef = upstreamRes.stdout;
    const slashIdx = upstreamRef.indexOf("/");
    const fallbackRemote = upstreamRef.slice(0, slashIdx);
    const fallbackBranch = upstreamRef.slice(slashIdx + 1);

    const remoteCfg = runGit(["config", "--get", `branch.${branch}.remote`], repoRoot, localTimeoutMs);
    const mergeCfg = runGit(["config", "--get", `branch.${branch}.merge`], repoRoot, localTimeoutMs);

    const remoteName = remoteCfg.ok && remoteCfg.stdout ? remoteCfg.stdout : fallbackRemote;
    const rawMerge = mergeCfg.ok && mergeCfg.stdout ? mergeCfg.stdout : fallbackBranch;
    const remoteBranch = rawMerge.replace(/^refs\/heads\//, "") || fallbackBranch;

    if (remoteName && remoteBranch) {
      return {
        target: {
          remoteName,
          remoteBranch,
          upstreamRef: `${remoteName}/${remoteBranch}`,
        },
      };
    }
  }

  const originRes = runGit(["remote", "get-url", "origin"], repoRoot, localTimeoutMs);
  if (!originRes.ok || !originRes.stdout) {
    return { reason: "missing_origin" };
  }

  return {
    target: {
      remoteName: "origin",
      remoteBranch: branch,
      upstreamRef: `origin/${branch}`,
    },
  };
}

function inspectAndCheck(
  workspaceRoot?: string,
  timeoutMs?: number,
): {
  check: UpdateCheckResult;
  repoRoot: string;
  upstream?: UpstreamTarget;
  currentFullSha: string;
} {
  const checkedAt = new Date().toISOString();
  const repoRoot = resolveRepoRoot(workspaceRoot);
  const networkTimeoutMs = normalizeTimeoutMs(timeoutMs, DEFAULT_NETWORK_TIMEOUT_MS);
  const localTimeoutMs = Math.min(networkTimeoutMs, DEFAULT_LOCAL_GIT_TIMEOUT_MS);

  const emptyFailure = (
    reason: string,
    overrides: Partial<UpdateCheckResult> = {},
  ): {
    check: UpdateCheckResult;
    repoRoot: string;
    upstream?: UpstreamTarget;
    currentFullSha: string;
  } => ({
    check: {
      ok: false,
      currentCommit: "",
      remoteCommit: "",
      branch: "",
      behindCount: 0,
      updateAvailable: false,
      dirty: false,
      canAutoUpdate: false,
      reason,
      checkedAt,
      ...overrides,
    },
    repoRoot,
    currentFullSha: "",
  });

  if (isAutoUpdateDisabledByEnv()) {
    return {
      check: {
        ok: true,
        currentCommit: "",
        remoteCommit: "",
        branch: "",
        behindCount: 0,
        updateAvailable: false,
        dirty: false,
        canAutoUpdate: false,
        reason: "disabled_by_env",
        checkedAt,
      },
      repoRoot,
      currentFullSha: "",
    };
  }

  if (!existsSync(repoRoot)) {
    return emptyFailure("workspace_not_found");
  }

  if (!existsSync(path.join(repoRoot, ".git"))) {
    const workTreeRes = runGit(["rev-parse", "--is-inside-work-tree"], repoRoot, localTimeoutMs);
    if (!workTreeRes.ok || workTreeRes.stdout !== "true") {
      return emptyFailure("not_a_git_repo");
    }
  }

  const branchRes = runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot, localTimeoutMs);
  if (!branchRes.ok) {
    return emptyFailure("git_unavailable_or_not_a_repo");
  }
  const branch = branchRes.stdout;

  const shortShaRes = runGit(["rev-parse", "--short", "HEAD"], repoRoot, localTimeoutMs);
  const fullShaRes = runGit(["rev-parse", "HEAD"], repoRoot, localTimeoutMs);
  const currentCommit = shortShaRes.ok ? shortShaRes.stdout : "";
  const currentFullSha = fullShaRes.ok ? fullShaRes.stdout : "";

  const statusRes = runGit(["status", "--porcelain", "--untracked-files=no"], repoRoot, localTimeoutMs);
  const dirty = !statusRes.ok || statusRes.stdout.length > 0;

  if (!branch || branch === "HEAD") {
    return emptyFailure("detached_head", {
      currentCommit,
      remoteCommit: currentCommit,
      branch: branch || "HEAD",
      dirty,
    });
  }

  const upstreamResolution = resolveUpstreamTarget(repoRoot, branch, localTimeoutMs);
  if (!upstreamResolution.target) {
    return emptyFailure(upstreamResolution.reason ?? "missing_upstream", {
      currentCommit,
      remoteCommit: currentCommit,
      branch,
      dirty,
    });
  }

  const upstream = upstreamResolution.target;
  const fetchRes = runGit(
    ["fetch", "--quiet", upstream.remoteName, upstream.remoteBranch],
    repoRoot,
    networkTimeoutMs,
  );

  if (!fetchRes.ok) {
    const missingRef = /couldn't find remote ref|no such ref/i.test(fetchRes.stderr);
    const reason = missingRef
      ? "missing_upstream"
      : fetchRes.timedOut
        ? "fetch_timeout"
        : "offline_or_fetch_failed";
    return emptyFailure(reason, {
      currentCommit,
      remoteCommit: currentCommit,
      branch,
      dirty,
    });
  }

  const remoteShortRes = runGit(["rev-parse", "--short", upstream.upstreamRef], repoRoot, localTimeoutMs);
  if (!remoteShortRes.ok || !remoteShortRes.stdout) {
    return emptyFailure("missing_upstream", {
      currentCommit,
      remoteCommit: currentCommit,
      branch,
      dirty,
    });
  }
  const remoteCommit = remoteShortRes.stdout;

  const behindRes = runGit(
    ["rev-list", "--count", `HEAD..${upstream.upstreamRef}`],
    repoRoot,
    localTimeoutMs,
  );
  const aheadRes = runGit(
    ["rev-list", "--count", `${upstream.upstreamRef}..HEAD`],
    repoRoot,
    localTimeoutMs,
  );

  const behindCount = behindRes.ok ? Math.max(0, Number.parseInt(behindRes.stdout, 10) || 0) : 0;
  const aheadCount = aheadRes.ok ? Math.max(0, Number.parseInt(aheadRes.stdout, 10) || 0) : 0;
  const updateAvailable = behindCount > 0;

  let canAutoUpdate = true;
  let reason: string | undefined;
  if (dirty) {
    canAutoUpdate = false;
    reason = "dirty_working_tree";
  } else if (updateAvailable && aheadCount > 0) {
    canAutoUpdate = false;
    reason = "branch_diverged";
  }

  return {
    check: {
      ok: true,
      currentCommit,
      remoteCommit,
      branch,
      behindCount,
      updateAvailable,
      dirty,
      canAutoUpdate,
      ...(reason ? { reason } : {}),
      checkedAt,
    },
    repoRoot,
    upstream,
    currentFullSha,
  };
}

export function checkForUpdates(
  workspaceRoot?: string,
  timeoutMs = DEFAULT_NETWORK_TIMEOUT_MS,
): UpdateCheckResult {
  try {
    return inspectAndCheck(workspaceRoot, timeoutMs).check;
  } catch (err) {
    return {
      ok: false,
      currentCommit: "",
      remoteCommit: "",
      branch: "",
      behindCount: 0,
      updateAvailable: false,
      dirty: false,
      canAutoUpdate: false,
      reason: err instanceof Error ? err.message : String(err),
      checkedAt: new Date().toISOString(),
    };
  }
}

export function applyUpdate(
  workspaceRoot?: string,
  timeoutMs = DEFAULT_NETWORK_TIMEOUT_MS,
): UpdateApplyResult {
  try {
    if (isAutoUpdateDisabledByEnv()) {
      return {
        ok: true,
        updated: false,
        previousCommit: "",
        currentCommit: "",
        depsUpdated: false,
        restartRequired: false,
        message: "Auto-update skipped (disabled by environment variable).",
        reason: "disabled_by_env",
      };
    }

    const networkTimeoutMs = normalizeTimeoutMs(timeoutMs, DEFAULT_NETWORK_TIMEOUT_MS);
    const localTimeoutMs = Math.min(networkTimeoutMs, DEFAULT_LOCAL_GIT_TIMEOUT_MS);
    const { check, repoRoot, upstream, currentFullSha } = inspectAndCheck(
      workspaceRoot,
      networkTimeoutMs,
    );

    if (!check.ok) {
      return {
        ok: false,
        updated: false,
        previousCommit: check.currentCommit,
        currentCommit: check.currentCommit,
        depsUpdated: false,
        restartRequired: false,
        message: `Auto-update skipped (${check.reason ?? "check_failed"}).`,
        reason: check.reason ?? "check_failed",
      };
    }

    if (check.dirty) {
      return {
        ok: false,
        updated: false,
        previousCommit: check.currentCommit,
        currentCommit: check.currentCommit,
        depsUpdated: false,
        restartRequired: false,
        message: "Auto-update refused: working tree has uncommitted changes.",
        reason: "dirty_working_tree",
      };
    }

    if (!check.updateAvailable) {
      return {
        ok: true,
        updated: false,
        previousCommit: check.currentCommit,
        currentCommit: check.currentCommit,
        depsUpdated: false,
        restartRequired: false,
        message: `Already up to date (${check.currentCommit || "unknown"}).`,
      };
    }

    if (!check.canAutoUpdate || !upstream) {
      const reason = check.reason ?? "cannot_auto_update";
      return {
        ok: false,
        updated: false,
        previousCommit: check.currentCommit,
        currentCommit: check.currentCommit,
        depsUpdated: false,
        restartRequired: false,
        message: `Auto-update refused (${reason}).`,
        reason,
      };
    }

    const pullRes = runGit(
      ["pull", "--ff-only", upstream.remoteName, upstream.remoteBranch],
      repoRoot,
      networkTimeoutMs,
    );

    if (!pullRes.ok) {
      return {
        ok: false,
        updated: false,
        previousCommit: check.currentCommit,
        currentCommit: check.currentCommit,
        depsUpdated: false,
        restartRequired: false,
        message: pullRes.stderr
          ? `git pull --ff-only failed: ${pullRes.stderr}`
          : "git pull --ff-only failed.",
        reason: pullRes.timedOut ? "pull_timeout" : "ff_only_failed",
      };
    }

    const updatedShortRes = runGit(["rev-parse", "--short", "HEAD"], repoRoot, localTimeoutMs);
    const updatedFullRes = runGit(["rev-parse", "HEAD"], repoRoot, localTimeoutMs);
    const newCommit = updatedShortRes.ok && updatedShortRes.stdout
      ? updatedShortRes.stdout
      : check.remoteCommit;
    const newFullSha = updatedFullRes.ok ? updatedFullRes.stdout : "";

    if (currentFullSha && newFullSha && currentFullSha === newFullSha) {
      return {
        ok: true,
        updated: false,
        previousCommit: check.currentCommit,
        currentCommit: newCommit,
        depsUpdated: false,
        restartRequired: false,
        message: `Already up to date (${newCommit}).`,
      };
    }

    const diffRange =
      currentFullSha && newFullSha
        ? `${currentFullSha}..${newFullSha}`
        : `${check.currentCommit}..${newCommit}`;
    const diffRes = runGit(["diff", "--name-only", diffRange], repoRoot, localTimeoutMs);
    const changedFiles = diffRes.ok ? diffRes.stdout.split(/\r?\n/).filter(Boolean) : [];
    const needsInstall = hasDependencyFileChanges(changedFiles);

    let depsUpdated = false;
    if (needsInstall) {
      const installRes = runBunInstall(repoRoot, DEFAULT_BUN_INSTALL_TIMEOUT_MS);
      if (!installRes.ok) {
        return {
          ok: false,
          updated: true,
          previousCommit: check.currentCommit,
          currentCommit: newCommit,
          depsUpdated: false,
          restartRequired: true,
          message: `Updated ${check.currentCommit} -> ${newCommit}, but bun install failed: ${installRes.stderr || "unknown error"}.`,
          reason: installRes.timedOut ? "deps_install_timeout" : "deps_install_failed",
        };
      }
      depsUpdated = true;
    }

    return {
      ok: true,
      updated: true,
      previousCommit: check.currentCommit,
      currentCommit: newCommit,
      depsUpdated,
      restartRequired: true,
      message: `Updated ${check.currentCommit} -> ${newCommit}${depsUpdated ? " (dependencies updated)" : ""}.`,
    };
  } catch (err) {
    return {
      ok: false,
      updated: false,
      previousCommit: "",
      currentCommit: "",
      depsUpdated: false,
      restartRequired: false,
      message: `Auto-update failed: ${err instanceof Error ? err.message : String(err)}`,
      reason: "unexpected_error",
    };
  }
}

function runCli(): void {
  try {
    const args = new Set(process.argv.slice(2));
    const isStartup = args.has("--startup");
    const isCheckOnly = args.has("--check");
    const repoRoot = resolveRepoRoot();

    if (isAutoUpdateDisabledByEnv()) {
      console.log("[auto-update] Skipped (disabled by environment variable).");
      return;
    }

    if (isCheckOnly && !isStartup) {
      const status = checkForUpdates(repoRoot);
      if (!status.ok) {
        console.log(`[auto-update] Check skipped (${status.reason ?? "unavailable"}).`);
      } else if (status.updateAvailable) {
        console.log(
          `[auto-update] Update available on ${status.branch}: ${status.currentCommit} -> ${status.remoteCommit} (${status.behindCount} behind, canAutoUpdate=${status.canAutoUpdate}).`,
        );
      } else {
        console.log(`[auto-update] Up to date on ${status.branch} (${status.currentCommit}).`);
      }
      return;
    }

    const result = applyUpdate(repoRoot);
    if (result.updated) {
      console.log(`[auto-update] ${result.message}`);
    } else if (result.reason) {
      console.log(`[auto-update] ${result.message}`);
    } else {
      console.log(`[auto-update] ${result.message}`);
    }
  } catch (err) {
    console.log(
      `[auto-update] Warning: ${err instanceof Error ? err.message : String(err)} (continuing).`,
    );
  } finally {
    process.exit(0);
  }
}

if (import.meta.main) {
  runCli();
}
