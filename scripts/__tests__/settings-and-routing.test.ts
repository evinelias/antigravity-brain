import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { shouldTripRepairCircuitBreaker } from "../brain-mcp.ts";
import { redactSensitiveOutput } from "../lib/redaction.ts";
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
      routing: { thinkPrimary: "invalid", webModel: "   ", webCodeModel: "gemini-4-hydrogen" },
      execution: {
        maxRepairAttempts: -3,
        runnerMaxTurns: 0,
        requestTimeoutSec: 5,
        mcpProgressHeartbeatMs: 999999,
      },
    });
    expect(sanitized.providerMode).toBe("web-only");
    expect(sanitized.routing.thinkPrimary).toBe("gemini-web");
    expect(sanitized.routing.webModel).toBe(DEFAULT_BRAIN_SETTINGS.routing.webModel);
    expect(sanitized.routing.webCodeModel).toBe("gemini-4-hydrogen");
    expect(sanitized.execution.maxRepairAttempts).toBe(DEFAULT_BRAIN_SETTINGS.execution.maxRepairAttempts);
    expect(sanitized.execution.runnerMaxTurns).toBe(DEFAULT_BRAIN_SETTINGS.execution.runnerMaxTurns);
    expect(sanitized.execution.requestTimeoutSec).toBe(30);
    expect(sanitized.execution.mcpProgressHeartbeatMs).toBe(30000);
  });
});

describe("web-only routing, restart detection, and circuit breaker", () => {
  test("computes enabledProviders and combo targets in web-only mode", () => {
    const s = normalizeBrainSettings({ providerMode: "web-only" });
    const ep = resolveEnabledProviders(s);
    const combos = resolveComboTargets(s);
    expect(ep).toEqual({ geminiWeb: true });
    expect(combos["brain-think"]).toEqual([s.routing.webThinkModel]);
    expect(combos["brain-code"]).toEqual([s.routing.webCodeModel, s.routing.webThinkModel]);
  });

  test("computeSettingsRestartRequired returns empty list in web-only mode", () => {
    expect(computeSettingsRestartRequired()).toEqual([]);
  });

  test("shouldTripRepairCircuitBreaker halts unlimited repair loops on zero applied changes", () => {
    expect(shouldTripRepairCircuitBreaker(0)).toBe(true);
    expect(shouldTripRepairCircuitBreaker(-1)).toBe(true);
    expect(shouldTripRepairCircuitBreaker(1)).toBe(false);
  });

  test("Phase 32: normalizeBrainSettings ignores legacy Brain 2.0 keys cleanly", () => {
    const loaded = normalizeBrainSettings({
      providerMode: "web-only",
      workflow: {
        autoPushOnPhaseComplete: false,
        toolCallingMode: "auto",
        maxToolSteps: 20,
        maxToolCalls: 40,
      },
      security: {
        allowedWorkspaces: ["C:/repo"],
        verificationProfiles: { tests: ["bun", "test"] },
      },
    });
    expect(loaded.workflow).toEqual({ autoPushOnPhaseComplete: false, maxRepairDurationSec: 600 });
    expect(loaded.security).toEqual({
      allowedWorkspaces: ["C:/repo"],
      redactionPatterns: [],
      requireVerifyProfile: false,
      verifyProfiles: {},
    });
  });

  test("Phase 44: workflow.maxRepairDurationSec default, persistence, and clamping", () => {
    expect(DEFAULT_BRAIN_SETTINGS.workflow.autoPushOnPhaseComplete).toBe(false);
    expect(DEFAULT_BRAIN_SETTINGS.workflow.maxRepairDurationSec).toBe(600);
    expect(normalizeBrainSettings({ workflow: { maxRepairDurationSec: 5 } }).workflow.maxRepairDurationSec).toBe(30);
    expect(normalizeBrainSettings({ workflow: { maxRepairDurationSec: 99999 } }).workflow.maxRepairDurationSec).toBe(3600);
    expect(normalizeBrainSettings({ workflow: { maxRepairDurationSec: 180 } }).workflow.maxRepairDurationSec).toBe(180);
  });

  test("Phase 52: redactSensitiveOutput & security.redactionPatterns sanitization", () => {
    const sample = [
      "Authorization: Bearer secret-jwt-token-12345",
      "Cookie: session=abc123xyz",
      "DATABASE_URL=postgres://admin:superpass@db.example.com:5432/prod",
      "OPENAI_KEY=sk-proj1234567890abcdef123456",
      "GH=ghp_1234567890abcdef123456",
      "GCP=AIzaSyA1234567890abcdefghij",
      "AWS=AKIAIOSFODNN7EXAMPLE",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
      '{"api_key":"my-secret-val","password":"pw123"}',
      "CUSTOM=MY_CUSTOM_TOKEN_999",
    ].join("\n");

    const redacted = redactSensitiveOutput(sample, ["MY_CUSTOM_TOKEN_\\d+"]);
    expect(redacted).not.toContain("secret-jwt-token-12345");
    expect(redacted).not.toContain("session=abc123xyz");
    expect(redacted).not.toContain("admin:superpass");
    expect(redacted).not.toContain("sk-proj1234567890abcdef123456");
    expect(redacted).not.toContain("ghp_1234567890abcdef123456");
    expect(redacted).not.toContain("AIzaSyA1234567890abcdefghij");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(redacted).not.toContain("MIIEowIBAAKCAQEA");
    expect(redacted).not.toContain("my-secret-val");
    expect(redacted).not.toContain("pw123");
    expect(redacted).not.toContain("MY_CUSTOM_TOKEN_999");
    expect(redacted).toContain("[REDACTED]");

    const normalized = normalizeBrainSettings({
      security: {
        redactionPatterns: ["valid_[0-9]+", "[invalid-regex", "", "valid_[0-9]+"],
      },
    });
    expect(normalized.security.redactionPatterns).toEqual(["valid_[0-9]+"]);

    // Phase 53 P1 & P2: standalone Bearer, bare token=, omni..., unhyphenated sk..., and ReDoS guard
    const legacySample = [
      "Bearer standalone-bearer-xyz",
      "token=bare_token_98765",
      "OMNI=omni1234567890abcdef",
      "SK_RAW=sk1234567890abcdef",
    ].join("\n");
    const legacyRedacted = redactSensitiveOutput(legacySample, ["(a+)+$"]);
    expect(legacyRedacted).not.toContain("standalone-bearer-xyz");
    expect(legacyRedacted).not.toContain("bare_token_98765");
    expect(legacyRedacted).not.toContain("omni1234567890abcdef");
    expect(legacyRedacted).not.toContain("sk1234567890abcdef");

    const t0 = Date.now();
    const longInput = "a".repeat(5000) + "!";
    expect(redactSensitiveOutput(longInput, ["(a+)+$", "(a|aa)+$", "(a)\\1+"])).toBe(longInput);
    expect(Date.now() - t0).toBeLessThan(200);

    // Phase 54 P1: RFC 6750 Bearer characters (+, /, ~, =)
    expect(redactSensitiveOutput("Bearer abc/secret+XYZ~1==")).toBe("Bearer [REDACTED]");
  });

  test("Phase 57: security.requireVerifyProfile and security.verifyProfiles sanitization", () => {
    const normalized = normalizeBrainSettings({
      security: {
        requireVerifyProfile: true,
        verifyProfiles: {
          "test-unit": "  bun test  ",
          "invalid key!": "bun test",
          nullByte: "bun\0test",
          newlineCmd: "bun\ntest",
          emptyCmd: "   ",
        },
      },
    });
    expect(normalized.security.requireVerifyProfile).toBe(true);
    expect(normalized.security.verifyProfiles).toEqual({
      "test-unit": "bun test",
    });
  });
});
