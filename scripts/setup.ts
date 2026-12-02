import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { exeName, getGeminiConfigDir, nodeBin, openUrl, resolveProviderBinary } from "./lib/platform.ts";

export const PINNED_OMNIROUTE_VERSION = "3.8.54";
export const PINNED_GEMINI_WEB2API_TAG = process.env.GEMINI_WEB2API_VERSION?.trim() || "v4.33.1";
export const PINNED_AISTUDIO2API_TAG = process.env.AISTUDIO2API_VERSION?.trim() || "v0.3.16";

interface CliOptions {
  dryRun: boolean;
  noStart: boolean;
  latest: boolean;
  allowUnverified: boolean;
  withAistudio: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  let dryRun = false;
  let noStart = false;
  let latest = false;
  let allowUnverified = false;
  let withAistudio = false;

  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "-DryRun") {
      dryRun = true;
    } else if (arg === "--no-start" || arg === "-NoStart") {
      noStart = true;
    } else if (arg === "--latest") {
      latest = true;
    } else if (arg === "--allow-unverified") {
      allowUnverified = true;
    } else if (arg === "--with-aistudio") {
      withAistudio = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: bun run scripts/setup.ts [--dry-run] [--no-start] [--latest] [--allow-unverified] [--with-aistudio]");
      process.exit(0);
    }
  }

  return { dryRun, noStart, latest, allowUnverified, withAistudio };
}

function logStep(step: string, message: string): void {
  console.log(`[setup][${step}] ${message}`);
}

function checkRuntime(cmd: string, args: string[]): { found: boolean; path: string | null; version: string } {
  const binPath = Bun.which(cmd);
  if (!binPath) {
    return { found: false, path: null, version: "" };
  }
  const res = Bun.spawnSync([binPath, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const version = new TextDecoder().decode(res.stdout).trim() || new TextDecoder().decode(res.stderr).trim();
  return {
    found: res.exitCode === 0,
    path: binPath,
    version,
  };
}

function ensureDir(dirPath: string, dryRun: boolean): void {
  if (fs.existsSync(dirPath)) {
    return;
  }
  if (dryRun) {
    logStep("dry-run", `Would create directory: ${dirPath}`);
    return;
  }
  fs.mkdirSync(dirPath, { recursive: true });
}

function installOmniRoute(repoRoot: string, tmpRuntimeDir: string, dryRun: boolean): void {
  const omniDir = path.join(repoRoot, "tools", "omniroute");
  const omniBin = path.join(omniDir, "node_modules", ".bin", nodeBin("omniroute"));
  const omniPkg = path.join(omniDir, "node_modules", "omniroute", "package.json");
  const omniMjs = path.join(omniDir, "node_modules", "omniroute", "bin", "omniroute.mjs");

  if ((fs.existsSync(omniBin) || fs.existsSync(omniMjs)) && fs.existsSync(omniPkg)) {
    logStep("omniroute", `Already installed at ${omniDir}`);
    return;
  }

  const bunCacheDir = path.join(tmpRuntimeDir, "bun-cache");
  const bunTmpDir = path.join(tmpRuntimeDir, "tmp");

  if (dryRun) {
    logStep(
      "dry-run",
      `Would install omniroute@3.8.54 into ${omniDir} via bun add (BUN_INSTALL_CACHE_DIR=${bunCacheDir}, TEMP/TMP=${bunTmpDir})`
    );
    return;
  }

  ensureDir(omniDir, false);
  ensureDir(bunCacheDir, false);
  ensureDir(bunTmpDir, false);

  const pkgJsonPath = path.join(omniDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    fs.writeFileSync(
      pkgJsonPath,
      JSON.stringify({ name: "omniroute-local", private: true, trustedDependencies: ["better-sqlite3"] }, null, 2) + "\n",
      "utf8"
    );
  }

  logStep("omniroute", `Installing omniroute@3.8.54 into ${omniDir} via bun...`);
  const res = Bun.spawnSync(
    ["bun", "add", "--cwd", omniDir, "omniroute@3.8.54"],
    {
      cwd: omniDir,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      env: {
        ...process.env,
        BUN_INSTALL_CACHE_DIR: bunCacheDir,
        TEMP: bunTmpDir,
        TMP: bunTmpDir,
      },
    }
  );

  if (res.exitCode !== 0) {
    throw new Error(`bun add omniroute@3.8.54 failed with exit code ${res.exitCode}`);
  }
  logStep("omniroute", "Installed omniroute@3.8.54 successfully.");
}

interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  digest?: string;
}

export function sha256File(filePath: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex").toLowerCase();
}

export function verifySha256(filePath: string, expectedHex: string): boolean {
  const normalized = expectedHex.trim().replace(/^sha256:/i, "").toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    return false;
  }
  return sha256File(filePath) === normalized;
}

async function fetchReleaseAssets(repo: string, tag: string | null): Promise<GitHubReleaseAsset[]> {
  const url = tag
    ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${repo}/releases/latest`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": "omniroute-brain-setup",
      Accept: "application/vnd.github+json",
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub release lookup failed for ${repo} (${res.status} ${res.statusText})`);
  }
  const data = (await res.json()) as { assets?: GitHubReleaseAsset[] };
  return Array.isArray(data.assets) ? data.assets : [];
}

async function resolveAssetExpectedSha256(
  asset: GitHubReleaseAsset,
  allAssets: GitHubReleaseAsset[]
): Promise<string | null> {
  if (typeof asset.digest === "string" && /^sha256:[a-f0-9]{64}$/i.test(asset.digest.trim())) {
    return asset.digest.trim().replace(/^sha256:/i, "").toLowerCase();
  }
  const checksumAsset = allAssets.find((a) => {
    const lower = a.name.toLowerCase();
    return (
      lower === `${asset.name.toLowerCase()}.sha256` ||
      lower === "checksums.txt" ||
      lower === "sha256sums" ||
      lower === "sha256sums.txt"
    );
  });
  if (!checksumAsset) return null;

  const res = await fetch(checksumAsset.browser_download_url, {
    headers: { "User-Agent": "omniroute-brain-setup" },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch checksum asset ${checksumAsset.name} (${res.status})`);
  }
  const text = await res.text();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})(?:\s+\*?(.+))?$/);
    if (!match) continue;
    const [, hex, fileRef] = match;
    if (!fileRef || path.basename(fileRef.trim()) === asset.name) {
      return hex.toLowerCase();
    }
  }
  return null;
}

export function verifyDownloadedFile(
  filePath: string,
  expectedSha256: string | null | undefined,
  opts?: { allowUnverified?: boolean; warn?: (msg: string) => void; assetLabel?: string }
): void {
  const label = opts?.assetLabel ?? path.basename(filePath);
  if (expectedSha256 && expectedSha256.trim().length > 0) {
    if (!verifySha256(filePath, expectedSha256)) {
      throw new Error(`SHA-256 verification failed for ${label} (expected ${expectedSha256})`);
    }
    return;
  }
  if (opts?.allowUnverified) {
    const warnFn = opts.warn ?? ((m: string) => logStep("warn", m));
    warnFn(`No SHA-256 checksum available for ${label}; proceeding due to --allow-unverified.`);
    return;
  }
  throw new Error(
    `No SHA-256 checksum available for ${label}. Refusing unverified download (pass --allow-unverified to bypass).`
  );
}

async function downloadToFile(
  url: string,
  destPath: string,
  tmpDir: string,
  expectedSha256?: string | null,
  allowUnverified = false
): Promise<void> {
  ensureDir(tmpDir, false);
  const partPath = path.join(
    tmpDir,
    `${path.basename(destPath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.part`
  );
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "omniroute-brain-setup" },
    });
    if (!res.ok) {
      throw new Error(`Failed to download ${url} (${res.status} ${res.statusText})`);
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength === 0) {
      throw new Error(`Downloaded empty file from ${url}`);
    }
    fs.writeFileSync(partPath, Buffer.from(buf));

    verifyDownloadedFile(partPath, expectedSha256, {
      allowUnverified,
      assetLabel: path.basename(destPath),
    });
    if (expectedSha256) {
      logStep("providers", `Verified SHA-256 for ${path.basename(destPath)}`);
    }

    ensureDir(path.dirname(destPath), false);
    fs.renameSync(partPath, destPath);
  } finally {
    if (fs.existsSync(partPath)) {
      fs.rmSync(partPath, { force: true });
    }
  }
}

async function ensureProviderBinaries(repoRoot: string, tmpDir: string, options: CliOptions): Promise<void> {
  const osPart = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  const archPart = process.arch === "x64" ? "amd64" : process.arch === "arm64" ? "arm64" : process.arch;
  const geminiTag = options.latest ? null : PINNED_GEMINI_WEB2API_TAG;
  const aiStudioTag = options.latest ? null : PINNED_AISTUDIO2API_TAG;

  const geminiExe = exeName("gemini-web2api-go");
  const geminiCandidate = resolveProviderBinary(repoRoot, "gemini-web2api", "gemini-web2api-go");
  if (fs.existsSync(geminiCandidate)) {
    logStep("providers", `gemini-web2api-go found at ${geminiCandidate}`);
  } else if (options.dryRun) {
    logStep(
      "dry-run",
      `Would fetch zexadev/gemini-web2api-go (${geminiTag ?? "latest"}, ${osPart}/${archPart}) to ${geminiCandidate}`
    );
  } else {
    logStep("providers", `Downloading zexadev/gemini-web2api-go (${geminiTag ?? "latest"}, ${osPart}/${archPart})...`);
    const assets = await fetchReleaseAssets("zexadev/gemini-web2api-go", geminiTag);
    const asset =
      assets.find((a) => {
        const lower = a.name.toLowerCase();
        return (
          lower.includes(osPart) &&
          lower.includes(archPart) &&
          (process.platform === "win32" ? lower.endsWith(".exe") : !lower.endsWith(".exe"))
        );
      }) ??
      assets.find((a) => {
        const lower = a.name.toLowerCase();
        return lower.includes(osPart) && lower.includes(archPart);
      });
    if (!asset) {
      throw new Error(`No matching release asset in zexadev/gemini-web2api-go for ${osPart}/${archPart}`);
    }
    const targetDir = path.join(repoRoot, "tools", "gemini-web2api");
    ensureDir(targetDir, false);
    const destPath = path.join(targetDir, geminiExe);
    const expectedSha = await resolveAssetExpectedSha256(asset, assets);
    await downloadToFile(asset.browser_download_url, destPath, tmpDir, expectedSha, options.allowUnverified);
    if (process.platform !== "win32") {
      fs.chmodSync(destPath, 0o755);
    }
    logStep("providers", `Installed ${asset.name} -> ${destPath}`);
  }

  const aiStudioCandidate = resolveProviderBinary(repoRoot, "aistudio2api", "aistudio2api");
  if (fs.existsSync(aiStudioCandidate)) {
    logStep("providers", `aistudio2api found at ${aiStudioCandidate}`);
  } else if (!options.withAistudio) {
    logStep("providers", "Skipping optional aistudio2api download (default mode: web-only; pass --with-aistudio to install).");
  } else if (options.dryRun) {
    logStep(
      "dry-run",
      `Would fetch Mag1cFall/AIStudio2API (${aiStudioTag ?? "latest"}, ${osPart}/${archPart}) into ${path.join(repoRoot, "tools", "aistudio2api")}`
    );
  } else {
    logStep("providers", `Downloading Mag1cFall/AIStudio2API (${aiStudioTag ?? "latest"}, ${osPart}/${archPart})...`);
    const assets = await fetchReleaseAssets("Mag1cFall/AIStudio2API", aiStudioTag);
    const asset =
      assets.find((a) => {
        const lower = a.name.toLowerCase();
        return lower.includes(osPart) && lower.includes(archPart);
      }) ??
      (process.platform === "win32"
        ? assets.find((a) => a.name.toLowerCase().includes("windows-amd64.zip"))
        : undefined);
    if (!asset) {
      throw new Error(`No matching release asset in Mag1cFall/AIStudio2API for ${osPart}/${archPart}`);
    }
    const targetDir = path.join(repoRoot, "tools", "aistudio2api");
    ensureDir(tmpDir, false);
    ensureDir(targetDir, false);
    const archivePath = path.join(tmpDir, asset.name);
    const expectedSha = await resolveAssetExpectedSha256(asset, assets);
    await downloadToFile(asset.browser_download_url, archivePath, tmpDir, expectedSha, options.allowUnverified);
    try {
      const extractCmd =
        process.platform !== "win32" && asset.name.toLowerCase().endsWith(".zip")
          ? ["unzip", "-o", archivePath, "-d", targetDir]
          : ["tar", "-xf", archivePath, "-C", targetDir];
      const extractRes = Bun.spawnSync(extractCmd, {
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      });
      if (extractRes.exitCode !== 0) {
        throw new Error(`Failed to extract ${asset.name} (exit code ${extractRes.exitCode})`);
      }
    } finally {
      fs.rmSync(archivePath, { force: true });
    }
    const expectedBin = path.join(targetDir, exeName("aistudio2api"));
    if (!fs.existsSync(expectedBin)) {
      const findNested = (dir: string): string | null => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            const hit = findNested(full);
            if (hit) return hit;
          } else if (entry.name.toLowerCase() === exeName("aistudio2api").toLowerCase()) {
            return full;
          }
        }
        return null;
      };
      const nested = findNested(targetDir);
      if (nested) fs.renameSync(nested, expectedBin);
    }
    if (process.platform !== "win32" && fs.existsSync(expectedBin)) {
      fs.chmodSync(expectedBin, 0o755);
    }
    logStep("providers", `Installed ${asset.name} -> ${expectedBin}`);
  }
}

function ensureOrchestratorWorkspace(repoRoot: string, dryRun: boolean): void {
  const orchDir = path.join(repoRoot, ".orchestrator");
  const historyDir = path.join(orchDir, "history");

  ensureDir(orchDir, dryRun);
  ensureDir(historyDir, dryRun);

  if (!dryRun) {
    logStep("workspace", `Verified ${orchDir} and ${historyDir} (existing files preserved).`);
  }
}

function upsertMcpConfig(repoRoot: string, geminiConfigDir: string, tmpRuntimeDir: string, dryRun: boolean): void {
  const mcpConfigPath = path.join(geminiConfigDir, "mcp_config.json");
  const backupPath = path.join(tmpRuntimeDir, "mcp_config.backup.json");
  const brainMcpScript = path.join(repoRoot, "scripts", "brain-mcp.ts");
  const bridgePath = path.join(repoRoot, ".omniroute-data", "mcp-bridge.json");

  let config: Record<string, unknown> = {};
  const exists = fs.existsSync(mcpConfigPath);

  if (exists) {
    const raw = fs.readFileSync(mcpConfigPath, "utf8").trim();
    if (raw.length > 0) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      } else {
        throw new Error(`Expected JSON object in ${mcpConfigPath}`);
      }
    }
  }

  const existingServers =
    config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers)
      ? (config.mcpServers as Record<string, unknown>)
      : {};

  const bunPath = Bun.which("bun") ?? process.execPath;
  const updatedConfig: Record<string, unknown> = {
    ...config,
    mcpServers: {
      ...existingServers,
      "brain-orchestrator": {
        command: bunPath,
        args: ["run", brainMcpScript],
        env: {
          OMNIROUTE_BRIDGE_PATH: bridgePath,
          OMNIROUTE_BASE_URL: "http://127.0.0.1:20128",
        },
      },
    },
  };

  if (dryRun) {
    if (exists) {
      logStep("dry-run", `Would backup ${mcpConfigPath} to ${backupPath}`);
    }
    logStep("dry-run", `Would upsert 'brain-orchestrator' in ${mcpConfigPath}`);
    return;
  }

  ensureDir(geminiConfigDir, false);
  ensureDir(tmpRuntimeDir, false);

  if (exists) {
    fs.copyFileSync(mcpConfigPath, backupPath);
    logStep("mcp", `Backed up existing mcp_config.json to ${backupPath}`);
  }

  fs.writeFileSync(mcpConfigPath, JSON.stringify(updatedConfig, null, 2) + "\n", "utf8");
  logStep("mcp", `Upserted 'brain-orchestrator' in ${mcpConfigPath}`);
}

function syncSkillFile(repoRoot: string, geminiConfigDir: string, dryRun: boolean): void {
  const sourceSkill = path.join(repoRoot, ".agents", "skills", "brain-orchestrator", "SKILL.md");
  const targetDir = path.join(geminiConfigDir, "skills", "brain-orchestrator");
  const targetSkill = path.join(targetDir, "SKILL.md");

  if (!fs.existsSync(sourceSkill)) {
    logStep("skill", `Source skill not found at ${sourceSkill}; skipping sync.`);
    return;
  }

  if (dryRun) {
    logStep("dry-run", `Would sync ${sourceSkill} -> ${targetSkill}`);
    return;
  }

  ensureDir(targetDir, false);
  fs.copyFileSync(sourceSkill, targetSkill);
  logStep("skill", `Synced SKILL.md to ${targetSkill}`);
}

function startControlPanel(repoRoot: string): void {
  const controlPanelPath = path.join(repoRoot, "scripts", "control-panel.ts");
  if (!fs.existsSync(controlPanelPath)) {
    logStep("start", `Control panel script not found at ${controlPanelPath}`);
    return;
  }

  const bunPath = Bun.which("bun") ?? process.execPath;
  logStep("start", "Launching control panel on http://127.0.0.1:20129 ...");
  const child = Bun.spawn([bunPath, "run", controlPanelPath], {
    cwd: repoRoot,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  child.unref();
  openUrl("http://127.0.0.1:20129");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(import.meta.dir, "..");
  const tmpRuntimeDir = path.join(repoRoot, ".tmp-runtime");
  const geminiConfigDir = getGeminiConfigDir();

  logStep("init", `Repo root: ${repoRoot}`);
  logStep("init", `Platform: ${process.platform}-${process.arch}`);
  logStep("init", `Gemini config dir: ${geminiConfigDir}`);
  if (options.dryRun) {
    logStep("init", "Running in --dry-run mode (no changes will be written).");
  }

  const bunInfo = checkRuntime("bun", ["--version"]);
  if (!bunInfo.found) {
    throw new Error("Bun runtime not found in PATH. Install Bun >= 1.1 before running setup.");
  }
  logStep("check", `bun ${bunInfo.version} (${bunInfo.path})`);

  const nodeInfo = checkRuntime("node", ["--version"]);
  if (!nodeInfo.found) {
    throw new Error("Node.js runtime not found in PATH. Install Node.js >= 20 before running setup.");
  }
  logStep("check", `node ${nodeInfo.version} (${nodeInfo.path})`);

  ensureDir(tmpRuntimeDir, options.dryRun);
  installOmniRoute(repoRoot, tmpRuntimeDir, options.dryRun);
  await ensureProviderBinaries(repoRoot, tmpRuntimeDir, options);
  ensureOrchestratorWorkspace(repoRoot, options.dryRun);
  upsertMcpConfig(repoRoot, geminiConfigDir, tmpRuntimeDir, options.dryRun);
  syncSkillFile(repoRoot, geminiConfigDir, options.dryRun);

  if (options.dryRun) {
    logStep("done", "Dry run complete.");
    return;
  }

  if (options.noStart) {
    logStep("done", "Setup complete (--no-start specified). Run 'bun run scripts/control-panel.ts' when ready.");
    return;
  }

  startControlPanel(repoRoot);
  logStep("done", "Setup complete.");
}

if (import.meta.main) {
  main().catch((error) => {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[setup][error] ${msg}`);
    process.exit(1);
  });
}
