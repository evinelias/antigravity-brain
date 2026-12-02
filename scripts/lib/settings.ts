import fs from "node:fs";
import path from "node:path";
import { MAX_CUSTOM_REDACTION_PATTERNS, MAX_REDACTION_PATTERN_LENGTH } from "./redaction";

export type ProviderMode = "web-only";
export type ProviderTargetId = "gemini-web";
export type LimitValue = number | "unlimited";

export interface BrainSettings {
  providerMode: ProviderMode;
  routing: {
    thinkPrimary: ProviderTargetId;
    codePrimary: ProviderTargetId;
    webModel: string;
    webThinkModel: string;
    webCodeModel: string;
  };
  execution: {
    maxRepairAttempts: LimitValue;
    runnerMaxTurns: LimitValue;
    requestTimeoutSec: number;
    mcpProgressHeartbeatMs: number;
  };
  workflow: {
    autoPushOnPhaseComplete: boolean;
    maxRepairDurationSec: number;
  };
  security: {
    allowedWorkspaces: string[];
    redactionPatterns: string[];
    requireVerifyProfile: boolean;
    verifyProfiles: Record<string, string>;
  };
  review: {
    enabled: boolean;
    model: string;
    reviewerModel: string;
    maxDiffChars: number;
    timeoutSec: number;
  };
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Record<string, unknown> ? DeepPartial<T[K]> : T[K];
};

export const DEFAULT_BRAIN_SETTINGS: BrainSettings = {
  providerMode: "web-only",
  routing: {
    thinkPrimary: "gemini-web",
    codePrimary: "gemini-web",
    webModel: "gemini-4-neon-thinking",
    webThinkModel: "gemini-4-neon-thinking",
    webCodeModel: "gemini-4-hydrogen",
  },
  execution: {
    maxRepairAttempts: 2,
    runnerMaxTurns: 10,
    requestTimeoutSec: 300,
    mcpProgressHeartbeatMs: 5000,
  },
  workflow: {
    autoPushOnPhaseComplete: false,
    maxRepairDurationSec: 600,
  },
  security: {
    allowedWorkspaces: [],
    redactionPatterns: [],
    requireVerifyProfile: false,
    verifyProfiles: {},
  },
  review: {
    enabled: false,
    model: "brain-review",
    reviewerModel: "auto",
    maxDiffChars: 24000,
    timeoutSec: 180,
  },
};

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dir, "..", "..");

export const MAX_VERIFY_PROFILES = 32;
export const MAX_VERIFY_PROFILE_CMD_LENGTH = 512;
export const VERIFY_PROFILE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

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

function normalizeProviderMode(_val: unknown): ProviderMode {
  return "web-only";
}

function normalizeTargetId(_val: unknown, fallback: ProviderTargetId): ProviderTargetId {
  return fallback;
}

function normalizeModelName(val: unknown, fallback: string): string {
  if (typeof val === "string" && val.trim().length > 0) {
    return val.trim();
  }
  return fallback;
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

  const redactionPatterns = Array.isArray(rawSecurity.redactionPatterns)
    ? Array.from(
        new Set(
          rawSecurity.redactionPatterns
            .filter((x): x is string => typeof x === "string")
            .map((x) => x.trim())
            .filter((x) => {
              if (x.length === 0 || x.length > MAX_REDACTION_PATTERN_LENGTH) {
                return false;
              }
              try {
                new RegExp(x);
                return true;
              } catch {
                return false;
              }
            })
        )
      ).slice(0, MAX_CUSTOM_REDACTION_PATTERNS)
    : [...DEFAULT_BRAIN_SETTINGS.security.redactionPatterns];

  const requireVerifyProfile =
    typeof rawSecurity.requireVerifyProfile === "boolean"
      ? rawSecurity.requireVerifyProfile
      : DEFAULT_BRAIN_SETTINGS.security.requireVerifyProfile;

  const verifyProfiles: Record<string, string> = {};
  if (
    rawSecurity.verifyProfiles &&
    typeof rawSecurity.verifyProfiles === "object" &&
    !Array.isArray(rawSecurity.verifyProfiles)
  ) {
    let profileCount = 0;
    for (const [rawKey, rawVal] of Object.entries(
      rawSecurity.verifyProfiles as Record<string, unknown>
    )) {
      if (profileCount >= MAX_VERIFY_PROFILES) break;
      if (
        rawKey === "__proto__" ||
        rawKey === "constructor" ||
        rawKey === "prototype" ||
        !VERIFY_PROFILE_NAME_REGEX.test(rawKey)
      ) {
        continue;
      }
      if (typeof rawVal !== "string") continue;
      const trimmedCmd = rawVal.trim();
      if (
        trimmedCmd.length === 0 ||
        trimmedCmd.length > MAX_VERIFY_PROFILE_CMD_LENGTH ||
        trimmedCmd.includes("\0") ||
        /[\r\n]/.test(trimmedCmd)
      ) {
        continue;
      }
      verifyProfiles[rawKey] = trimmedCmd;
      profileCount += 1;
    }
  }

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
      maxRepairDurationSec: clampInt(
        rawWorkflow.maxRepairDurationSec,
        30,
        3600,
        DEFAULT_BRAIN_SETTINGS.workflow.maxRepairDurationSec
      ),
    },
    security: {
      allowedWorkspaces,
      redactionPatterns,
      requireVerifyProfile,
      verifyProfiles,
    },
    review: {
      enabled:
        typeof (raw.review as Record<string, unknown> | undefined)?.enabled === "boolean"
          ? ((raw.review as Record<string, unknown>).enabled as boolean)
          : DEFAULT_BRAIN_SETTINGS.review.enabled,
      model: normalizeModelName(
        (raw.review as Record<string, unknown> | undefined)?.model,
        DEFAULT_BRAIN_SETTINGS.review.model
      ),
      reviewerModel: (() => {
        const rawVal = (raw.review as Record<string, unknown> | undefined)?.reviewerModel;
        if (typeof rawVal === "string" && rawVal.trim().length > 0) {
          return rawVal.trim().slice(0, 120);
        }
        return DEFAULT_BRAIN_SETTINGS.review.reviewerModel;
      })(),
      maxDiffChars: clampInt(
        (raw.review as Record<string, unknown> | undefined)?.maxDiffChars,
        4000,
        120000,
        DEFAULT_BRAIN_SETTINGS.review.maxDiffChars
      ),
      timeoutSec: clampInt(
        (raw.review as Record<string, unknown> | undefined)?.timeoutSec,
        30,
        600,
        DEFAULT_BRAIN_SETTINGS.review.timeoutSec
      ),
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
    review: { ...current.review, ...(patch.review ?? {}) },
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

export function resolveEnabledProviders(_settings: BrainSettings): { geminiWeb: boolean } {
  return { geminiWeb: true };
}

export function resolveComboTargets(settings: BrainSettings): {
  "brain-think": string[];
  "brain-code": string[];
  "brain-combo": string[];
} {
  const { webModel, webThinkModel, webCodeModel } = settings.routing;
  const thinkWeb = webThinkModel || webModel;
  const codeWeb = webCodeModel || thinkWeb;
  const webCodeChain = codeWeb === thinkWeb ? [codeWeb] : [codeWeb, thinkWeb];
  return {
    "brain-think": [thinkWeb],
    "brain-code": webCodeChain,
    "brain-combo": [thinkWeb],
  };
}
