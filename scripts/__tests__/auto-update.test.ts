import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyUpdate,
  checkForUpdates,
  hasDependencyFileChanges,
  isAutoUpdateDisabledByEnv,
} from "../auto-update.ts";

const tempDirs: string[] = [];
let savedSkipEnv: string | undefined;
let savedLegacyEnv: string | undefined;

function createTempDir(prefix = "omniroute-auto-update-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(args: string[], cwd: string): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (res.status !== 0 || res.error) {
    throw new Error(
      `git ${args.join(" ")} failed in ${cwd}: ${(res.stderr || res.error?.message || "").trim()}`,
    );
  }
  return (res.stdout ?? "").trim();
}

function commitFile(repoDir: string, filename: string, content: string, message: string): void {
  writeFileSync(path.join(repoDir, filename), content, "utf8");
  runGit(["add", filename], repoDir);
  runGit(
    ["-c", "user.name=Test User", "-c", "user.email=test@example.com", "commit", "-m", message],
    repoDir,
  );
}

function setupBareAndClonedRepo(): {
  bareDir: string;
  seedDir: string;
  cloneDir: string;
} {
  const root = createTempDir();
  const bareDir = path.join(root, "origin.git");
  const seedDir = path.join(root, "seed");
  const cloneDir = path.join(root, "clone");

  runGit(["init", "--bare", bareDir], root);
  runGit(["symbolic-ref", "HEAD", "refs/heads/main"], bareDir);

  runGit(["init", "-b", "main", seedDir], root);
  commitFile(seedDir, "README.md", "# Test Repo\n", "initial commit");
  runGit(["remote", "add", "origin", bareDir], seedDir);
  runGit(["push", "-u", "origin", "main"], seedDir);

  runGit(["clone", "--branch", "main", bareDir, cloneDir], root);
  return { bareDir, seedDir, cloneDir };
}

beforeEach(() => {
  savedSkipEnv = process.env.OMNIROUTE_SKIP_AUTO_UPDATE;
  savedLegacyEnv = process.env.BRAIN_AUTO_UPDATE;
  delete process.env.OMNIROUTE_SKIP_AUTO_UPDATE;
  delete process.env.BRAIN_AUTO_UPDATE;
});

afterEach(() => {
  if (savedSkipEnv === undefined) {
    delete process.env.OMNIROUTE_SKIP_AUTO_UPDATE;
  } else {
    process.env.OMNIROUTE_SKIP_AUTO_UPDATE = savedSkipEnv;
  }
  if (savedLegacyEnv === undefined) {
    delete process.env.BRAIN_AUTO_UPDATE;
  } else {
    process.env.BRAIN_AUTO_UPDATE = savedLegacyEnv;
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("auto-update helpers", () => {
  test("isAutoUpdateDisabledByEnv respects skip and legacy flags", () => {
    expect(isAutoUpdateDisabledByEnv({})).toBe(false);
    expect(isAutoUpdateDisabledByEnv({ OMNIROUTE_SKIP_AUTO_UPDATE: "1" })).toBe(true);
    expect(isAutoUpdateDisabledByEnv({ OMNIROUTE_SKIP_AUTO_UPDATE: "true" })).toBe(true);
    expect(isAutoUpdateDisabledByEnv({ BRAIN_AUTO_UPDATE: "0" })).toBe(true);
    expect(isAutoUpdateDisabledByEnv({ BRAIN_AUTO_UPDATE: "false" })).toBe(true);
    expect(isAutoUpdateDisabledByEnv({ BRAIN_AUTO_UPDATE: "1" })).toBe(false);
  });

  test("hasDependencyFileChanges detects package.json and bun lockfiles", () => {
    expect(hasDependencyFileChanges(["README.md", "scripts/control-panel.ts"])).toBe(false);
    expect(hasDependencyFileChanges(["package.json"])).toBe(true);
    expect(hasDependencyFileChanges(["bun.lock"])).toBe(true);
    expect(hasDependencyFileChanges(["bun.lockb"])).toBe(true);
  });
});

describe("checkForUpdates & applyUpdate with local git repos", () => {
  test("up-to-date repo reports updateAvailable: false", () => {
    const { cloneDir } = setupBareAndClonedRepo();

    const status = checkForUpdates(cloneDir);
    expect(status.ok).toBe(true);
    expect(status.branch).toBe("main");
    expect(status.behindCount).toBe(0);
    expect(status.updateAvailable).toBe(false);
    expect(status.dirty).toBe(false);
    expect(status.canAutoUpdate).toBe(true);
    expect(status.currentCommit.length).toBeGreaterThan(0);
    expect(status.remoteCommit).toBe(status.currentCommit);

    const applyRes = applyUpdate(cloneDir);
    expect(applyRes.ok).toBe(true);
    expect(applyRes.updated).toBe(false);
    expect(applyRes.restartRequired).toBe(false);
  });

  test("behind clean repo reports updateAvailable: true and applyUpdate fast-forwards cleanly", () => {
    const { seedDir, cloneDir } = setupBareAndClonedRepo();

    commitFile(seedDir, "CHANGELOG.md", "## v1.0.1\n", "commit 2");
    commitFile(seedDir, "notes.txt", "release notes\n", "commit 3");
    runGit(["push", "origin", "main"], seedDir);

    const expectedBefore = runGit(["rev-parse", "--short", "HEAD"], cloneDir);
    const expectedRemote = runGit(["rev-parse", "--short", "HEAD"], seedDir);

    const status = checkForUpdates(cloneDir);
    expect(status.ok).toBe(true);
    expect(status.branch).toBe("main");
    expect(status.updateAvailable).toBe(true);
    expect(status.behindCount).toBe(2);
    expect(status.dirty).toBe(false);
    expect(status.canAutoUpdate).toBe(true);
    expect(status.currentCommit).toBe(expectedBefore);
    expect(status.remoteCommit).toBe(expectedRemote);

    const applyRes = applyUpdate(cloneDir);
    expect(applyRes.ok).toBe(true);
    expect(applyRes.updated).toBe(true);
    expect(applyRes.previousCommit).toBe(expectedBefore);
    expect(applyRes.currentCommit).toBe(expectedRemote);
    expect(applyRes.depsUpdated).toBe(false);
    expect(applyRes.restartRequired).toBe(true);

    expect(readFileSync(path.join(cloneDir, "notes.txt"), "utf8").replace(/\r\n/g, "\n")).toBe(
      "release notes\n",
    );

    const afterStatus = checkForUpdates(cloneDir);
    expect(afterStatus.ok).toBe(true);
    expect(afterStatus.updateAvailable).toBe(false);
    expect(afterStatus.behindCount).toBe(0);
    expect(afterStatus.currentCommit).toBe(expectedRemote);
  });

  test("dirty working tree reports dirty: true, canAutoUpdate: false and applyUpdate refuses without modifying files", () => {
    const { seedDir, cloneDir } = setupBareAndClonedRepo();

    commitFile(seedDir, "upstream.txt", "new upstream file\n", "upstream commit");
    runGit(["push", "origin", "main"], seedDir);

    const trackedPath = path.join(cloneDir, "README.md");
    const untrackedPath = path.join(cloneDir, "local-untracked.txt");
    writeFileSync(trackedPath, "# Dirty Local Edit\n", "utf8");
    writeFileSync(untrackedPath, "keep me untouched\n", "utf8");

    const status = checkForUpdates(cloneDir);
    expect(status.ok).toBe(true);
    expect(status.dirty).toBe(true);
    expect(status.canAutoUpdate).toBe(false);
    expect(status.reason).toBe("dirty_working_tree");
    expect(status.updateAvailable).toBe(true);

    const applyRes = applyUpdate(cloneDir);
    expect(applyRes.ok).toBe(false);
    expect(applyRes.updated).toBe(false);
    expect(applyRes.restartRequired).toBe(false);
    expect(applyRes.reason).toBe("dirty_working_tree");

    expect(readFileSync(trackedPath, "utf8")).toBe("# Dirty Local Edit\n");
    expect(readFileSync(untrackedPath, "utf8")).toBe("keep me untouched\n");
    expect(existsSync(path.join(cloneDir, "upstream.txt"))).toBe(false);
  });

  test("detached HEAD fails soft without throwing", () => {
    const { cloneDir } = setupBareAndClonedRepo();
    runGit(["checkout", "--detach", "HEAD"], cloneDir);

    const status = checkForUpdates(cloneDir);
    expect(status.ok).toBe(false);
    expect(status.updateAvailable).toBe(false);
    expect(status.canAutoUpdate).toBe(false);
    expect(status.reason).toBe("detached_head");

    const applyRes = applyUpdate(cloneDir);
    expect(applyRes.ok).toBe(false);
    expect(applyRes.updated).toBe(false);
    expect(applyRes.restartRequired).toBe(false);
    expect(applyRes.reason).toBe("detached_head");
  });

  test("missing origin fails soft without throwing", () => {
    const root = createTempDir();
    const soloRepo = path.join(root, "solo");
    runGit(["init", "-b", "main", soloRepo], root);
    commitFile(soloRepo, "README.md", "# Solo\n", "initial commit");

    const status = checkForUpdates(soloRepo);
    expect(status.ok).toBe(false);
    expect(status.updateAvailable).toBe(false);
    expect(status.canAutoUpdate).toBe(false);
    expect(status.reason).toBe("missing_origin");

    const applyRes = applyUpdate(soloRepo);
    expect(applyRes.ok).toBe(false);
    expect(applyRes.updated).toBe(false);
    expect(applyRes.restartRequired).toBe(false);
    expect(applyRes.reason).toBe("missing_origin");
  });
});

describe("start.sh formatting", () => {
  test("start.sh uses LF line endings and starts with #!/usr/bin/env bash", () => {
    const startShPath = path.resolve(import.meta.dir, "..", "..", "start.sh");
    expect(existsSync(startShPath)).toBe(true);
    const content = readFileSync(startShPath, "utf8");
    expect(content).not.toMatch(/\r\n/);
    expect(content.startsWith("#!/usr/bin/env bash")).toBe(true);
  });
});
