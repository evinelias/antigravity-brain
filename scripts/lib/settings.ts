import fs from "node:fs";
import path from "node:path";

export type ProviderMode = "dual" | "web-only" | "aistudio-only";
export type ProviderTargetId = "gemini-web" | "aistudio";
export type LimitValue = number | "unlimited";
export type ToolCallingMode = "legacy" | "auto" | "native";
export type ToolCallingReasoningEffort = "low" | "medium" | "high";

export interface BrainSettings {
  providerMode: ProviderMode;
  routing: {
    thinkPrimary: ProviderTargetId;
    codePrimary: ProviderTargetId;
    webModel: string;
    webThinkModel: string;
    webCodeModel: string;
    aistudioModel: string;
  };
  execution: {
    maxRepairAttempts: LimitValue;
    runnerMaxTurns: LimitValue;
    requestTimeoutSec: number;
    aistudioFirstEventTimeoutSec: number;
    mcpProgressHeartbeatMs: number;
  };
  workflow: {
    autoPushOnPhaseComplete: boolean;
    toolCallingMode: ToolCallingMode;
    maxToolSteps: number;
    maxToolCalls: number;
    maxToolCallsPerRound: number;
    toolCallingReasoningEffort: ToolCallingReasoningEffort;
  };
  security: {
    allowedWorkspaces: string[];
    verificationProfiles: Record<string, string[]>;
  };
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Record<string, unknown> ? DeepPartial<T[K]> : T[K];
};

export const DEFAULT_VERIFICATION_PROFILES: Record<string, string[]> = {
  tests: ["bun", "run", "test"],
  typecheck: [
    "bun",
    "build",
    "--no-bundle",
    "--target=bun",
    "scripts/brain-mcp.ts",
    "scripts/brain-runner.ts",
    "scripts/control-panel.ts",
    "scripts/lib/tool-executor.ts",
    "--outdir",
    "./.tmp-runtime/typecheck-build",
  ],
  build: ["bun", "run", "test"],
};

export const DEFAULT_BRAIN_SETTINGS: BrainSettings = {
  providerMode: "web-only",
  routing: {
    thinkPrimary: "gemini-web",
    codePrimary: "aistudio",
    webModel: "gemini-4-neon-thinking",
    webThinkModel: "gemini-4-neon-thinking",
    webCodeModel: "gemini-4-hydrogen",
    aistudioModel: "gemini-4-hydrogen",
  },
  execution: {
    maxRepairAttempts: 2,
    runnerMaxTurns: 10,
    requestTimeoutSec: 300,
    aistudioFirstEventTimeoutSec: 60,
    mcpProgressHeartbeatMs: 5000,
  },
  workflow: {
    autoPushOnPhaseComplete: true,
    toolCallingMode: "legacy",
    maxToolSteps: 16,
    maxToolCalls: 24,
    maxToolCallsPerRound: 8,
    toolCallingReasoningEffort: "medium",
  },
  security: {
    allowedWorkspaces: [],
    verificationProfiles: {
      tests: [...DEFAULT_VERIFICATION_PROFILES.tests],
      typecheck: [...DEFAULT_VERIFICATION_PROFILES.typecheck],
      build: [...DEFAULT_VERIFICATION_PROFILES.build],
    },
  },
};

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val === "number" && Number.isFinite(val)) {
    return Math.min(max, Math.max(min, Math.floor(val)));
  }
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val.trim());
    if (Number.isFinite(parsed)) {
      return Math.min(max, Math.max(min, Math.floor(parsed)));
    }
  }
  return fallback;
}

export function normalizeLimitValue(val: unknown, min: number, fallback: LimitValue): LimitValue {
  if (val === "unlimited") return "unlimited";
  if (typeof val === "string") {
    const trimmed = val.trim().toLowerCase();
    if (trimmed === "unlimited") return "unlimited";
    if (trimmed !== "") {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= min) {
        return Math.floor(parsed);
      }
    }
    return fallback;
  }
  if (typeof val === "number" && Number.isFinite(val) && val >= min) {
    return Math.floor(val);
  }
  return fallback;
}

function normalizeProviderMode(val: unknown): ProviderMode {
  if (val === "web-only" || val === "aistudio-only" || val === "dual") {
    return val;
  }
  return DEFAULT_BRAIN_SETTINGS.providerMode;
}

function normalizeTargetId(val: unknown, fallback: ProviderTargetId): ProviderTargetId {
  if (val === "gemini-web" || val === "aistudio") {
    return val;
  }
  return fallback;
}

function normalizeModelName(val: unknown, fallback: string): string {
  if (typeof val === "string" && val.trim().length > 0) {
    return val.trim();
  }
  return fallback;
}

const DISALLOWED_SHELL_META_RE = /[;&|<>`\r\n\0]|\$\(/;
const VALID_PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

function cloneDefaultVerificationProfiles(): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(DEFAULT_VERIFICATION_PROFILES)) {
    out[k] = [...v];
  }
  return out;
}

export function sanitizeVerificationProfiles(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return cloneDefaultVerificationProfiles();
  }
  const sanitized: Record<string, string[]> = {};
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!VALID_PROFILE_NAME_RE.test(key) || key.toLowerCase() === "default") {
      continue;
    }
    if (!Array.isArray(rawVal) || rawVal.length === 0) {
      continue;
    }
    const argv: string[] = [];
    let valid = true;
    for (const item of rawVal) {
      if (typeof item !== "string") {
        valid = false;
        break;
      }
      const trimmed = item.trim();
      if (!trimmed || DISALLOWED_SHELL_META_RE.test(trimmed)) {
        valid = false;
        break;
      }
      argv.push(trimmed);
    }
    if (valid && argv.length > 0) {
      sanitized[key] = argv;
    }
  }
  return Object.keys(sanitized).length > 0 ? sanitized : cloneDefaultVerificationProfiles();
}

export function normalizeBrainSettings(input: unknown): BrainSettings {
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const rawRouting = (raw.routing && typeof raw.routing === "object" ? raw.routing : {}) as Record<string, unknown>;
  const rawExec = (raw.execution && typeof raw.execution === "object" ? raw.execution : {}) as Record<string, unknown>;
  const rawWorkflow = (raw.workflow && typeof raw.workflow === "object" ? raw.workflow : {}) as Record<string, unknown>;
  const rawSecurity = (raw.security && typeof raw.security === "object" ? raw.security : {}) as Record<string, unknown>;
  const allowedWorkspaces = Array.isArray(rawSecurity.allowedWorkspaces)
    ? Array.from(
        new Set(
          rawSecurity.allowedWorkspaces
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim())
            .filter((x) => x.length > 0)
        )
      )
    : [...DEFAULT_BRAIN_SETTINGS.security.allowedWorkspaces];
  const verificationProfiles = sanitizeVerificationProfiles(rawSecurity.verificationProfiles);

  const normalizedWebModel = normalizeModelName(rawRouting.webModel, DEFAULT_BRAIN_SETTINGS.routing.webModel);
  const normalizedWebThinkModel = normalizeModelName(
    rawRouting.webThinkModel,
    rawRouting.webModel !== undefined ? normalizedWebModel : DEFAULT_BRAIN_SETTINGS.routing.webThinkModel
  );
  const normalizedWebCodeModel = normalizeModelName(
    rawRouting.webCodeModel,
    DEFAULT_BRAIN_SETTINGS.routing.webCodeModel
  );

  return {
    providerMode: normalizeProviderMode(raw.providerMode),
    routing: {
      thinkPrimary: normalizeTargetId(rawRouting.thinkPrimary, DEFAULT_BRAIN_SETTINGS.routing.thinkPrimary),
      codePrimary: normalizeTargetId(rawRouting.codePrimary, DEFAULT_BRAIN_SETTINGS.routing.codePrimary),
      webModel: normalizedWebThinkModel,
      webThinkModel: normalizedWebThinkModel,
      webCodeModel: normalizedWebCodeModel,
      aistudioModel: normalizeModelName(rawRouting.aistudioModel, DEFAULT_BRAIN_SETTINGS.routing.aistudioModel),
    },
    execution: {
      maxRepairAttempts: normalizeLimitValue(
        rawExec.maxRepairAttempts,
        0,
        DEFAULT_BRAIN_SETTINGS.execution.maxRepairAttempts
      ),
      runnerMaxTurns: normalizeLimitValue(
        rawExec.runnerMaxTurns,
        1,
        DEFAULT_BRAIN_SETTINGS.execution.runnerMaxTurns
      ),
      requestTimeoutSec: clampInt(
        rawExec.requestTimeoutSec,
        30,
        1800,
        DEFAULT_BRAIN_SETTINGS.execution.requestTimeoutSec
      ),
      aistudioFirstEventTimeoutSec: clampInt(
        rawExec.aistudioFirstEventTimeoutSec,
        5,
        180,
        DEFAULT_BRAIN_SETTINGS.execution.aistudioFirstEventTimeoutSec
      ),
      mcpProgressHeartbeatMs: clampInt(
        rawExec.mcpProgressHeartbeatMs,
        1000,
        30000,
        DEFAULT_BRAIN_SETTINGS.execution.mcpProgressHeartbeatMs
      ),
    },
    workflow: {
      autoPushOnPhaseComplete:
        typeof rawWorkflow.autoPushOnPhaseComplete === "boolean"
          ? rawWorkflow.autoPushOnPhaseComplete
          : DEFAULT_BRAIN_SETTINGS.workflow.autoPushOnPhaseComplete,
      toolCallingMode:
        rawWorkflow.toolCallingMode === "auto" ||
        rawWorkflow.toolCallingMode === "native" ||
        rawWorkflow.toolCallingMode === "legacy"
          ? rawWorkflow.toolCallingMode
          : DEFAULT_BRAIN_SETTINGS.workflow.toolCallingMode,
      maxToolSteps: clampInt(
        rawWorkflow.maxToolSteps,
        1,
        50,
        DEFAULT_BRAIN_SETTINGS.workflow.maxToolSteps
      ),
      maxToolCalls: clampInt(
        rawWorkflow.maxToolCalls,
        1,
        200,
        DEFAULT_BRAIN_SETTINGS.workflow.maxToolCalls
      ),
      maxToolCallsPerRound: clampInt(
        rawWorkflow.maxToolCallsPerRound,
        1,
        32,
        DEFAULT_BRAIN_SETTINGS.workflow.maxToolCallsPerRound
      ),
      toolCallingReasoningEffort:
        rawWorkflow.toolCallingReasoningEffort === "low" ||
        rawWorkflow.toolCallingReasoningEffort === "medium" ||
        rawWorkflow.toolCallingReasoningEffort === "high"
          ? rawWorkflow.toolCallingReasoningEffort
          : DEFAULT_BRAIN_SETTINGS.workflow.toolCallingReasoningEffort,
    },
    security: {
      allowedWorkspaces,
      verificationProfiles,
    },
  };
}

export function getBrainSettingsPath(repoRoot: string = DEFAULT_REPO_ROOT): string {
  return path.join(repoRoot, ".omniroute-data", "brain-settings.json");
}

export function loadBrainSettings(repoRoot: string = DEFAULT_REPO_ROOT): BrainSettings {
  const settingsPath = getBrainSettingsPath(repoRoot);
  try {
    if (!fs.existsSync(settingsPath)) {
      return normalizeBrainSettings({});
    }
    const raw = fs.readFileSync(settingsPath, "utf8");
    return normalizeBrainSettings(JSON.parse(raw));
  } catch {
    return normalizeBrainSettings({});
  }
}

export function saveBrainSettings(
  patch: DeepPartial<BrainSettings>,
  repoRoot: string = DEFAULT_REPO_ROOT
): BrainSettings {
  const current = loadBrainSettings(repoRoot);
  const mergedInput = {
    providerMode: patch.providerMode ?? current.providerMode,
    routing: { ...current.routing, ...(patch.routing ?? {}) },
    execution: { ...current.execution, ...(patch.execution ?? {}) },
    workflow: { ...current.workflow, ...(patch.workflow ?? {}) },
    security: { ...current.security, ...(patch.security ?? {}) },
  };
  const normalized = normalizeBrainSettings(mergedInput);

  const settingsPath = getBrainSettingsPath(repoRoot);
  const dir = path.dirname(settingsPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `brain-settings.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(normalized, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, settingsPath);
  } finally {
    if (fs.existsSync(tmpPath)) {
      fs.rmSync(tmpPath, { force: true });
    }
  }
  return normalized;
}

export function resolveEnabledProviders(settings: BrainSettings): { geminiWeb: boolean; aistudio: boolean } {
  if (settings.providerMode === "web-only") {
    return { geminiWeb: true, aistudio: false };
  }
  if (settings.providerMode === "aistudio-only") {
    return { geminiWeb: false, aistudio: true };
  }
  return { geminiWeb: true, aistudio: true };
}

export function resolveComboTargets(settings: BrainSettings): {
  "brain-think": string[];
  "brain-code": string[];
  "brain-combo": string[];
} {
  const { webModel, webThinkModel, webCodeModel, aistudioModel, thinkPrimary, codePrimary } = settings.routing;
  const thinkWeb = webThinkModel || webModel;
  const codeWeb = webCodeModel || thinkWeb;
  if (settings.providerMode === "web-only") {
    const webCodeChain = codeWeb === thinkWeb ? [codeWeb] : [codeWeb, thinkWeb];
    return {
      "brain-think": [thinkWeb],
      "brain-code": webCodeChain,
      "brain-combo": [thinkWeb],
    };
  }
  if (settings.providerMode === "aistudio-only") {
    return {
      "brain-think": [aistudioModel],
      "brain-code": [aistudioModel],
      "brain-combo": [aistudioModel],
    };
  }
  const thinkOrder = thinkPrimary === "aistudio" ? [aistudioModel, thinkWeb] : [thinkWeb, aistudioModel];
  const codeOrder = codePrimary === "gemini-web" ? [codeWeb, aistudioModel] : [aistudioModel, codeWeb];
  return {
    "brain-think": thinkOrder,
    "brain-code": codeOrder,
    "brain-combo": [...thinkOrder],
  };
}
