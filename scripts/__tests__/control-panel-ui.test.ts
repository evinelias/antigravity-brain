import { describe, expect, test } from "bun:test";
import { extractProviderQuotas } from "../control-panel.ts";
import { computeProviderCardState, renderControlPanelHtml, type ProviderCardVisualState } from "../control-panel-ui.ts";

describe("Phase 35: extractProviderQuotas", () => {
  test("normalizes Gemini Web and Codex/ChatGPT quotas cleanly", () => {
    const res = extractProviderQuotas({
      geminiOnline: true,
      geminiCookieCount: 2,
      geminiModelCount: 22,
      geminiTelemetry: {
        stats: { totalRequests: 60, successRate: 0.95, avgMs: 21450.7 },
        rateLimit: { inflight: 1, limitConcurrent: 5, rpm: 3, limitRpm: 30, rph: 90, limitRph: 80 },
      },
      codexConnection: { isActive: true, testStatus: "active", name: "b369ai@gmail.com" },
      usageByProvider: {
        codex: { requests: 4, promptTokens: 2000, completionTokens: 500, cachedInputTokens: 500, cost: 0.0515 },
        "brain-review": { requests: 2, cost: 0.021 },
      },
    });

    expect(res.geminiWeb).toEqual({
      available: true,
      rpm: 3,
      limitRpm: 30,
      rpmPct: 10,
      rph: 90,
      limitRph: 80,
      rphPct: 100, // clamped at 100%
      inflight: 1,
      limitConcurrent: 5,
      inflightPct: 20,
      totalRequests: 60,
      successRate: 95,
      avgMs: 21451,
      cookieCount: 2,
      modelCount: 22,
    });
    expect(res.quotaScope).toBe("provider-session");
    expect(res.fallbackPoolNote).toContain("same-account fallback");

    expect(res.codex).toEqual({
      connected: true,
      isActive: true,
      testStatus: "active",
      name: "b369ai@gmail.com",
      requests: 4,
      promptTokens: 2000,
      completionTokens: 500,
      cachedInputTokens: 500,
      totalTokens: 2500,
      cacheHitPct: 25,
      costUsd: 0.0515,
      reviewRequests: 2,
      reviewCostUsd: 0.021,
    });
  });

  test("handles missing/zero limits and disconnected Codex safely", () => {
    const res = extractProviderQuotas({
      geminiOnline: false,
      geminiTelemetry: "Telemetry unavailable",
      codexConnection: null,
      usageByProvider: null,
    });

    expect(res.geminiWeb.available).toBe(false);
    expect(res.geminiWeb.rpmPct).toBeNull();
    expect(res.geminiWeb.rphPct).toBeNull();
    expect(res.geminiWeb.inflightPct).toBeNull();
    expect(res.geminiWeb.successRate).toBeNull();
    expect(res.codex.connected).toBe(false);
    expect(res.codex.cacheHitPct).toBeNull();
    expect(res.codex.requests).toBe(0);
    expect(res.codex.costUsd).toBe(0);
  });
});

describe("Phase 35: modular sidebar UI & accessibility", () => {
  test("renders sidebar nav, 4 view panels, quota bars, preserved controls, and valid client JS", () => {
    const html = renderControlPanelHtml();
    expect(html).toContain('href="#main-content"');
    expect(html).toContain('<nav aria-label="Control Panel sections"');
    expect(html).toContain('data-view="overview"');
    expect(html).toContain('data-view="quotas"');
    expect(html).toContain('data-view="routing"');
    expect(html).toContain('data-view="settings"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain("qGwRpmBar");
    expect(html).toContain("qCxPrompt");
    expect(html).toContain("setReviewerModel");
    expect(html).toContain("reviewChainHint");
    expect(html).toContain("setAllowedWorkspaces");
    expect(html).not.toMatch(/<(?:script|link)\b[^>]*(?:src|href)=["']https?:\/\//i);

    const scriptMatches = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/gi));
    expect(scriptMatches.length).toBeGreaterThan(0);
    for (const m of scriptMatches) {
      expect(() => new Function(m[1])).not.toThrow();
    }
  });

  test("computeProviderCardState preserves ProviderCardVisualState and custom labels", () => {
    const disabled: ProviderCardVisualState = computeProviderCardState({ enabled: false, online: true, authed: true });
    expect(disabled).toEqual({ badgeKind: "muted", badgeText: "Disabled by mode", muted: true });

    const offline = computeProviderCardState({ enabled: true, online: false, authed: true });
    expect(offline).toEqual({ badgeKind: "err", badgeText: "Offline", muted: false });

    const unauth = computeProviderCardState({ enabled: true, online: true, authed: false, unauthLabel: "Needs Login" });
    expect(unauth).toEqual({ badgeKind: "warn", badgeText: "Needs Login", muted: false });

    const online = computeProviderCardState({ enabled: true, online: true, authed: true, onlineLabel: "Connected" });
    expect(online).toEqual({ badgeKind: "ok", badgeText: "Connected", muted: false });
  });
});
