import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { renderControlPanelHtml } from "./control-panel-ui.ts";
import { findChromePath, nodeBin, resolveProviderBinary, stopPid } from "./lib/platform.ts";
import {
  loadBrainSettings,
  resolveComboTargets,
  resolveEnabledProviders,
  saveBrainSettings,
  type BrainSettings,
  type DeepPartial,
} from "./lib/settings.ts";

const WORKSPACE_ROOT = process.cwd();
const TMP_RUNTIME = path.join(WORKSPACE_ROOT, ".tmp-runtime");
const LOGS_DIR = path.join(TMP_RUNTIME, "logs");
const PIDS_FILE = path.join(TMP_RUNTIME, "brain-stack.pids.json");

const OMNIROUTE_DATA = path.join(WORKSPACE_ROOT, ".omniroute-data");
const OMNIROUTE_ENV = path.join(OMNIROUTE_DATA, ".env");
const MCP_BRIDGE_PATH = path.join(OMNIROUTE_DATA, "mcp-bridge.json");

const AISTUDIO_DIR = path.join(WORKSPACE_ROOT, "tools", "aistudio2api");
const AISTUDIO_DATA = path.join(WORKSPACE_ROOT, ".aistudio2api-data");
const AISTUDIO_AUTH_DIR = path.join(AISTUDIO_DATA, "auth");
const AISTUDIO_ENV = path.join(AISTUDIO_DATA, ".env");

const GEMINI_WEB_DATA = path.join(WORKSPACE_ROOT, ".gemini-web2api-data");
const GEMINI_WEB_CONFIG = path.join(GEMINI_WEB_DATA, "config.json");

const CONTROL_PORT = 20129;
const OMNIROUTE_PORT = 20128;
const AISTUDIO_PORT = 2048;
const GEMINI_WEB_PORT = 8083;
const CHROME_CDP_PORT = 9225;

mkdirSync(LOGS_DIR, { recursive: true });
mkdirSync(OMNIROUTE_DATA, { recursive: true });
mkdirSync(AISTUDIO_AUTH_DIR, { recursive: true });
mkdirSync(GEMINI_WEB_DATA, { recursive: true });

interface ManagedPids {
  omniroute?: number;
  aistudio2api?: number;
  geminiWeb2api?: number;
  chromeLogin?: number;
}

const managedProcs = new Map<keyof ManagedPids, ReturnType<typeof Bun.spawn>>();
let aistudioLoginRunning = false;
let aistudioLogs: string[] = [];
let lastComboModels: string[] = [];
let lastSyncMessage = "";

function pushAistudioLog(line: string) {
  const clean = line.replace(/(Bearer\s+|cookie[=:]\s*|password[=:]\s*)[^\s;]+/gi, "$1[REDACTED]").trim();
  if (!clean) return;
  aistudioLogs.push(clean);
  if (aistudioLogs.length > 30) aistudioLogs = aistudioLogs.slice(-30);
}

function loadPids(): ManagedPids {
  try {
    return JSON.parse(readFileSync(PIDS_FILE, "utf8")) as ManagedPids;
  } catch {
    return {};
  }
}

function savePids(pids: ManagedPids) {
  writeFileSync(PIDS_FILE, JSON.stringify(pids, null, 2), "utf8");
}

function updatePid(key: keyof ManagedPids, pid?: number) {
  const pids = loadPids();
  if (pid) pids[key] = pid;
  else delete pids[key];
  savePids(pids);
}

function parseEnvFile(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function ensureOmnirouteEnv(): string {
  const envMap = parseEnvFile(OMNIROUTE_ENV);
  let changed = false;

  if (!envMap.STORAGE_ENCRYPTION_KEY) {
    envMap.STORAGE_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
    changed = true;
  }
  if (!envMap.INITIAL_PASSWORD || envMap.INITIAL_PASSWORD === "CHANGEME") {
    envMap.INITIAL_PASSWORD = crypto.randomBytes(12).toString("hex");
    changed = true;
  }
  if (envMap.REQUIRE_API_KEY !== "true") {
    envMap.REQUIRE_API_KEY = "true";
    changed = true;
  }
  if (envMap.OMNIROUTE_SERVER_HOST !== "127.0.0.1") {
    envMap.OMNIROUTE_SERVER_HOST = "127.0.0.1";
    changed = true;
  }
  if (envMap.PORT !== String(OMNIROUTE_PORT)) {
    envMap.PORT = String(OMNIROUTE_PORT);
    changed = true;
  }

  if (changed || !existsSync(OMNIROUTE_ENV)) {
    const content = Object.entries(envMap)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n";
    writeFileSync(OMNIROUTE_ENV, content, "utf8");
  }

  return envMap.INITIAL_PASSWORD;
}

async function isPortListening(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: "GET",
      signal: AbortSignal.timeout(1000),
    });
    return res.status > 0;
  } catch {
    return false;
  }
}

async function startService(
  key: keyof ManagedPids,
  cmd: string[],
  cwd: string,
  extraEnv: Record<string, string>,
  logName: string
) {
  const logPath = path.join(LOGS_DIR, `${logName}.log`);
  const logFile = Bun.file(logPath);
  const proc = Bun.spawn(cmd, {
    cwd,
    env: {
      ...process.env,
      TEMP: TMP_RUNTIME,
      TMP: TMP_RUNTIME,
      ...extraEnv,
    },
    stdout: logFile,
    stderr: logFile,
  });
  managedProcs.set(key, proc);
  updatePid(key, proc.pid);
  proc.exited.then(() => {
    managedProcs.delete(key);
    updatePid(key, undefined);
  });
}

async function ensureOmnirouteRunning() {
  if (await isPortListening(OMNIROUTE_PORT)) return;
  const omniEnv = parseEnvFile(OMNIROUTE_ENV);
  const mjsPath = path.join(WORKSPACE_ROOT, "tools", "omniroute", "node_modules", "omniroute", "bin", "omniroute.mjs");
  const localBin = path.join(WORKSPACE_ROOT, "tools", "omniroute", "node_modules", ".bin", nodeBin("omniroute"));
  const cmd = existsSync(mjsPath)
    ? ["node", mjsPath, "--no-open"]
    : process.platform === "win32"
      ? ["cmd.exe", "/c", existsSync(localBin) ? localBin : nodeBin("omniroute"), "--no-open"]
      : [existsSync(localBin) ? localBin : nodeBin("omniroute"), "--no-open"];
  await startService(
    "omniroute",
    cmd,
    WORKSPACE_ROOT,
    {
      ...omniEnv,
      DATA_DIR: OMNIROUTE_DATA,
      OMNIROUTE_SERVER_HOST: "127.0.0.1",
      REQUIRE_API_KEY: "true",
      PORT: String(OMNIROUTE_PORT),
    },
    "omniroute"
  );
}

function ensureGeminiWebConfig() {
  if (existsSync(GEMINI_WEB_CONFIG)) return;
  const tplPath = path.join(WORKSPACE_ROOT, "tools", "gemini-web2api", "config.template.json");
  let cfg: Record<string, unknown> = {
    port: GEMINI_WEB_PORT,
    host: "127.0.0.1",
    db_path: ".gemini-web2api-data/gemini.db",
    admin_enabled: true,
    admin_token: crypto.randomBytes(16).toString("hex"),
    default_model: "gemini-3.6-flash",
    request_timeout_sec: 300,
    retry_attempts: 3,
  };
  if (existsSync(tplPath)) {
    try {
      const tpl = JSON.parse(readFileSync(tplPath, "utf8")) as Record<string, unknown>;
      cfg = { ...tpl, ...cfg, admin_token: crypto.randomBytes(16).toString("hex") };
    } catch { /* use defaults */ }
  }
  mkdirSync(GEMINI_WEB_DATA, { recursive: true });
  writeFileSync(GEMINI_WEB_CONFIG, JSON.stringify(cfg, null, 2) + "\n", "utf8");
}

async function ensureGeminiWebRunning() {
  if (await isPortListening(GEMINI_WEB_PORT)) return;
  ensureGeminiWebConfig();
  const exe = resolveProviderBinary(WORKSPACE_ROOT, "gemini-web2api", "gemini-web2api-go");
  if (!existsSync(exe) || !existsSync(GEMINI_WEB_CONFIG)) return;
  await startService("geminiWeb2api", [exe, "-config", "config.json"], GEMINI_WEB_DATA, {}, "gemini-web2api");
}

function syncLegacyAistudioAuth() {
  const legacyDir = path.join(AISTUDIO_DIR, "auth");
  try {
    mkdirSync(AISTUDIO_AUTH_DIR, { recursive: true });
    if (readdirSync(AISTUDIO_AUTH_DIR).some((f) => !f.startsWith("."))) return;
    if (!existsSync(legacyDir)) return;
    for (const f of readdirSync(legacyDir)) {
      if (f.startsWith(".")) continue;
      const src = path.join(legacyDir, f);
      const dst = path.join(AISTUDIO_AUTH_DIR, f);
      try {
        cpSync(src, dst, { recursive: true });
      } catch { /* ignore locked */ }
    }
  } catch { /* ignore */ }
}

function hasAistudioAuth(): boolean {
  syncLegacyAistudioAuth();
  try {
    return readdirSync(AISTUDIO_AUTH_DIR).some((f) => !f.startsWith("."));
  } catch {
    return false;
  }
}

function ensureAistudioEnv() {
  const envMap = parseEnvFile(AISTUDIO_ENV);
  let changed = false;
  if (envMap.AUTO_START !== "true") {
    envMap.AUTO_START = "true";
    changed = true;
  }
  if (envMap.LISTEN_ADDR !== `127.0.0.1:${AISTUDIO_PORT}`) {
    envMap.LISTEN_ADDR = `127.0.0.1:${AISTUDIO_PORT}`;
    changed = true;
  }
  const desiredFirstEventTimeout = String(
    loadBrainSettings(WORKSPACE_ROOT).execution.aistudioFirstEventTimeoutSec
  );
  if (envMap.FIRST_EVENT_TIMEOUT !== desiredFirstEventTimeout) {
    envMap.FIRST_EVENT_TIMEOUT = desiredFirstEventTimeout;
    changed = true;
  }
  if (changed || !existsSync(AISTUDIO_ENV)) {
    const content = Object.entries(envMap)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n";
    writeFileSync(AISTUDIO_ENV, content, "utf8");
  }
}

async function ensureAistudioRunning(force = false) {
  if (!force && !hasAistudioAuth()) return;
  if (await isPortListening(AISTUDIO_PORT)) return;
  ensureAistudioEnv();
  const exe = resolveProviderBinary(WORKSPACE_ROOT, "aistudio2api", "aistudio2api");
  if (!existsSync(exe)) return;
  const aistudioEnv = parseEnvFile(AISTUDIO_ENV);
  await startService(
    "aistudio2api",
    [exe, "-listen", `127.0.0.1:${AISTUDIO_PORT}`, "-auth", AISTUDIO_AUTH_DIR],
    AISTUDIO_DATA,
    {
      ...aistudioEnv,
      XDG_CACHE_HOME: path.join(AISTUDIO_DATA, "cache"),
      XDG_DATA_HOME: AISTUDIO_DATA,
      XDG_CONFIG_HOME: path.join(AISTUDIO_DATA, "config"),
      LOCALAPPDATA: path.join(AISTUDIO_DATA, "localappdata"),
      APPDATA: path.join(AISTUDIO_DATA, "appdata"),
    },
    "aistudio2api"
  );
}

let cachedOmniCookie: string | null = null;
let lastOmniLoginFailAt = 0;

async function loginOmniroute(force = false): Promise<string | null> {
  if (!force && cachedOmniCookie) return cachedOmniCookie;
  if (!force && Date.now() - lastOmniLoginFailAt < 10_000) return null;

  const password = ensureOmnirouteEnv();
  try {
    const res = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      cachedOmniCookie = null;
      lastOmniLoginFailAt = Date.now();
      return null;
    }
    const setCookie = res.headers.get("set-cookie") || "";
    const match = setCookie.match(/auth_token=[^;]+/);
    cachedOmniCookie = match ? match[0] : null;
    if (!cachedOmniCookie) lastOmniLoginFailAt = Date.now();
    return cachedOmniCookie;
  } catch {
    lastOmniLoginFailAt = Date.now();
    return null;
  }
}

async function ensureMcpBridgeKey(): Promise<boolean> {
  try {
    const cookie = await loginOmniroute();
    if (!cookie) return false;

    const existingBridge = existsSync(MCP_BRIDGE_PATH)
      ? (JSON.parse(readFileSync(MCP_BRIDGE_PATH, "utf8")) as { apiKey?: string })
      : null;

    const keysRes = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/keys`, {
      headers: { cookie },
      signal: AbortSignal.timeout(5000),
    });
    if (!keysRes.ok) return false;
    const keysData = (await keysRes.json()) as { keys?: Array<{ id: string; name: string }> };
    const existingKey = (keysData.keys || []).find((k) => k.name === "antigravity-mcp");

    if (existingKey && existingBridge?.apiKey) {
      return true;
    }

    const createRes = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({ name: "antigravity-mcp" }),
      signal: AbortSignal.timeout(5000),
    });
    if (!createRes.ok) return false;
    const created = (await createRes.json()) as { key?: string };
    if (!created.key) return false;

    writeFileSync(
      MCP_BRIDGE_PATH,
      JSON.stringify(
        {
          apiKey: created.key,
          baseUrl: `http://127.0.0.1:${OMNIROUTE_PORT}/v1`,
          model: "brain-combo",
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      "utf8"
    );
    return true;
  } catch {
    return false;
  }
}

function getGeminiWebConfig(): { admin_token?: string } {
  try {
    return JSON.parse(readFileSync(GEMINI_WEB_CONFIG, "utf8")) as { admin_token?: string };
  } catch {
    return {};
  }
}

async function getGeminiWebClientKey(): Promise<string> {
  const { admin_token } = getGeminiWebConfig();
  if (!admin_token) return "";
  try {
    const res = await fetch(`http://127.0.0.1:${GEMINI_WEB_PORT}/admin/api/apikey`, {
      headers: { Authorization: `Bearer ${admin_token}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return "";
    const data = (await res.json()) as { api_key?: string; key?: string };
    return data.api_key || data.key || "";
  } catch {
    return "";
  }
}

function getAistudioClientKey(): string {
  const env = parseEnvFile(AISTUDIO_ENV);
  const raw = env.PROXY_API_KEY || "";
  return raw.split(",")[0]?.trim() || "local-aistudio";
}

async function fetchModels(url: string, apiKey?: string): Promise<string[]> {
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    return (data.data || []).map((m) => m.id || "").filter(Boolean);
  } catch {
    return [];
  }
}

function pickBestModel(models: string[], preferences: string[]): string | null {
  const chatModels = models.filter(
    (m) => !/(tts|image|imagen|veo|lyria|audio|live|embedding|robotics|computer|-build|-search)/i.test(m)
  );
  const pool = chatModels.length > 0 ? chatModels : models;
  for (const pref of preferences) {
    const exact = pool.find((m) => m.toLowerCase() === pref);
    if (exact) return exact;
  }
  for (const pref of preferences) {
    const partial = pool.find((m) => m.toLowerCase().includes(pref));
    if (partial) return partial;
  }
  return pool[0] || null;
}

async function upsertProviderAndConnection(
  cookie: string,
  opts: { name: string; prefix: string; baseUrl: string; apiKey: string; defaultModel: string }
): Promise<{ providerId: string; modelRef: string } | null> {
  const nodesRes = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/provider-nodes`, {
    headers: { cookie },
    signal: AbortSignal.timeout(5000),
  });
  const nodesData = nodesRes.ok ? ((await nodesRes.json()) as { nodes?: Array<{ id: string; prefix: string; name: string }> }) : { nodes: [] };
  let node = (nodesData.nodes || []).find((n) => n.prefix === opts.prefix || n.name === opts.name);

  if (!node) {
    const createNodeRes = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/provider-nodes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({
        name: opts.name,
        prefix: opts.prefix,
        apiType: "chat",
        baseUrl: opts.baseUrl,
        type: "openai-compatible",
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!createNodeRes.ok) return null;
    const createdNode = (await createNodeRes.json()) as { id?: string; node?: { id: string; prefix: string } };
    const id = createdNode.id || createdNode.node?.id;
    if (!id) return null;
    node = { id, prefix: opts.prefix, name: opts.name };
  }

  const provsRes = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/providers?provider=${encodeURIComponent(node.id)}`, {
    headers: { cookie },
    signal: AbortSignal.timeout(5000),
  });
  const provsData = provsRes.ok
    ? ((await provsRes.json()) as { connections?: Array<{ id: string; name: string }>; providers?: Array<{ id: string; name: string }> })
    : {};
  const list = provsData.connections || provsData.providers || [];
  const existingConn = list.find((c) => c.name === opts.name);

  if (!existingConn) {
    await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/providers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie, "x-skip-model-sync": "true" },
      body: JSON.stringify({
        provider: node.id,
        name: opts.name,
        apiKey: opts.apiKey || "local-key",
        defaultModel: opts.defaultModel,
        providerSpecificData: { baseUrl: opts.baseUrl },
      }),
      signal: AbortSignal.timeout(5000),
    });
  } else {
    await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/providers/${encodeURIComponent(existingConn.id)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie },
      body: JSON.stringify({
        apiKey: opts.apiKey || "local-key",
        defaultModel: opts.defaultModel,
        isActive: true,
        providerSpecificData: { baseUrl: opts.baseUrl },
      }),
      signal: AbortSignal.timeout(5000),
    });
  }

  return { providerId: node.id, modelRef: `${node.id}/${opts.defaultModel}` };
}

async function syncBrainCombo(): Promise<{ ok: boolean; models: string[]; message: string }> {
  const cookie = await loginOmniroute();
  if (!cookie) return { ok: false, models: [], message: "Could not authenticate to OmniRoute." };

  const settings = loadBrainSettings(WORKSPACE_ROOT);
  const enabled = resolveEnabledProviders(settings);

  const aistudioModels = enabled.aistudio
    ? await fetchModels(`http://127.0.0.1:${AISTUDIO_PORT}/v1/models`, getAistudioClientKey())
    : [];
  const geminiKey = enabled.geminiWeb ? await getGeminiWebClientKey() : "";
  const geminiModels = enabled.geminiWeb
    ? await fetchModels(`http://127.0.0.1:${GEMINI_WEB_PORT}/v1/models`, geminiKey)
    : [];

  let geminiThinkRef: string | null = null;
  let geminiCodeRef: string | null = null;
  let aiRef: string | null = null;
  const errors: string[] = [];

  if (enabled.geminiWeb && geminiModels.length > 0) {
    const bestThink = pickBestModel(geminiModels, [
      settings.routing.webThinkModel,
      settings.routing.webModel,
      "gemini-4-neon-thinking",
      "gemini-4-neon",
      "gemini-4-hydrogen-thinking",
      "gemini-3.6-flash-thinking",
    ]);
    const bestCode = pickBestModel(geminiModels, [
      settings.routing.webCodeModel,
      "gemini-4-hydrogen",
      "gemini-4-neon-thinking",
      "gemini-4-neon",
      "gemini-3.6-flash",
    ]);
    if (bestThink) {
      const wired = await upsertProviderAndConnection(cookie, {
        name: "Gemini Web Local",
        prefix: "gemini-web-local",
        baseUrl: `http://127.0.0.1:${GEMINI_WEB_PORT}/v1`,
        apiKey: geminiKey || "local-key",
        defaultModel: bestThink,
      });
      if (wired) {
        geminiThinkRef = wired.modelRef;
        geminiCodeRef = bestCode ? `${wired.providerId}/${bestCode}` : wired.modelRef;
      } else {
        errors.push("Failed to wire gemini-web-local node in OmniRoute.");
      }
    }
  }

  if (enabled.aistudio && aistudioModels.length > 0) {
    const best = pickBestModel(aistudioModels, [
      settings.routing.aistudioModel,
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-3.1-pro-preview",
      "gemini-3.8-flash",
    ]);
    if (best) {
      const wired = await upsertProviderAndConnection(cookie, {
        name: "AIStudio Local",
        prefix: "aistudio-local",
        baseUrl: `http://127.0.0.1:${AISTUDIO_PORT}/v1`,
        apiKey: getAistudioClientKey(),
        defaultModel: best,
      });
      if (wired) aiRef = wired.modelRef;
      else errors.push("Failed to wire aistudio-local node in OmniRoute.");
    }
  }

  const orderRefs = (primary: "gemini-web" | "aistudio", gemRef: string | null): string[] => {
    const ordered = primary === "aistudio" ? [aiRef, gemRef] : [gemRef, aiRef];
    return ordered.filter((r): r is string => Boolean(r));
  };

  const webCodeChain =
    geminiCodeRef && geminiThinkRef && geminiCodeRef !== geminiThinkRef
      ? [geminiCodeRef, geminiThinkRef]
      : geminiCodeRef
        ? [geminiCodeRef]
        : geminiThinkRef
          ? [geminiThinkRef]
          : [];

  const thinkModels =
    settings.providerMode === "web-only"
      ? (geminiThinkRef ? [geminiThinkRef] : [])
      : settings.providerMode === "aistudio-only"
        ? (aiRef ? [aiRef] : [])
        : orderRefs(settings.routing.thinkPrimary, geminiThinkRef);

  const codeModels =
    settings.providerMode === "web-only"
      ? webCodeChain
      : settings.providerMode === "aistudio-only"
        ? (aiRef ? [aiRef] : [])
        : orderRefs(settings.routing.codePrimary, geminiCodeRef);

  const targets = thinkModels.length > 0 ? thinkModels : codeModels;

  if (targets.length === 0) {
    lastComboModels = [];
    lastSyncMessage = errors.length
      ? errors.join(" ")
      : `No live models discovered for mode '${settings.providerMode}'. Connect an enabled Google account.`;
    return { ok: false, models: [], message: lastSyncMessage };
  }

  const combosRes = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/combos`, {
    headers: { cookie },
    signal: AbortSignal.timeout(5000),
  });
  const combosData = combosRes.ok
    ? ((await combosRes.json()) as { combos?: Array<{ id: string; name: string }> })
    : { combos: [] };
  const combosList = combosData.combos || [];
  const upsertCombo = async (name: string, models: string[]) => {
    const existing = combosList.find((c) => c.name === name);
    const payload = { name, strategy: "priority", models };
    return existing
      ? fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/combos/${encodeURIComponent(existing.id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        })
      : fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/combos`, {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        });
  };

  const saveRes = await upsertCombo("brain-combo", targets);
  if (!saveRes.ok) {
    const errText = await saveRes.text();
    lastSyncMessage = `Failed to save brain-combo: HTTP ${saveRes.status} ${errText.slice(0, 120)}`;
    return { ok: false, models: targets, message: lastSyncMessage };
  }

  await Promise.allSettled([
    upsertCombo("brain-think", thinkModels.length > 0 ? thinkModels : targets),
    upsertCombo("brain-code", codeModels.length > 0 ? codeModels : targets),
  ]);

  lastComboModels = targets;
  lastSyncMessage = `Synced brain-combo, brain-think, and brain-code (${settings.providerMode}, ${targets.length} target(s)).`;
  return { ok: true, models: targets, message: lastSyncMessage };
}

function findWindowsBrowser(): string | null {
  return findChromePath();
}

async function captureCdpCookies(): Promise<Array<{ name: string; value: string; domain: string }>> {
  const targetsRes = await fetch(`http://127.0.0.1:${CHROME_CDP_PORT}/json/list`, {
    signal: AbortSignal.timeout(3000),
  });
  if (!targetsRes.ok) throw new Error("Chrome CDP not reachable on 127.0.0.1:9225");
  const targets = (await targetsRes.json()) as Array<{ webSocketDebuggerUrl?: string }>;
  const wsUrl = targets.find((t) => t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
  if (!wsUrl) throw new Error("No debuggable browser tab found.");

  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("Timed out reading cookies from Chrome CDP"));
    }, 5000);

    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method: "Network.getAllCookies" }));
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: { cookies?: Array<{ name: string; value: string; domain: string }> };
        };
        if (msg.id === 1) {
          clearTimeout(timer);
          ws.close();
          resolve(msg.result?.cookies || []);
        }
      } catch {
        // ignore unrelated events
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("WebSocket error talking to Chrome CDP"));
    };
  });
}

async function stopAllManaged() {
  const pids = loadPids();
  for (const pid of Object.values(pids)) {
    if (typeof pid === "number" && pid > 0) {
      stopPid(pid);
    }
  }
  for (const [key, proc] of managedProcs.entries()) {
    try {
      stopPid(proc.pid);
      proc.kill();
    } catch {
      // ignore
    }
    managedProcs.delete(key);
  }
  savePids({});
}


async function bootstrap() {
  ensureOmnirouteEnv();
  const enabled = resolveEnabledProviders(loadBrainSettings(WORKSPACE_ROOT));
  await Promise.all([
    ensureOmnirouteRunning(),
    enabled.geminiWeb ? ensureGeminiWebRunning() : Promise.resolve(),
    enabled.aistudio ? ensureAistudioRunning(false) : Promise.resolve(),
  ]);
  for (let i = 0; i < 30; i++) {
    try {
      const h = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (h.ok) {
        await ensureMcpBridgeKey();
        await syncBrainCombo();
        break;
      }
    } catch { /* wait for Next.js health */ }
    await Bun.sleep(1000);
  }
}

export interface ComboRouteStatus {
  configuredOrder: string[];
  activeMode: "PRIMARY" | "FALLBACK" | "UNAVAILABLE";
  activeProvider: "aistudio2api" | "gemini-web2api-go" | null;
  reason?: string;
}

export function computeSettingsRestartRequired(
  prev: BrainSettings,
  next: BrainSettings,
  aistudioOnline: boolean
): string[] {
  const restartRequired: string[] = [];
  if (prev.execution.aistudioFirstEventTimeoutSec !== next.execution.aistudioFirstEventTimeoutSec && aistudioOnline) {
    restartRequired.push("aistudio2api");
  }
  return restartRequired;
}

export function computeComboRoutingState(
  providers: {
    aistudioReady: boolean;
    aistudioReason?: string;
    geminiWebReady: boolean;
    geminiWebReason?: string;
  },
  combos: { brainThinkChain: string[]; brainCodeChain: string[] },
  settings?: BrainSettings
): { brainThink: ComboRouteStatus; brainCode: ComboRouteStatus } {
  const mode = settings?.providerMode ?? "dual";
  const resolved = settings ? resolveComboTargets(settings) : null;

  const thinkOrder =
    combos.brainThinkChain.length > 0
      ? combos.brainThinkChain
      : (resolved?.["brain-think"] ?? ["gemini-web2api-go/gemini-4-neon-thinking", "aistudio2api/gemini-4-hydrogen"]);
  const codeOrder =
    combos.brainCodeChain.length > 0
      ? combos.brainCodeChain
      : (resolved?.["brain-code"] ?? ["aistudio2api/gemini-4-hydrogen", "gemini-web2api-go/gemini-4-neon-thinking"]);

  const evaluateSlot = (primary: "gemini-web" | "aistudio", order: string[]): ComboRouteStatus => {
    if (mode === "web-only") {
      return providers.geminiWebReady
        ? { configuredOrder: order, activeMode: "PRIMARY", activeProvider: "gemini-web2api-go" }
        : {
            configuredOrder: order,
            activeMode: "UNAVAILABLE",
            activeProvider: null,
            reason: providers.geminiWebReason || "Gemini Web (8083) unavailable (mode: web-only)",
          };
    }
    if (mode === "aistudio-only") {
      return providers.aistudioReady
        ? { configuredOrder: order, activeMode: "PRIMARY", activeProvider: "aistudio2api" }
        : {
            configuredOrder: order,
            activeMode: "UNAVAILABLE",
            activeProvider: null,
            reason: providers.aistudioReason || "AI Studio (2048) unavailable (mode: aistudio-only)",
          };
    }
    if (primary === "gemini-web") {
      return providers.geminiWebReady
        ? { configuredOrder: order, activeMode: "PRIMARY", activeProvider: "gemini-web2api-go" }
        : providers.aistudioReady
          ? {
              configuredOrder: order,
              activeMode: "FALLBACK",
              activeProvider: "aistudio2api",
              reason: providers.geminiWebReason || "Gemini Web (8083) unavailable — falling back to AI Studio (2048)",
            }
          : {
              configuredOrder: order,
              activeMode: "UNAVAILABLE",
              activeProvider: null,
              reason: "Both Gemini Web (8083) and AI Studio (2048) unavailable",
            };
    }
    return providers.aistudioReady
      ? { configuredOrder: order, activeMode: "PRIMARY", activeProvider: "aistudio2api" }
      : providers.geminiWebReady
        ? {
            configuredOrder: order,
            activeMode: "FALLBACK",
            activeProvider: "gemini-web2api-go",
            reason: providers.aistudioReason || "AI Studio (2048) unavailable/unauthenticated — falling back to Gemini Web (8083)",
          }
        : {
            configuredOrder: order,
            activeMode: "UNAVAILABLE",
            activeProvider: null,
            reason: "Both AI Studio (2048) and Gemini Web (8083) unavailable",
          };
  };

  return {
    brainThink: evaluateSlot(settings?.routing.thinkPrimary ?? "gemini-web", thinkOrder),
    brainCode: evaluateSlot(settings?.routing.codePrimary ?? "aistudio", codeOrder),
  };
}

const STATUS_CACHE_TTL_MS = 4000;
let statusCache: { data: Record<string, unknown>; expiresAt: number } | null = null;
let statusInFlight: Promise<Record<string, unknown>> | null = null;

async function buildStatusPayload(): Promise<Record<string, unknown>> {
  const settings = loadBrainSettings(WORKSPACE_ROOT);
  const enabledProviders = resolveEnabledProviders(settings);

  const [omniOnline, aiOnline, gemOnline] = await Promise.all([
    isPortListening(OMNIROUTE_PORT),
    enabledProviders.aistudio ? isPortListening(AISTUDIO_PORT) : Promise.resolve(false),
    enabledProviders.geminiWeb ? isPortListening(GEMINI_WEB_PORT) : Promise.resolve(false),
  ]);

  const aistudioEnv = enabledProviders.aistudio ? parseEnvFile(AISTUDIO_ENV) : {};

  const [aiModelsRes, gemBundleRes, omniTelRes] = await Promise.allSettled([
    enabledProviders.aistudio && aiOnline
      ? fetchModels(`http://127.0.0.1:${AISTUDIO_PORT}/v1/models`, getAistudioClientKey())
      : Promise.resolve([] as string[]),
    (async () => {
      if (!gemOnline) {
        return { models: [] as string[], cookieCount: 0, telemetry: "Telemetry unavailable" as unknown };
      }
      const { admin_token } = getGeminiWebConfig();
      const hdrs: Record<string, string> = admin_token ? { Authorization: `Bearer ${admin_token}` } : {};
      const [keyRes, cRes, sRes, uRes] = await Promise.allSettled([
        getGeminiWebClientKey(),
        fetch(`http://127.0.0.1:${GEMINI_WEB_PORT}/admin/api/cookies`, { headers: hdrs, signal: AbortSignal.timeout(2500) }),
        fetch(`http://127.0.0.1:${GEMINI_WEB_PORT}/admin/api/stats`, { headers: hdrs, signal: AbortSignal.timeout(2500) }),
        fetch(`http://127.0.0.1:${GEMINI_WEB_PORT}/admin/api/usage`, { headers: hdrs, signal: AbortSignal.timeout(2500) }),
      ]);
      const gemKey = keyRes.status === "fulfilled" ? keyRes.value : "";
      const models = await fetchModels(`http://127.0.0.1:${GEMINI_WEB_PORT}/v1/models`, gemKey);

      let cookieCount = 0;
      if (cRes.status === "fulfilled" && cRes.value.ok) {
        const cData = (await cRes.value.json()) as { enabled?: number; total?: number };
        cookieCount = cData.enabled ?? cData.total ?? 0;
      }

      let statsJson: { total_requests?: number; success?: number; failures?: number; success_rate?: number; avg_ms?: number; window_hours?: number } | null = null;
      if (sRes.status === "fulfilled" && sRes.value.ok) {
        statsJson = (await sRes.value.json()) as typeof statsJson;
      }

      let usageJson: { items?: Array<{ inflight?: number; limit_concurrent?: number; rph?: number; limit_rph?: number; rpm?: number; limit_rpm?: number }> } | null = null;
      if (uRes.status === "fulfilled" && uRes.value.ok) {
        usageJson = (await uRes.value.json()) as typeof usageJson;
      }
      const item = usageJson?.items?.[0];

      return {
        models,
        cookieCount,
        telemetry: {
          activeCookies: cookieCount,
          stats: statsJson
            ? {
                totalRequests: statsJson.total_requests ?? 0,
                success: statsJson.success ?? 0,
                failures: statsJson.failures ?? 0,
                successRate: statsJson.success_rate ?? 1,
                avgMs: statsJson.avg_ms ?? 0,
                windowHours: statsJson.window_hours ?? 24,
              }
            : null,
          rateLimit: item
            ? {
                inflight: item.inflight ?? 0,
                limitConcurrent: item.limit_concurrent ?? 0,
                rpm: item.rpm ?? 0,
                limitRpm: item.limit_rpm ?? 0,
                rph: item.rph ?? 0,
                limitRph: item.limit_rph ?? 0,
              }
            : null,
        } as unknown,
      };
    })(),
    (async (): Promise<unknown> => {
      if (!omniOnline) return "Telemetry unavailable";
      const cookie = await loginOmniroute();
      if (!cookie) return "Telemetry unavailable";
      const [cRes, hRes, pRes] = await Promise.allSettled([
        fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/combos`, { headers: { cookie }, signal: AbortSignal.timeout(2500) }),
        fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/usage/history`, { headers: { cookie }, signal: AbortSignal.timeout(2500) }),
        fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/providers`, { headers: { cookie }, signal: AbortSignal.timeout(2500) }),
      ]);
      const provMap = new Map<string, string>();
      if (pRes.status === "fulfilled" && pRes.value.ok) {
        const pJson = (await pRes.value.json()) as { connections?: Array<{ id?: string; provider?: string; name?: string }> };
        for (const c of pJson.connections || []) {
          if (c.provider && c.name) provMap.set(c.provider, c.name);
        }
      }
      const mapComboModels = (models?: Array<{ model?: string; providerId?: string }>): string[] =>
        (models || []).map((m) => {
          const raw = m.model || "";
          const [pid, ...rest] = raw.split("/");
          const label = provMap.get(pid) || pid;
          return rest.length ? `${label}/${rest.join("/")}` : raw;
        });

      let chain: string[] = [...lastComboModels];
      let thinkChain: string[] = [];
      let codeChain: string[] = [];
      if (cRes.status === "fulfilled" && cRes.value.ok) {
        const cJson = (await cRes.value.json()) as { combos?: Array<{ name?: string; models?: Array<{ model?: string; providerId?: string }> }> };
        const combos = cJson.combos || [];
        const bc = combos.find((c) => c.name === "brain-combo");
        const bt = combos.find((c) => c.name === "brain-think");
        const bcode = combos.find((c) => c.name === "brain-code");
        if (bc?.models?.length) chain = mapComboModels(bc.models);
        if (bt?.models?.length) thinkChain = mapComboModels(bt.models);
        if (bcode?.models?.length) codeChain = mapComboModels(bcode.models);
      }
      const hJson =
        hRes.status === "fulfilled" && hRes.value.ok
          ? ((await hRes.value.json()) as { totalRequests?: number; pending?: number; activeRequests?: number; last10Minutes?: number })
          : {};
      return {
        brainComboChain: chain,
        brainThinkChain: thinkChain,
        brainCodeChain: codeChain,
        totalRequests: hJson.totalRequests ?? 0,
        activeRequests: hJson.activeRequests ?? 0,
        pending: hJson.pending ?? 0,
        last10Minutes: typeof hJson.last10Minutes === "number" ? hJson.last10Minutes : 0,
      };
    })(),
  ]);

  const aiModels = aiModelsRes.status === "fulfilled" ? aiModelsRes.value : [];
  const aiAuth = enabledProviders.aistudio ? hasAistudioAuth() : false;
  const gemBundle =
    gemBundleRes.status === "fulfilled"
      ? gemBundleRes.value
      : { models: [] as string[], cookieCount: 0, telemetry: "Telemetry unavailable" as unknown };
  const rawOmni = omniTelRes.status === "fulfilled" ? omniTelRes.value : "Telemetry unavailable";
  const routingState = computeComboRoutingState(
    {
      aistudioReady: enabledProviders.aistudio && aiOnline && aiAuth && aiModels.length > 0,
      aistudioReason: !enabledProviders.aistudio
        ? "Disabled by providerMode"
        : !aiOnline
          ? "AI Studio (2048) unreachable — falling back to Gemini Web (8083)"
          : !aiAuth
            ? "AI Studio (2048) unauthenticated — falling back to Gemini Web (8083)"
            : aiModels.length === 0
              ? "AI Studio (2048) has no models — falling back to Gemini Web (8083)"
              : undefined,
      geminiWebReady: enabledProviders.geminiWeb && gemOnline && gemBundle.cookieCount > 0 && gemBundle.models.length > 0,
      geminiWebReason: !enabledProviders.geminiWeb
        ? "Disabled by providerMode"
        : !gemOnline
          ? "Gemini Web (8083) unreachable — falling back to AI Studio (2048)"
          : gemBundle.cookieCount === 0
            ? "Gemini Web (8083) has no session cookies — falling back to AI Studio (2048)"
            : undefined,
    },
    {
      brainThinkChain:
        rawOmni && typeof rawOmni === "object" && "brainThinkChain" in rawOmni
          ? ((rawOmni as { brainThinkChain?: string[] }).brainThinkChain ?? [])
          : [],
      brainCodeChain:
        rawOmni && typeof rawOmni === "object" && "brainCodeChain" in rawOmni
          ? ((rawOmni as { brainCodeChain?: string[] }).brainCodeChain ?? [])
          : [],
    },
    settings
  );
  const omniTelemetry =
    rawOmni && typeof rawOmni === "object" ? { ...(rawOmni as Record<string, unknown>), routingState } : rawOmni;

  return {
    omniroute: { online: omniOnline, port: OMNIROUTE_PORT },
    aistudio: {
      online: aiOnline,
      port: AISTUDIO_PORT,
      hasAuth: hasAistudioAuth(),
      modelCount: aiModels.length,
      disabled: !enabledProviders.aistudio,
    },
    geminiWeb: {
      online: gemOnline,
      port: GEMINI_WEB_PORT,
      cookieCount: gemBundle.cookieCount,
      modelCount: gemBundle.models.length,
      disabled: !enabledProviders.geminiWeb,
    },
    settings,
    enabledProviders,
    mcpBridgeReady: existsSync(MCP_BRIDGE_PATH),
    brainComboModels: lastComboModels,
    lastSyncMessage,
    aistudioLoginRunning,
    aistudioLogs,
    telemetry: {
      geminiWeb: gemBundle.telemetry,
      aistudio: {
        authState: hasAistudioAuth() ? "authenticated" : "unauthenticated",
        firstEventTimeout: aistudioEnv.FIRST_EVENT_TIMEOUT || "unset",
        health: aiOnline ? "online" : "offline",
        modelCount: aiModels.length,
      },
      omniroute: omniTelemetry,
    },
  };
}

async function getCachedStatusPayload(fresh: boolean): Promise<Record<string, unknown>> {
  const startedAt = performance.now();
  const now = Date.now();
  if (!fresh && statusCache && statusCache.expiresAt > now) {
    return {
      ...statusCache.data,
      cached: true,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }
  if (!fresh && statusInFlight) {
    const data = await statusInFlight;
    return {
      ...data,
      cached: true,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }

  const run = buildStatusPayload().then((payload) => {
    const generatedAt = new Date().toISOString();
    const stored = { ...payload, generatedAt };
    statusCache = { data: stored, expiresAt: Date.now() + STATUS_CACHE_TTL_MS };
    return stored;
  });

  statusInFlight = run;
  try {
    const data = await run;
    return {
      ...data,
      cached: false,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  } finally {
    if (statusInFlight === run) statusInFlight = null;
  }
}

if (import.meta.main) {
  void bootstrap();

  Bun.serve({
  hostname: "127.0.0.1",
  port: CONTROL_PORT,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/") {
      return new Response(renderControlPanelHtml(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      return Response.json({ ok: true, port: CONTROL_PORT });
    }

    if (req.method === "GET" && url.pathname === "/api/status") {
      const fresh = url.searchParams.get("fresh") === "1";
      return Response.json(await getCachedStatusPayload(fresh));
    }

    if (req.method === "GET" && url.pathname === "/api/secrets/dashboard-password") {
      return Response.json({ value: ensureOmnirouteEnv() });
    }

    if (req.method === "GET" && url.pathname === "/api/secrets/gemini-admin-token") {
      return Response.json({ value: getGeminiWebConfig().admin_token || "" });
    }

    if (req.method === "POST" && url.pathname === "/api/login/aistudio") {
      if (aistudioLoginRunning) {
        return Response.json({ ok: true, message: "AI Studio login already in progress." });
      }
      const exe = resolveProviderBinary(WORKSPACE_ROOT, "aistudio2api", "aistudio2api");
      if (!existsSync(exe)) {
        return Response.json({ ok: false, error: `aistudio2api binary not found at ${exe}` }, { status: 500 });
      }
      aistudioLoginRunning = true;
      aistudioLogs = ["Starting isolated AI Studio login (Secondary Account B only)..."];

      const proc = Bun.spawn([exe, "-auth", AISTUDIO_AUTH_DIR, "setup", "--login"], {
        cwd: AISTUDIO_DATA,
        env: {
          ...process.env,
          TEMP: TMP_RUNTIME,
          TMP: TMP_RUNTIME,
          XDG_CACHE_HOME: path.join(AISTUDIO_DATA, "cache"),
          XDG_DATA_HOME: AISTUDIO_DATA,
          XDG_CONFIG_HOME: path.join(AISTUDIO_DATA, "config"),
          LOCALAPPDATA: path.join(AISTUDIO_DATA, "localappdata"),
          APPDATA: path.join(AISTUDIO_DATA, "appdata"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      const readStream = async (stream: ReadableStream<Uint8Array> | null) => {
        if (!stream) return;
        const reader = stream.getReader();
        const dec = new TextDecoder();
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const line of dec.decode(value).split(/\r?\n/)) pushAistudioLog(line);
        }
      };

      void Promise.all([readStream(proc.stdout), readStream(proc.stderr)]);
      void proc.exited.then(async (code) => {
        aistudioLoginRunning = false;
        pushAistudioLog(`Login exited with code ${code}`);
        if (code === 0) {
          syncLegacyAistudioAuth();
          const existingProc = managedProcs.get("aistudio2api");
          if (existingProc) {
            try { stopPid(existingProc.pid); existingProc.kill(); } catch { /* ignore */ }
            managedProcs.delete("aistudio2api");
            updatePid("aistudio2api", undefined);
            await Bun.sleep(1000);
          }
          await ensureAistudioRunning(true);
          await Bun.sleep(2500);
          await syncBrainCombo();
          statusCache = null;
        }
      });

      return Response.json({ ok: true, message: "AI Studio login window launched." });
    }

    if (req.method === "POST" && url.pathname === "/api/login/gemini-web/open") {
      const browser = findWindowsBrowser();
      if (!browser) {
        return Response.json({ ok: false, error: "Chrome or Edge not found on this machine." }, { status: 404 });
      }
      const profileDir = path.join(TMP_RUNTIME, "gemini-login-profile");
      mkdirSync(profileDir, { recursive: true });
      const proc = Bun.spawn(
        [
          browser,
          `--remote-debugging-port=${CHROME_CDP_PORT}`,
          "--remote-debugging-address=127.0.0.1",
          `--user-data-dir=${profileDir}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--new-window",
          "https://gemini.google.com/app",
        ],
        { cwd: WORKSPACE_ROOT, stdout: "ignore", stderr: "ignore" }
      );
      managedProcs.set("chromeLogin", proc);
      updatePid("chromeLogin", proc.pid);
      await Bun.sleep(1200);
      const cdpReady = await isPortListening(CHROME_CDP_PORT);
      return Response.json({
        ok: true,
        message: cdpReady
          ? "Isolated Chrome window opened (check your taskbar if behind Edge). Sign in with Account B at gemini.google.com, then click '2. Save Session & Connect'."
          : "Launched browser, but CDP port 9225 did not respond yet. Close any extra Chrome login windows and try again.",
      });
    }

    if (req.method === "POST" && url.pathname === "/api/login/gemini-web/capture") {
      try {
        const cookies = await captureCdpCookies();
        const googleCookies = cookies.filter(
          (c) => c.domain.includes("google.com") && c.name && c.value
        );
        const hasSession = googleCookies.some((c) => c.name === "__Secure-1PSID" || c.name === "SID");
        if (!hasSession) {
          return Response.json(
            { ok: false, error: "Google session cookies not found yet. Finish signing in on gemini.google.com first." },
            { status: 400 }
          );
        }

        await ensureGeminiWebRunning();
        for (let i = 0; i < 10; i++) {
          if (await isPortListening(GEMINI_WEB_PORT)) break;
          await Bun.sleep(500);
        }
        if (!(await isPortListening(GEMINI_WEB_PORT))) {
          return Response.json(
            { ok: false, error: "gemini-web2api-go (127.0.0.1:8083) is offline and could not be started." },
            { status: 503 }
          );
        }

        const cookieHeader = googleCookies.map((c) => `${c.name}=${c.value}`).join("; ");
        const { admin_token } = getGeminiWebConfig();
        const submitRes = await fetch(`http://127.0.0.1:${GEMINI_WEB_PORT}/admin/api/cookies`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(admin_token ? { Authorization: `Bearer ${admin_token}` } : {}),
          },
          body: JSON.stringify({
            label: "account-b",
            cookie: cookieHeader,
            note: "Captured via Brain Control Panel",
            authuser: 0,
          }),
          signal: AbortSignal.timeout(5000),
        });

        if (!submitRes.ok) {
          const err = await submitRes.text();
          return Response.json({ ok: false, error: `Failed to save cookie: HTTP ${submitRes.status} ${err}` }, { status: 500 });
        }

        const chromeProc = managedProcs.get("chromeLogin");
        if (chromeProc) {
          try { chromeProc.kill(); } catch { /* ignore */ }
          managedProcs.delete("chromeLogin");
          updatePid("chromeLogin", undefined);
        }

        const sync = await syncBrainCombo();
        return Response.json({
          ok: true,
          message: `Saved ${googleCookies.length} Google cookies to gemini-web2api-go. ${sync.message}`,
        });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/settings") {
      const settings = loadBrainSettings(WORKSPACE_ROOT);
      return Response.json({
        ok: true,
        settings,
        enabledProviders: resolveEnabledProviders(settings),
        resolvedCombos: resolveComboTargets(settings),
      });
    }

    if (req.method === "POST" && url.pathname === "/api/settings") {
      try {
        const prev = loadBrainSettings(WORKSPACE_ROOT);
        const body = (await req.json().catch(() => ({}))) as DeepPartial<BrainSettings>;
        const settings = saveBrainSettings(body, WORKSPACE_ROOT);
        const enabledProviders = resolveEnabledProviders(settings);
        const resolvedCombos = resolveComboTargets(settings);
        const aistudioOnline = await isPortListening(AISTUDIO_PORT);
        if (prev.execution.aistudioFirstEventTimeoutSec !== settings.execution.aistudioFirstEventTimeoutSec) {
          ensureAistudioEnv();
        }
        const restartRequired = computeSettingsRestartRequired(prev, settings, aistudioOnline);

        let comboSynced = false;
        if (await isPortListening(OMNIROUTE_PORT)) {
          const syncRes = await syncBrainCombo();
          comboSynced = syncRes.ok;
        }
        statusCache = null;

        return Response.json({
          ok: true,
          settings,
          enabledProviders,
          resolvedCombos,
          comboSynced,
          restartRequired,
        });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          { status: 400 }
        );
      }
    }

    if (req.method === "POST" && url.pathname === "/api/sync-combo") {
      await ensureOmnirouteRunning();
      await ensureMcpBridgeKey();
      const result = await syncBrainCombo();
      return Response.json(
        { ...result, ...(result.ok ? {} : { error: result.message }) },
        { status: result.ok ? 200 : 400 }
      );
    }

    if (req.method === "POST" && url.pathname === "/api/test-brain") {
      try {
        if (!existsSync(MCP_BRIDGE_PATH)) {
          await ensureMcpBridgeKey();
          await syncBrainCombo();
        }
        if (!existsSync(MCP_BRIDGE_PATH)) {
          return Response.json(
            { ok: false, error: "MCP bridge key not provisioned yet. Wait a moment for OmniRoute or click Sync brain-combo." },
            { status: 400 }
          );
        }
        const bridge = JSON.parse(readFileSync(MCP_BRIDGE_PATH, "utf8")) as { apiKey?: string };
        if (!bridge.apiKey) {
          return Response.json({ ok: false, error: "MCP bridge key not provisioned yet." }, { status: 400 });
        }
        const t0 = Date.now();
        const res = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${bridge.apiKey}`,
          },
          body: JSON.stringify({
            model: "brain-combo",
            reasoning_effort: "high",
            messages: [{ role: "user", content: "Reply with OK and your model name" }],
          }),
          signal: AbortSignal.timeout(60000),
        });
        const latencyMs = Date.now() - t0;
        const text = await res.text();
        if (!res.ok) {
          return Response.json({ ok: false, latencyMs, error: `HTTP ${res.status}: ${text.slice(0, 200)}` }, { status: 500 });
        }
        const json = JSON.parse(text) as { model?: string; choices?: Array<{ message?: { content?: string } }> };
        return Response.json({
          ok: true,
          latencyMs,
          model: json.model || "brain-combo",
          reply: json.choices?.[0]?.message?.content || "",
        });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/stop-all") {
      await stopAllManaged();
      setTimeout(() => process.exit(0), 200);
      return Response.json({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  },
  });
}

console.log(`Antigravity Brain Control Panel listening on http://127.0.0.1:${CONTROL_PORT}`);
