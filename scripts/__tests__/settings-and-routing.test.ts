import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { shouldTripRepairCircuitBreaker } from "../brain-mcp.ts";
import { computeSettingsRestartRequired } from "../control-panel.ts";
import {
  DEFAULT_BRAIN_SETTINGS,
  loadBrainSettings,
  normalizeBrainSettings,
  resolveComboTargets,
  resolveEnabledProviders,
  saveBrainSettings,
} from "../lib/settings.ts";

describe("settings persistence, validation, and reset", () => {
  test("loads defaults when missing and saves/reloads partial updates preserving other fields", () => {
    const repoDir = path.resolve(".tmp-runtime", `test-settings-adv-${Date.now()}`);
    try {
      const initial = loadBrainSettings(repoDir);
      expect(initial).toEqual(DEFAULT_BRAIN_SETTINGS);

      const updated = saveBrainSettings(
        {
          providerMode: "web-only",
          execution: { maxRepairAttempts: "unlimited" },
        },
        repoDir
      );
      expect(updated.providerMode).toBe("web-only");
      expect(updated.execution.maxRepairAttempts).toBe("unlimited");
      expect(updated.execution.runnerMaxTurns).toBe(DEFAULT_BRAIN_SETTINGS.execution.runnerMaxTurns);
      expect(updated.routing).toEqual(DEFAULT_BRAIN_SETTINGS.routing);

      const reloaded = loadBrainSettings(repoDir);
      expect(reloaded).toEqual(updated);

      const reset = saveBrainSettings(DEFAULT_BRAIN_SETTINGS, repoDir);
      expect(reset).toEqual(DEFAULT_BRAIN_SETTINGS);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test("sanitizes invalid providerMode, out-of-range timeouts, and invalid limit strings", () => {
    const sanitized = normalizeBrainSettings({
      providerMode: "bogus-mode",
      routing: { thinkPrimary: "invalid", webModel: "   ", aistudioModel: "custom-model" },
      execution: {
        maxRepairAttempts: -3,
        runnerMaxTurns: 0,
        requestTimeoutSec: 5,
        aistudioFirstEventTimeoutSec: 9999,
        mcpProgressHeartbeatMs: 999999,
      },
    });
    expect(sanitized.providerMode).toBe("web-only");
    expect(sanitized.routing.thinkPrimary).toBe("gemini-web");
    expect(sanitized.routing.webModel).toBe(DEFAULT_BRAIN_SETTINGS.routing.webModel);
    expect(sanitized.routing.aistudioModel).toBe("custom-model");
    expect(sanitized.execution.maxRepairAttempts).toBe(DEFAULT_BRAIN_SETTINGS.execution.maxRepairAttempts);
    expect(sanitized.execution.runnerMaxTurns).toBe(DEFAULT_BRAIN_SETTINGS.execution.runnerMaxTurns);
    expect(sanitized.execution.requestTimeoutSec).toBe(30);
    expect(sanitized.execution.aistudioFirstEventTimeoutSec).toBe(180);
    expect(sanitized.execution.mcpProgressHeartbeatMs).toBe(30000);
  });
});

describe("provider-mode routing, restart detection, and circuit breaker", () => {
  test("computes enabledProviders and combo targets across all three modes", () => {
    for (const mode of ["dual", "web-only", "aistudio-only"] as const) {
      const s = normalizeBrainSettings({ providerMode: mode });
      const ep = resolveEnabledProviders(s);
      const combos = resolveComboTargets(s);
      if (mode === "dual") {
        expect(ep).toEqual({ geminiWeb: true, aistudio: true });
        expect(combos["brain-think"]).toHaveLength(2);
        expect(combos["brain-code"]).toHaveLength(2);
      } else if (mode === "web-only") {
        expect(ep).toEqual({ geminiWeb: true, aistudio: false });
        expect(combos["brain-think"]).toEqual([s.routing.webThinkModel]);
        expect(combos["brain-code"]).toEqual([s.routing.webCodeModel, s.routing.webThinkModel]);
      } else {
        expect(ep).toEqual({ geminiWeb: false, aistudio: true });
        expect(combos["brain-think"]).toEqual([s.routing.aistudioModel]);
        expect(combos["brain-code"]).toEqual([s.routing.aistudioModel]);
      }
    }
  });

  test("computeSettingsRestartRequired only flags aistudio2api when FIRST_EVENT_TIMEOUT changes while online", () => {
    const prev = normalizeBrainSettings({});
    const sameTimeout = normalizeBrainSettings({ providerMode: "web-only", execution: { maxRepairAttempts: "unlimited" } });
    expect(computeSettingsRestartRequired(prev, sameTimeout, true)).toEqual([]);

    const changedTimeout = normalizeBrainSettings({ execution: { aistudioFirstEventTimeoutSec: 30 } });
    expect(computeSettingsRestartRequired(prev, changedTimeout, false)).toEqual([]);
    expect(computeSettingsRestartRequired(prev, changedTimeout, true)).toEqual(["aistudio2api"]);
  });

  test("shouldTripRepairCircuitBreaker halts unlimited repair loops on zero applied changes", () => {
    expect(shouldTripRepairCircuitBreaker(0)).toBe(true);
    expect(shouldTripRepairCircuitBreaker(-1)).toBe(true);
    expect(shouldTripRepairCircuitBreaker(1)).toBe(false);
  });
});
