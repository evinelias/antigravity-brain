import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SupportedPlatform = "win32" | "darwin" | "linux";

export function getPlatform(): SupportedPlatform {
  if (process.platform === "win32" || process.platform === "darwin" || process.platform === "linux") {
    return process.platform;
  }
  return "linux";
}

export function exeName(base: string): string {
  if (process.platform === "win32") {
    return base.toLowerCase().endsWith(".exe") ? base : `${base}.exe`;
  }
  return base;
}

export function nodeBin(base: string): string {
  if (process.platform === "win32") {
    return base.toLowerCase().endsWith(".cmd") ? base : `${base}.cmd`;
  }
  return base;
}

export function getGeminiConfigDir(): string {
  const override = process.env.GEMINI_CONFIG_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".gemini", "config");
}

export function resolveProviderBinary(repoRoot: string, provider: string, baseName: string): string {
  const binName = exeName(baseName);
  const platformArch = `${process.platform}-${process.arch}`;
  const archCandidate = path.join(repoRoot, "tools", provider, platformArch, binName);
  if (fs.existsSync(archCandidate)) {
    return archCandidate;
  }
  const directCandidate = path.join(repoRoot, "tools", provider, binName);
  if (fs.existsSync(directCandidate)) {
    return directCandidate;
  }
  return directCandidate;
}

export function openUrl(url: string): void {
  try {
    let cmd: string[];
    if (process.platform === "win32") {
      cmd = ["cmd", "/c", "start", "", url];
    } else if (process.platform === "darwin") {
      cmd = ["open", url];
    } else {
      cmd = ["xdg-open", url];
    }
    const child = Bun.spawn(cmd, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    child.unref();
  } catch {
    // Best-effort browser launch
  }
}

export function findChromePath(): string | null {
  const envPath = process.env.CHROME_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }

  const candidates: string[] = [];

  if (process.platform === "win32") {
    const roots = [
      process.env["ProgramFiles"],
      process.env["ProgramFiles(x86)"],
      process.env["LocalAppData"],
    ].filter((v): v is string => Boolean(v));

    for (const root of roots) {
      candidates.push(
        path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(root, "Chromium", "Application", "chrome.exe"),
        path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
      );
    }

    for (const cmd of ["chrome", "msedge", "brave"]) {
      const found = Bun.which(cmd);
      if (found) candidates.push(found);
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      path.join(os.homedir(), "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome")
    );
    for (const cmd of ["google-chrome", "chromium"]) {
      const found = Bun.which(cmd);
      if (found) candidates.push(found);
    }
  } else {
    for (const cmd of [
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "microsoft-edge",
      "brave-browser",
    ]) {
      const found = Bun.which(cmd);
      if (found) candidates.push(found);
    }
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium"
    );
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

export function stopPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }

  if (process.platform === "win32") {
    try {
      Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
    } catch {
      // Ignore if process already exited
    }
    return;
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Ignore if process already exited
  }
}
