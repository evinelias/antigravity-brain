import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { applyUpdate, checkForUpdates, type UpdateCheckResult } from "./auto-update.ts";
import { renderControlPanelHtml } from "./control-panel-ui.ts";
import { findChromePath, nodeBin, openUrl, resolveProviderBinary, stopPid } from "./lib/platform.ts";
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

const GEMINI_WEB_DATA = path.join(WORKSPACE_ROOT, ".gemini-web2api-data");
const GEMINI_WEB_CONFIG = path.join(GEMINI_WEB_DATA, "config.json");

const CONTROL_PORT = 20129;
const OMNIROUTE_PORT = 20128;
const GEMINI_WEB_PORT = 8083;
const CHROME_CDP_PORT = 9225;

mkdirSync(LOGS_DIR, { recursive: true });
mkdirSync(OMNIROUTE_DATA, { recursive: true });
mkdirSync(GEMINI_WEB_DATA, { recursive: true });

interface ManagedPids {
  omniroute?: number;
  geminiWeb2api?: number;
  chromeLogin?: number;
}

const managedProcs = new Map<keyof ManagedPids, ReturnType<typeof Bun.spawn>>();
let lastComboModels: string[] = [];
let lastSyncMessage = "";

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
      const checkRes = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/v1/models`, {
        headers: { Authorization: `Bearer ${existingBridge.apiKey}` },
        signal: AbortSignal.timeout(3000),
      });
      if (checkRes.ok) {
        return true;
      }
      await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/keys/${encodeURIComponent(existingKey.id)}`, {
        method: "DELETE",
        headers: { cookie },
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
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

async function fetchModels(url: string, apiKey?: string, cookie?: string): Promise<string[]> {
  try {
    const parseModels = async (res: Response): Promise<string[]> => {
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      return (data.data || []).map((m) => m.id || "").filter(Boolean);
    };
    if (cookie) {
      const cookieRes = await fetch(url, { headers: { cookie }, signal: AbortSignal.timeout(3000) });
      if (cookieRes.ok) return await parseModels(cookieRes);
    }
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    return await parseModels(res);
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

export const REVIEW_MODEL_PRIORITY = [
  // Tier 1: Paid / Frontier PR Review
  "codex/gpt-6.2-sol-medium",
  "codex/gpt-6.2-sol-high",
  "codex/gpt-6.2-sol",
  "codex/gpt-6.2-astra-medium",
  "codex/gpt-6.1-sol-medium",
  "codex/gpt-6.1-terra",
  // Tier 2: Best Live Catalog Quality & Quota Efficiency
  "codex/gpt-6-luna-high",
  "codex/gpt-5.6-terra",
  "codex/gpt-6-luna-medium",
  "codex/gpt-6-luna",
  // Tier 3: Auto-Review & Reserve Fallbacks
  "codex/codex-auto-review",
  "codex/gpt-reserve-high",
  "codex/gpt-reserve-medium",
  "codex/gpt-5.6-luna",
] as const;

export function selectReviewComboTargets(
  availableModels: string[],
  preferredModel?: string,
  maxTargets = 3
): string[] {
  const cap = Math.max(1, Math.floor(maxTargets));
  const codexModels = Array.from(
    new Set(availableModels.map((m) => m.trim()).filter((m) => m.startsWith("codex/")))
  );
  if (codexModels.length === 0) return [];

  const availableSet = new Set(codexModels);
  const ranked: string[] = [];
  for (const candidate of REVIEW_MODEL_PRIORITY) {
    if (availableSet.has(candidate) && !ranked.includes(candidate)) {
      ranked.push(candidate);
    }
  }

  const remaining = codexModels.filter((m) => !ranked.includes(m)).sort();
  const preferredRemaining = remaining.filter((m) => !/(?:-low|-xhigh|-max|-image)$/i.test(m));
  const otherRemaining = remaining.filter((m) => /(?:-low|-xhigh|-max|-image)$/i.test(m));
  for (const m of [...preferredRemaining, ...otherRemaining]) {
    if (!ranked.includes(m)) ranked.push(m);
  }

  const pin = preferredModel?.trim() || "auto";
  if (pin !== "auto") {
    if (availableSet.has(pin)) {
      return [pin, ...ranked.filter((m) => m !== pin)].slice(0, cap);
    }
    console.warn(`[control-panel] Pinned reviewerModel '${pin}' not in live codex/* catalog; falling back to ranked defaults.`);
  }

  return ranked.slice(0, cap);
}

async function syncBrainCombo(): Promise<{ ok: boolean; models: string[]; message: string }> {
  const cookie = await loginOmniroute();
  if (!cookie) return { ok: false, models: [], message: "Could not authenticate to OmniRoute." };

  const settings = loadBrainSettings(WORKSPACE_ROOT);
  const geminiKey = await getGeminiWebClientKey();
  const geminiModels = await fetchModels(`http://127.0.0.1:${GEMINI_WEB_PORT}/v1/models`, geminiKey);

  let geminiThinkRef: string | null = null;
  let geminiCodeRef: string | null = null;
  const errors: string[] = [];

  if (geminiModels.length > 0) {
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

  const thinkModels = geminiThinkRef ? [geminiThinkRef] : [];
  const codeModels =
    geminiCodeRef && geminiThinkRef && geminiCodeRef !== geminiThinkRef
      ? [geminiCodeRef, geminiThinkRef]
      : geminiCodeRef
        ? [geminiCodeRef]
        : geminiThinkRef
          ? [geminiThinkRef]
          : [];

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

  let reviewSynced = false;
  try {
    const pRes = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/providers`, {
      headers: { cookie },
      signal: AbortSignal.timeout(4000),
    });
    if (pRes.ok) {
      const pJson = (await pRes.json()) as {
        connections?: Array<{ provider?: string; name?: string; isActive?: boolean }>;
      };
      const codexConn = (pJson.connections || []).find(
        (c) => c.isActive !== false && typeof c.provider === "string" && /^(?:codex|chatgpt)/i.test(c.provider)
      );
      if (codexConn?.provider) {
        let reviewTargets: string[] = [];
        try {
          let bridgeKey = "";
          if (existsSync(MCP_BRIDGE_PATH)) {
            const bridge = JSON.parse(readFileSync(MCP_BRIDGE_PATH, "utf8")) as { apiKey?: string };
            bridgeKey = bridge.apiKey || "";
          }
          const omniModels = await fetchModels(`http://127.0.0.1:${OMNIROUTE_PORT}/v1/models`, bridgeKey || undefined, cookie);
          reviewTargets = selectReviewComboTargets(omniModels, settings.review.reviewerModel, 3);
        } catch { /* ignore */ }
        if (reviewTargets.length > 0) {
          const revSave = await upsertCombo(settings.review.model || "brain-review", reviewTargets);
          reviewSynced = revSave.ok;
        }
      }
    }
  } catch { /* optional review combo sync */ }

  lastComboModels = targets;
  lastSyncMessage = `Synced brain-combo, brain-think, and brain-code${reviewSynced ? " + brain-review" : ""} (${settings.providerMode}, ${targets.length} target(s)).`;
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
  await Promise.all([
    ensureOmnirouteRunning(),
    ensureGeminiWebRunning(),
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
  activeMode: "PRIMARY" | "UNAVAILABLE";
  activeProvider: "gemini-web2api-go" | null;
  reason?: string;
}

export function computeSettingsRestartRequired(): string[] {
  return [];
}

export function computeComboRoutingState(
  providers: {
    geminiWebReady: boolean;
    geminiWebReason?: string;
  },
  combos: { brainThinkChain: string[]; brainCodeChain: string[] },
  settings?: BrainSettings
): { brainThink: ComboRouteStatus; brainCode: ComboRouteStatus } {
  const resolved = settings ? resolveComboTargets(settings) : null;

  const thinkOrder =
    combos.brainThinkChain.length > 0
      ? combos.brainThinkChain
      : (resolved?.["brain-think"] ?? ["gemini-web2api-go/gemini-4-neon-thinking"]);
  const codeOrder =
    combos.brainCodeChain.length > 0
      ? combos.brainCodeChain
      : (resolved?.["brain-code"] ?? ["gemini-web2api-go/gemini-4-hydrogen", "gemini-web2api-go/gemini-4-neon-thinking"]);

  const evaluateSlot = (order: string[]): ComboRouteStatus => {
    return providers.geminiWebReady
      ? { configuredOrder: order, activeMode: "PRIMARY", activeProvider: "gemini-web2api-go" }
      : {
          configuredOrder: order,
          activeMode: "UNAVAILABLE",
          activeProvider: null,
          reason: providers.geminiWebReason || "Gemini Web (8083) unavailable",
        };
  };

  return {
    brainThink: evaluateSlot(thinkOrder),
    brainCode: evaluateSlot(codeOrder),
  };
}

export interface GeminiWebQuotaSummary {
  available: boolean;
  rpm: number;
  limitRpm: number | null;
  rpmPct: number | null;
  rph: number;
  limitRph: number | null;
  rphPct: number | null;
  inflight: number;
  limitConcurrent: number | null;
  inflightPct: number | null;
  totalRequests: number;
  successRate: number | null;
  avgMs: number | null;
  cookieCount: number;
  modelCount: number;
}

export interface CodexQuotaSummary {
  connected: boolean;
  isActive: boolean;
  testStatus: string | null;
  name: string | null;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
  cacheHitPct: number | null;
  costUsd: number;
  reviewRequests: number;
  reviewCostUsd: number;
}

export interface ProviderQuotasSummary {
  geminiWeb: GeminiWebQuotaSummary;
  codex: CodexQuotaSummary;
  /** Additive telemetry metadata clarifying provider/session vs same-account fallback pool accounting. */
  quotaScope?: string;
  fallbackPoolNote?: string;
}

function safeNonNegNum(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : 0;
}

function computePct(value: number, limit: number | null): number | null {
  if (limit === null || !Number.isFinite(limit) || limit <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((value / limit) * 1000) / 10));
}

export function extractProviderQuotas(inputs: {
  geminiOnline: boolean;
  geminiTelemetry?: unknown;
  geminiCookieCount?: number;
  geminiModelCount?: number;
  codexConnection?: { isActive?: boolean; testStatus?: string | null; name?: string | null } | null;
  usageByProvider?: Record<
    string,
    {
      requests?: number;
      promptTokens?: number;
      completionTokens?: number;
      cachedInputTokens?: number;
      cost?: number;
    }
  > | null;
}): ProviderQuotasSummary {
  const gwTel =
    inputs.geminiTelemetry && typeof inputs.geminiTelemetry === "object"
      ? (inputs.geminiTelemetry as {
          stats?: { totalRequests?: number; successRate?: number; avgMs?: number } | null;
          rateLimit?: {
            inflight?: number;
            limitConcurrent?: number;
            rpm?: number;
            limitRpm?: number;
            rph?: number;
            limitRph?: number;
          } | null;
        })
      : null;

  const rl = gwTel?.rateLimit ?? null;
  const st = gwTel?.stats ?? null;
  const rpm = safeNonNegNum(rl?.rpm);
  const limitRpm = rl && typeof rl.limitRpm === "number" && rl.limitRpm > 0 ? rl.limitRpm : null;
  const rph = safeNonNegNum(rl?.rph);
  const limitRph = rl && typeof rl.limitRph === "number" && rl.limitRph > 0 ? rl.limitRph : null;
  const inflight = safeNonNegNum(rl?.inflight);
  const limitConcurrent =
    rl && typeof rl.limitConcurrent === "number" && rl.limitConcurrent > 0 ? rl.limitConcurrent : null;
  const totalRequests = safeNonNegNum(st?.totalRequests);
  let successRate: number | null = null;
  if (st && typeof st.successRate === "number" && Number.isFinite(st.successRate) && st.successRate >= 0) {
    const pct = st.successRate <= 1 ? st.successRate * 100 : st.successRate;
    successRate = Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
  }
  const avgMs =
    st && typeof st.avgMs === "number" && Number.isFinite(st.avgMs) && st.avgMs >= 0
      ? Math.round(st.avgMs)
      : null;

  const codexStats = inputs.usageByProvider?.codex;
  const reviewStats = inputs.usageByProvider?.["brain-review"];
  const requests = safeNonNegNum(codexStats?.requests);
  const promptTokens = safeNonNegNum(codexStats?.promptTokens);
  const completionTokens = safeNonNegNum(codexStats?.completionTokens);
  const cachedInputTokens = safeNonNegNum(codexStats?.cachedInputTokens);
  const totalTokens = promptTokens + completionTokens;
  const cacheHitPct =
    promptTokens > 0
      ? Math.min(100, Math.max(0, Math.round((cachedInputTokens / promptTokens) * 1000) / 10))
      : null;
  const costUsd = safeNonNegNum(codexStats?.cost);
  const reviewRequests = safeNonNegNum(reviewStats?.requests);
  const reviewCostUsd = safeNonNegNum(reviewStats?.cost);

  const conn = inputs.codexConnection ?? null;
  const connected = Boolean(conn);

  return {
    geminiWeb: {
      available: Boolean(inputs.geminiOnline),
      rpm,
      limitRpm,
      rpmPct: computePct(rpm, limitRpm),
      rph,
      limitRph,
      rphPct: computePct(rph, limitRph),
      inflight,
      limitConcurrent,
      inflightPct: computePct(inflight, limitConcurrent),
      totalRequests,
      successRate,
      avgMs,
      cookieCount: safeNonNegNum(inputs.geminiCookieCount),
      modelCount: safeNonNegNum(inputs.geminiModelCount),
    },
    codex: {
      connected,
      isActive: connected ? conn?.isActive !== false : false,
      testStatus: conn?.testStatus ?? null,
      name: conn?.name ?? null,
      requests,
      promptTokens,
      completionTokens,
      cachedInputTokens,
      totalTokens,
      cacheHitPct,
      costUsd,
      reviewRequests,
      reviewCostUsd,
    },
    quotaScope: "provider-session",
    fallbackPoolNote:
      "Gemini Web telemetry reflects session/proxy rate limits; same-account fallback models share the underlying account quota pool.",
  };
}

const STATUS_CACHE_TTL_MS = 4000;
let statusCache: { data: Record<string, unknown>; expiresAt: number } | null = null;
let statusInFlight: Promise<Record<string, unknown>> | null = null;

async function buildStatusPayload(): Promise<Record<string, unknown>> {
  const settings = loadBrainSettings(WORKSPACE_ROOT);
  const enabledProviders = resolveEnabledProviders(settings);

  const [omniOnline, gemOnline] = await Promise.all([
    isPortListening(OMNIROUTE_PORT),
    isPortListening(GEMINI_WEB_PORT),
  ]);

  const [gemBundleRes, omniTelRes] = await Promise.allSettled([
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
      let bridgeKey = "";
      try {
        if (existsSync(MCP_BRIDGE_PATH)) {
          const bridge = JSON.parse(readFileSync(MCP_BRIDGE_PATH, "utf8")) as { apiKey?: string };
          bridgeKey = bridge.apiKey || "";
        }
      } catch { /* ignore */ }

      const [cRes, hRes, pRes, mRes] = await Promise.allSettled([
        fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/combos`, { headers: { cookie }, signal: AbortSignal.timeout(2500) }),
        fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/usage/history`, { headers: { cookie }, signal: AbortSignal.timeout(2500) }),
        fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/providers`, { headers: { cookie }, signal: AbortSignal.timeout(2500) }),
        fetchModels(`http://127.0.0.1:${OMNIROUTE_PORT}/v1/models`, bridgeKey || undefined, cookie),
      ]);
      const provMap = new Map<string, string>();
      let chatgptConnected = false;
      let chatgptConnectionName = "";
      let codexConnection: { isActive?: boolean; testStatus?: string | null; name?: string | null } | null = null;
      if (pRes.status === "fulfilled" && pRes.value.ok) {
        const pJson = (await pRes.value.json()) as {
          connections?: Array<{ id?: string; provider?: string; name?: string; isActive?: boolean; testStatus?: string }>;
        };
        for (const c of pJson.connections || []) {
          if (c.provider && c.name) provMap.set(c.provider, c.name);
          if (c.isActive !== false && typeof c.provider === "string" && /^(?:codex|chatgpt)/i.test(c.provider)) {
            chatgptConnected = true;
            chatgptConnectionName = c.name || c.provider;
            codexConnection = {
              isActive: c.isActive,
              testStatus: c.testStatus ?? null,
              name: c.name || c.provider,
            };
          }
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
      let comboNames: string[] = [];
      let reviewComboTargets: string[] = [];
      if (cRes.status === "fulfilled" && cRes.value.ok) {
        const cJson = (await cRes.value.json()) as { combos?: Array<{ name?: string; models?: Array<{ model?: string; providerId?: string }> }> };
        const combos = cJson.combos || [];
        comboNames = combos.map((c) => c.name || "").filter(Boolean);
        const bc = combos.find((c) => c.name === "brain-combo");
        const bt = combos.find((c) => c.name === "brain-think");
        const bcode = combos.find((c) => c.name === "brain-code");
        const brev = combos.find((c) => c.name === (settings.review.model || "brain-review"));
        if (bc?.models?.length) chain = mapComboModels(bc.models);
        if (bt?.models?.length) thinkChain = mapComboModels(bt.models);
        if (bcode?.models?.length) codeChain = mapComboModels(bcode.models);
        if (brev?.models?.length) reviewComboTargets = brev.models.map((m) => m.model || "").filter(Boolean);
      }
      const availableReviewModels =
        mRes.status === "fulfilled"
          ? Array.from(new Set(mRes.value.filter((m) => m.startsWith("codex/")))).sort()
          : [];
      const hJson =
        hRes.status === "fulfilled" && hRes.value.ok
          ? ((await hRes.value.json()) as {
              totalRequests?: number;
              pending?: number;
              activeRequests?: number;
              last10Minutes?: number;
              byProvider?: Record<string, { requests?: number; promptTokens?: number; completionTokens?: number; cachedInputTokens?: number; cost?: number }>;
            })
          : {};
      return {
        brainComboChain: chain,
        brainThinkChain: thinkChain,
        brainCodeChain: codeChain,
        comboNames,
        reviewComboTargets,
        availableReviewModels,
        chatgptConnected,
        chatgptConnectionName,
        codexConnection,
        usageByProvider: hJson.byProvider ?? null,
        totalRequests: hJson.totalRequests ?? 0,
        activeRequests: hJson.activeRequests ?? 0,
        pending: hJson.pending ?? 0,
        last10Minutes: typeof hJson.last10Minutes === "number" ? hJson.last10Minutes : 0,
      };
    })(),
  ]);

  const gemBundle =
    gemBundleRes.status === "fulfilled"
      ? gemBundleRes.value
      : { models: [] as string[], cookieCount: 0, telemetry: "Telemetry unavailable" as unknown };
  const rawOmni = omniTelRes.status === "fulfilled" ? omniTelRes.value : "Telemetry unavailable";
  const routingState = computeComboRoutingState(
    {
      geminiWebReady: gemOnline && gemBundle.cookieCount > 0 && gemBundle.models.length > 0,
      geminiWebReason: !gemOnline
        ? "Gemini Web (8083) unreachable"
        : gemBundle.cookieCount === 0
          ? "Gemini Web (8083) has no session cookies"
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

  const comboNames =
    rawOmni && typeof rawOmni === "object" && Array.isArray((rawOmni as { comboNames?: string[] }).comboNames)
      ? ((rawOmni as { comboNames: string[] }).comboNames)
      : [];
  const chatgptConnected = Boolean(
    rawOmni && typeof rawOmni === "object" && (rawOmni as { chatgptConnected?: boolean }).chatgptConnected
  );
  const chatgptConnectionName =
    rawOmni && typeof rawOmni === "object" && typeof (rawOmni as { chatgptConnectionName?: string }).chatgptConnectionName === "string"
      ? ((rawOmni as { chatgptConnectionName: string }).chatgptConnectionName)
      : "";
  const availableReviewModels =
    rawOmni && typeof rawOmni === "object" && Array.isArray((rawOmni as { availableReviewModels?: string[] }).availableReviewModels)
      ? ((rawOmni as { availableReviewModels: string[] }).availableReviewModels)
      : [];
  const reviewComboTargets =
    rawOmni && typeof rawOmni === "object" && Array.isArray((rawOmni as { reviewComboTargets?: string[] }).reviewComboTargets)
      ? ((rawOmni as { reviewComboTargets: string[] }).reviewComboTargets)
      : [];
  const resolvedTargets =
    reviewComboTargets.length > 0
      ? reviewComboTargets
      : selectReviewComboTargets(availableReviewModels, settings.review.reviewerModel, 3);
  const reviewComboReady = omniOnline && comboNames.includes(settings.review.model);
  const brainReview = !settings.review.enabled
    ? {
        enabled: false,
        connected: chatgptConnected,
        connectionName: chatgptConnectionName,
        comboReady: reviewComboReady,
        model: settings.review.model,
        reviewerModel: settings.review.reviewerModel,
        availableReviewModels,
        resolvedTargets,
        routingState: "DISABLED" as const,
      }
    : reviewComboReady
      ? {
          enabled: true,
          connected: chatgptConnected,
          connectionName: chatgptConnectionName,
          comboReady: true,
          model: settings.review.model,
          reviewerModel: settings.review.reviewerModel,
          availableReviewModels,
          resolvedTargets,
          routingState: "READY" as const,
        }
      : {
          enabled: true,
          connected: chatgptConnected,
          connectionName: chatgptConnectionName,
          comboReady: false,
          model: settings.review.model,
          reviewerModel: settings.review.reviewerModel,
          availableReviewModels,
          resolvedTargets,
          routingState: "UNAVAILABLE" as const,
        };

  const quotas = extractProviderQuotas({
    geminiOnline: gemOnline,
    geminiTelemetry: gemBundle.telemetry,
    geminiCookieCount: gemBundle.cookieCount,
    geminiModelCount: gemBundle.models.length,
    codexConnection:
      rawOmni && typeof rawOmni === "object"
        ? ((rawOmni as { codexConnection?: { isActive?: boolean; testStatus?: string | null; name?: string | null } | null }).codexConnection ?? null)
        : null,
    usageByProvider:
      rawOmni && typeof rawOmni === "object"
        ? ((rawOmni as { usageByProvider?: Record<string, { requests?: number; promptTokens?: number; completionTokens?: number; cachedInputTokens?: number; cost?: number }> | null }).usageByProvider ?? null)
        : null,
  });

  return {
    omniroute: { online: omniOnline, port: OMNIROUTE_PORT },
    geminiWeb: {
      online: gemOnline,
      port: GEMINI_WEB_PORT,
      cookieCount: gemBundle.cookieCount,
      modelCount: gemBundle.models.length,
      disabled: false,
    },
    settings,
    enabledProviders,
    brainReview,
    quotas,
    mcpBridgeReady: existsSync(MCP_BRIDGE_PATH),
    brainComboModels: lastComboModels,
    lastSyncMessage,
    telemetry: {
      geminiWeb: gemBundle.telemetry,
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

const UPDATE_CHECK_CACHE_TTL_MS = 60_000;
let updateCheckCache: { data: UpdateCheckResult; expiresAt: number } | null = null;
let updateCheckInFlight: Promise<UpdateCheckResult> | null = null;
let updateInFlight = false;

async function getCachedUpdateCheck(fresh: boolean): Promise<UpdateCheckResult & { cached: boolean }> {
  const now = Date.now();
  if (!fresh && updateCheckCache && updateCheckCache.expiresAt > now) {
    return { ...updateCheckCache.data, cached: true };
  }
  if (!fresh && updateCheckInFlight) {
    const data = await updateCheckInFlight;
    return { ...data, cached: true };
  }

  const run = Promise.resolve()
    .then(() => checkForUpdates(WORKSPACE_ROOT))
    .then((result) => {
      updateCheckCache = { data: result, expiresAt: Date.now() + UPDATE_CHECK_CACHE_TTL_MS };
      return result;
    });

  updateCheckInFlight = run;
  try {
    const data = await run;
    return { ...data, cached: false };
  } finally {
    if (updateCheckInFlight === run) updateCheckInFlight = null;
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

let chatgptCallbackServer: ReturnType<typeof Bun.serve> | null = null;

function startChatgptCallbackServer(opts: {
  redirectUri: string;
  codeVerifier: string;
  expectedState?: string;
}) {
  if (chatgptCallbackServer) {
    try { chatgptCallbackServer.stop(true); } catch { /* ignore */ }
    chatgptCallbackServer = null;
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 1455,
    async fetch(req) {
      const cbUrl = new URL(req.url);
      if (cbUrl.pathname !== "/auth/callback") {
        return new Response("Not Found", { status: 404 });
      }
      const errParam = cbUrl.searchParams.get("error") || cbUrl.searchParams.get("error_description");
      const code = cbUrl.searchParams.get("code") || "";
      const state = cbUrl.searchParams.get("state") || opts.expectedState || "";
      if (errParam || !code) {
        setTimeout(() => { try { server.stop(true); } catch {} }, 500);
        return new Response(
          `<html><body style="font-family:sans-serif;background:#0d1117;color:#f85149;padding:32px"><h2>ChatGPT OAuth Failed</h2><p>${errParam || "Missing authorization code."}</p></body></html>`,
          { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } }
        );
      }
      try {
        const cookie = await loginOmniroute();
        if (!cookie) throw new Error("OmniRoute auth failed");
        const exRes = await fetch(`http://127.0.0.1:${OMNIROUTE_PORT}/api/oauth/codex/exchange`, {
          method: "POST",
          headers: { "Content-Type": "application/json", cookie },
          body: JSON.stringify({
            code,
            redirectUri: opts.redirectUri,
            codeVerifier: opts.codeVerifier,
            ...(state ? { state } : {}),
          }),
          signal: AbortSignal.timeout(10000),
        });
        const exText = await exRes.text();
        if (!exRes.ok) {
          throw new Error(`HTTP ${exRes.status}: ${exText.slice(0, 200)}`);
        }
        await syncBrainCombo();
        statusCache = null;
        setTimeout(() => { try { server.stop(true); } catch {} }, 500);
        return new Response(
          `<html><body style="font-family:sans-serif;background:#0d1117;color:#3fb950;padding:32px"><h2>ChatGPT Connected!</h2><p>OAuth token saved to OmniRoute and <code>brain-review</code> synced. You can close this tab and return to <a href="http://127.0.0.1:${CONTROL_PORT}" style="color:#58a6ff">Control Panel</a>.</p></body></html>`,
          { headers: { "Content-Type": "text/html; charset=utf-8" } }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setTimeout(() => { try { server.stop(true); } catch {} }, 500);
        return new Response(
          `<html><body style="font-family:sans-serif;background:#0d1117;color:#f85149;padding:32px"><h2>ChatGPT OAuth Exchange Failed</h2><pre>${msg}</pre></body></html>`,
          { status: 500, headers: { "Content-Type": "text/html; charset=utf-8" } }
        );
      }
    },
  });
  chatgptCallbackServer = server;
  setTimeout(() => {
    if (chatgptCallbackServer === server) {
      try { server.stop(true); } catch {}
      chatgptCallbackServer = null;
    }
  }, 5 * 60_000);
}

    if (req.method === "POST" && url.pathname === "/api/login/chatgpt/open") {
      try {
        const cookie = await loginOmniroute();
        if (!cookie) {
          return Response.json({ ok: false, error: "OmniRoute is offline or authentication failed." }, { status: 503 });
        }
        const redirectUri = "http://localhost:1455/auth/callback";
        const authRes = await fetch(
          `http://127.0.0.1:${OMNIROUTE_PORT}/api/oauth/codex/authorize?redirect_uri=${encodeURIComponent(redirectUri)}`,
          { headers: { cookie }, signal: AbortSignal.timeout(5000) }
        );
        if (!authRes.ok) {
          return Response.json({ ok: false, error: `OmniRoute OAuth authorize failed (HTTP ${authRes.status})` }, { status: 502 });
        }
        const authData = (await authRes.json()) as { authUrl?: string; codeVerifier?: string; state?: string };
        if (!authData.authUrl || !authData.codeVerifier) {
          return Response.json({ ok: false, error: "OmniRoute did not return authUrl/codeVerifier." }, { status: 502 });
        }
        try {
          startChatgptCallbackServer({
            redirectUri,
            codeVerifier: authData.codeVerifier,
            expectedState: authData.state,
          });
        } catch (cbErr) {
          console.warn(
            "[control-panel] ChatGPT OAuth callback listener on 1455 could not bind:",
            cbErr instanceof Error ? cbErr.message : String(cbErr),
          );
        }
        return Response.json({
          ok: true,
          authUrl: authData.authUrl,
          message: "ChatGPT OAuth tab opened. Complete sign-in and this dashboard will sync automatically.",
        });
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
      }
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
        const restartRequired = computeSettingsRestartRequired();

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
      statusCache = null;
      return Response.json(
        { ...result, ...(result.ok ? {} : { error: result.message }) },
        { status: result.ok ? 200 : 400 }
      );
    }

    if (req.method === "POST" && url.pathname === "/api/fix-all") {
      const settings = loadBrainSettings(WORKSPACE_ROOT);
      const enabled = resolveEnabledProviders(settings);
      await ensureOmnirouteRunning();
      if (enabled.geminiWeb) {
        await ensureGeminiWebRunning();
      }
      await ensureMcpBridgeKey();
      const result = await syncBrainCombo();
      statusCache = null;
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

    if (req.method === "GET" && url.pathname === "/api/update/check") {
      try {
        const fresh = url.searchParams.get("fresh") === "1";
        return Response.json(await getCachedUpdateCheck(fresh), { status: 200 });
      } catch (err) {
        return Response.json(
          {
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
            cached: false,
          },
          { status: 200 }
        );
      }
    }

    if (req.method === "POST" && url.pathname === "/api/update/apply") {
      if (updateInFlight) {
        return Response.json({ ok: false, reason: "update_in_progress" }, { status: 409 });
      }
      updateInFlight = true;
      try {
        const check = await Promise.resolve().then(() => checkForUpdates(WORKSPACE_ROOT));
        if (check.dirty || !check.canAutoUpdate) {
          return Response.json(
            {
              ok: false,
              reason: check.reason || "cannot_auto_update",
              dirty: check.dirty,
            },
            { status: 409 }
          );
        }
        const result = applyUpdate(WORKSPACE_ROOT);
        updateCheckCache = null;
        return Response.json(
          {
            ...result,
            restartRequired: result.updated ? true : Boolean(result.restartRequired),
          },
          { status: result.ok ? 200 : 500 }
        );
      } catch (err) {
        updateCheckCache = null;
        return Response.json(
          {
            ok: false,
            updated: false,
            restartRequired: false,
            reason: "unexpected_error",
            message: err instanceof Error ? err.message : String(err),
          },
          { status: 500 }
        );
      } finally {
        updateInFlight = false;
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
