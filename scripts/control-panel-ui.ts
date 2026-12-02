import { DEFAULT_BRAIN_SETTINGS } from "./lib/settings.ts";

export interface ProviderCardVisualState {
  badgeKind: "ok" | "warn" | "err" | "muted";
  badgeText: string;
  muted: boolean;
}

export function computeProviderCardState(opts: {
  enabled: boolean;
  online: boolean;
  authed: boolean;
  onlineLabel?: string;
  unauthLabel?: string;
}): ProviderCardVisualState {
  if (!opts.enabled) {
    return { badgeKind: "muted", badgeText: "Disabled by mode", muted: true };
  }
  if (!opts.online) {
    return { badgeKind: "err", badgeText: "Offline", muted: false };
  }
  if (!opts.authed) {
    return { badgeKind: "warn", badgeText: opts.unauthLabel ?? "Auth Needed", muted: false };
  }
  return { badgeKind: "ok", badgeText: opts.onlineLabel ?? "Online", muted: false };
}

export function renderControlPanelHtml(): string {
  const defaultSettingsJson = JSON.stringify(DEFAULT_BRAIN_SETTINGS);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>OmniRoute Brain Control Panel</title>
<style>
  :root {
    --bg: #070b14;
    --bg2: #0d1424;
    --glass: rgba(17, 25, 44, 0.72);
    --glass-hi: rgba(26, 37, 64, 0.88);
    --border: rgba(148, 163, 184, 0.16);
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --accent2: #818cf8;
    --ok: #22c55e;
    --warn: #f59e0b;
    --err: #ef4444;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    --sans: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    font-family: var(--sans);
    color: var(--text);
    background:
      radial-gradient(900px 500px at 10% -10%, rgba(56, 189, 248, 0.14), transparent 60%),
      radial-gradient(800px 500px at 95% 0%, rgba(129, 140, 248, 0.14), transparent 60%),
      linear-gradient(180deg, var(--bg), var(--bg2));
  }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 20px 20px 44px; }
  .glass {
    background: var(--glass);
    border: 1px solid var(--border);
    border-radius: 16px;
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.32);
  }

  /* Compact Header */
  .topbar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 12px; padding: 12px 18px; margin-bottom: 18px;
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .brand h1 { margin: 0; font-size: 17px; letter-spacing: 0.2px; }
  .brand small { display: block; color: var(--muted); font-size: 12px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

  /* Pills & Buttons */
  .pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 4px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600;
    background: rgba(148, 163, 184, 0.14); color: var(--muted); border: 1px solid var(--border);
    white-space: nowrap;
  }
  .pill::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .pill.ok { color: var(--ok); background: rgba(34, 197, 94, 0.12); border-color: rgba(34, 197, 94, 0.32); }
  .pill.warn { color: var(--warn); background: rgba(245, 158, 11, 0.12); border-color: rgba(245, 158, 11, 0.32); }
  .pill.err { color: var(--err); background: rgba(239, 68, 68, 0.12); border-color: rgba(239, 68, 68, 0.32); }
  .pill.info { color: var(--accent); background: rgba(56, 189, 248, 0.12); border-color: rgba(56, 189, 248, 0.35); }

  button, a.btn {
    appearance: none; border: 1px solid var(--border); border-radius: 10px;
    background: var(--glass-hi); color: var(--text); text-decoration: none;
    padding: 8px 13px; font-size: 12.5px; font-weight: 600; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    transition: 0.16s ease;
  }
  button:hover, a.btn:hover { border-color: rgba(56, 189, 248, 0.55); transform: translateY(-1px); }
  button:disabled { opacity: 0.5; cursor: not-allowed; transform: none; }
  .btn-primary {
    background: linear-gradient(135deg, rgba(56, 189, 248, 0.28), rgba(129, 140, 248, 0.32));
    border-color: rgba(56, 189, 248, 0.52);
  }
  .btn-hero {
    padding: 12px 22px; font-size: 14px; font-weight: 700; border-radius: 12px;
    background: linear-gradient(135deg, #0ea5e9, #6366f1);
    border: 1px solid rgba(255, 255, 255, 0.22); color: #fff;
    box-shadow: 0 8px 24px rgba(14, 165, 233, 0.32);
  }
  .btn-hero:hover {
    filter: brightness(1.08);
    border-color: rgba(255, 255, 255, 0.4);
    box-shadow: 0 10px 28px rgba(14, 165, 233, 0.45);
  }
  .btn-ghost {
    background: transparent; border-color: rgba(148, 163, 184, 0.25); color: var(--muted);
    padding: 6px 10px; font-size: 12px;
  }
  .btn-ghost:hover { color: var(--text); border-color: rgba(148, 163, 184, 0.48); }
  .btn-danger { background: rgba(239, 68, 68, 0.14); border-color: rgba(239, 68, 68, 0.38); color: #fecaca; }

  /* Next Step Hero Banner */
  .hero {
    padding: 24px 26px; margin-bottom: 18px;
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 18px;
    border-color: rgba(56, 189, 248, 0.42);
    background:
      radial-gradient(600px 240px at 0% 0%, rgba(56, 189, 248, 0.16), transparent 65%),
      linear-gradient(135deg, rgba(17, 25, 44, 0.9), rgba(22, 33, 58, 0.85));
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.38), 0 0 0 1px rgba(56, 189, 248, 0.12) inset;
  }
  .hero.hero-ready {
    border-color: rgba(34, 197, 94, 0.42);
    background:
      radial-gradient(600px 240px at 0% 0%, rgba(34, 197, 94, 0.15), transparent 65%),
      linear-gradient(135deg, rgba(13, 28, 34, 0.88), rgba(17, 25, 44, 0.86));
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(34, 197, 94, 0.12) inset;
  }
  .hero-copy { flex: 1 1 360px; min-width: 0; }
  .hero-kicker {
    display: inline-block; font-size: 11px; font-weight: 700; text-transform: uppercase;
    letter-spacing: 1.1px; color: var(--accent); margin-bottom: 6px;
  }
  .hero.hero-ready .hero-kicker { color: var(--ok); }
  .hero h2 { margin: 0 0 6px; font-size: 22px; letter-spacing: -0.2px; }
  .hero p { margin: 0; font-size: 13.5px; color: #cbd5e1; line-height: 1.5; }
  .hero-cta { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .ready-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .cmd-chip {
    display: inline-flex; align-items: center; gap: 8px;
    padding: 7px 11px; border-radius: 10px; font-family: var(--mono); font-size: 12.5px;
    background: rgba(5, 10, 20, 0.72); border: 1px solid rgba(34, 197, 94, 0.35); color: #dcfce7;
  }
  .cmd-chip button {
    padding: 3px 8px; font-size: 11px; border-radius: 6px;
    background: rgba(34, 197, 94, 0.16); border-color: rgba(34, 197, 94, 0.38); color: #bbf7d0;
  }
  .hidden { display: none !important; }

  /* 1 -> 2 -> 3 Visual Stepper */
  .stepper-track {
    display: grid;
    grid-template-columns: 1fr auto 1fr auto 1fr;
    align-items: stretch;
    gap: 10px;
    margin-bottom: 18px;
  }
  .step-conn {
    display: flex; align-items: center; justify-content: center;
    color: rgba(148, 163, 184, 0.45); font-size: 18px; font-weight: 700;
    padding: 0 2px; transition: 0.2s ease;
  }
  .step-conn.conn-done { color: var(--ok); text-shadow: 0 0 10px rgba(34, 197, 94, 0.45); }
  .step {
    padding: 16px 18px; display: flex; flex-direction: column; gap: 10px;
    transition: opacity 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease;
  }
  .step.step-active {
    border-color: rgba(56, 189, 248, 0.62);
    background: rgba(20, 31, 56, 0.88);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.38), 0 0 22px rgba(56, 189, 248, 0.16);
    opacity: 1;
  }
  .step.step-done {
    border-color: rgba(34, 197, 94, 0.28);
    opacity: 0.78;
  }
  .step.step-pending {
    opacity: 0.56;
  }
  .step-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .step-title { font-size: 14px; font-weight: 700; display: flex; align-items: center; gap: 9px; }
  .step-num {
    width: 26px; height: 26px; border-radius: 50%; flex: 0 0 26px;
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 12px; font-weight: 800;
    background: rgba(148, 163, 184, 0.15); color: var(--muted); border: 1px solid var(--border);
  }
  .step.step-active .step-num {
    background: rgba(56, 189, 248, 0.22); color: var(--accent); border-color: rgba(56, 189, 248, 0.55);
  }
  .step.step-done .step-num {
    background: rgba(34, 197, 94, 0.2); color: var(--ok); border-color: rgba(34, 197, 94, 0.5);
  }
  .step p { margin: 0; font-size: 12.5px; color: var(--muted); line-height: 1.45; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    font-family: var(--mono); font-size: 11px; padding: 3px 8px; border-radius: 6px;
    background: rgba(15, 23, 42, 0.72); border: 1px solid var(--border); color: var(--muted);
  }
  .chip.ok { color: var(--ok); border-color: rgba(34, 197, 94, 0.35); }
  .chip.err { color: var(--err); border-color: rgba(239, 68, 68, 0.35); }

  /* Collapsible Advanced & Telemetry */
  details.advanced { padding: 0; overflow: hidden; }
  details.advanced > summary {
    list-style: none; cursor: pointer; user-select: none;
    padding: 14px 18px; display: flex; flex-wrap: wrap; align-items: center;
    justify-content: space-between; gap: 10px;
    font-size: 13.5px; font-weight: 700; color: var(--text);
    transition: background 0.15s ease;
  }
  details.advanced > summary::-webkit-details-marker { display: none; }
  details.advanced > summary:hover { background: rgba(56, 189, 248, 0.06); }
  .adv-sum-left { display: flex; align-items: center; gap: 10px; }
  .chev {
    display: inline-block; width: 14px; text-align: center; color: var(--muted);
    transition: transform 0.18s ease; font-size: 12px;
  }
  details.advanced[open] .chev { transform: rotate(90deg); color: var(--accent); }
  .adv-body {
    padding: 0 18px 18px; border-top: 1px solid var(--border);
    display: flex; flex-direction: column; gap: 16px;
  }
  .adv-toolbar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 10px; padding-top: 14px;
  }
  .tel-meta {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
    font-family: var(--mono); font-size: 11.5px; color: var(--muted);
  }
  .tel-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
  .tel-card {
    background: rgba(9, 14, 26, 0.65); border: 1px solid var(--border);
    border-radius: 10px; padding: 11px 13px;
  }
  .tel-card h4 { margin: 0 0 8px; font-size: 12px; color: var(--accent); letter-spacing: 0.4px; }
  .kv {
    display: flex; justify-content: space-between; gap: 8px; font-size: 12px;
    padding: 3px 0; border-bottom: 1px dashed rgba(148, 163, 184, 0.1);
  }
  .kv:last-child { border-bottom: 0; }
  .kv span { color: var(--muted); }
  .kv strong { font-family: var(--mono); font-weight: 600; color: var(--text); text-align: right; }

  .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
  .card {
    background: rgba(9, 14, 26, 0.62); border: 1px solid var(--border);
    border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 10px;
  }
  .card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
  .card-head h3 { margin: 0; font-size: 14px; }
  .card-head small { color: var(--muted); font-size: 11.5px; }
  .metrics { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
  .metric {
    background: rgba(5, 8, 16, 0.6); border: 1px solid var(--border);
    border-radius: 8px; padding: 7px 9px;
  }
  .metric label { display: block; font-size: 11px; color: var(--muted); margin-bottom: 2px; }
  .metric div { font-family: var(--mono); font-size: 12.5px; font-weight: 700; }
  .btn-row { display: flex; flex-wrap: wrap; gap: 7px; }
  .box {
    background: rgba(5, 8, 16, 0.82); border: 1px solid var(--border); border-radius: 8px;
    padding: 8px 10px; font-family: var(--mono); font-size: 11px; color: #cbd5e1;
    min-height: 70px; max-height: 140px; overflow: auto; white-space: pre-wrap; word-break: break-word;
  }

  .toast {
    position: fixed; right: 18px; bottom: 18px; padding: 10px 14px; border-radius: 10px;
    background: #0f172a; border: 1px solid rgba(56, 189, 248, 0.45); color: var(--text);
    font-size: 12.5px; box-shadow: 0 12px 28px rgba(0, 0, 0, 0.5); opacity: 0; pointer-events: none;
    transform: translateY(8px); transition: 0.2s ease; z-index: 99;
  }
  .toast.show { opacity: 1; transform: translateY(0); }
  .toast.err { border-color: rgba(239, 68, 68, 0.6); color: #fecaca; }

  .pill.muted { color: var(--muted); border-color: rgba(148, 163, 184, 0.25); background: rgba(148, 163, 184, 0.08); }
  .card.is-muted, .step.is-muted { opacity: 0.55; }
  .settings-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-top: 12px; }
  .settings-group { background: rgba(5, 8, 16, 0.52); border: 1px solid var(--border); border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
  .settings-group h4 { margin: 0; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .field label { font-size: 12px; color: #cbd5e1; }
  .field small { font-size: 11px; color: var(--muted); }
  .field input[type="text"], .field input[type="number"], .field select, .field textarea {
    background: rgba(15, 23, 42, 0.85); border: 1px solid var(--border); border-radius: 7px;
    color: var(--text); padding: 7px 9px; font-size: 12.5px; font-family: var(--mono); width: 100%; box-sizing: border-box;
  }
  .limit-row { display: flex; align-items: center; gap: 8px; }
  .limit-row input[type="number"] { flex: 1; }
  .check-row { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #cbd5e1; cursor: pointer; user-select: none; }
  .banner-warn {
    margin-top: 10px; padding: 9px 12px; border-radius: 8px; font-size: 12px;
    background: rgba(245, 158, 11, 0.14); border: 1px solid rgba(245, 158, 11, 0.45); color: #fde68a;
  }
  .settings-status { font-size: 12px; color: var(--muted); }
  .settings-status.ok { color: #86efac; }
  .settings-status.err { color: #fca5a5; }

  @media (max-width: 900px) {
    .stepper-track { grid-template-columns: 1fr; }
    .step-conn { transform: rotate(90deg); padding: 0; line-height: 1; }
    .tel-grid, .cards, .settings-grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div class="wrap">
  <header class="topbar glass">
    <div class="brand">
      <div>
        <h1>OmniRoute Brain Control Panel</h1>
        <small>Local Web-First Stack · 127.0.0.1:20129</small>
      </div>
      <span id="overallPill" class="pill">Checking...</span>
    </div>
    <div class="actions">
      <button id="btnRefresh" onclick="refreshStatus(true)">Refresh</button>
      <button id="btnStop" class="btn-danger" onclick="stopAll()">Stop All</button>
    </div>
  </header>

  <section id="heroBanner" class="hero glass" aria-label="Next Step">
    <div class="hero-copy">
      <span id="heroKicker" class="hero-kicker">Next Step</span>
      <h2 id="heroTitle">Checking local Brain stack...</h2>
      <p id="heroHelper">Verifying Gemini Web, AI Studio, and OmniRoute status.</p>
    </div>
    <div class="hero-cta">
      <button id="heroBtn" class="btn-hero hidden" onclick="runHeroAction()">Continue</button>
      <button id="heroSecondaryBtn" class="btn-ghost hidden" onclick="postAction('/api/login/gemini-web/open', 'Open Google Login', 'gwMsg')">Re-open Login Window</button>
      <div id="heroReadyCues" class="ready-chips hidden">
        <span class="cmd-chip">
          <span>/brain-orchestrator</span>
          <button type="button" onclick="copyText('/brain-orchestrator', '/brain-orchestrator')">Copy</button>
        </span>
        <span class="cmd-chip">
          <span>brain-runner.ts</span>
          <button type="button" onclick="copyText('brain-runner.ts', 'brain-runner.ts')">Copy</button>
        </span>
      </div>
    </div>
  </section>

  <section class="stepper-track" aria-label="Setup Progress">
    <article id="stepCard1" class="step glass step-pending">
      <div class="step-head">
        <div class="step-title"><span id="stepNum1" class="step-num">1</span> Gemini Web</div>
        <span id="step1Pill" class="pill">Pending</span>
      </div>
      <p>Primary reasoning provider via <code>gemini-web2api-go</code> (Secondary Account B).</p>
      <div class="chips">
        <span id="chipGwAuth" class="chip">Gemini Web: Checking</span>
      </div>
    </article>

    <div id="conn12" class="step-conn" aria-hidden="true">&#8594;</div>

    <article id="stepCard2" class="step glass step-pending">
      <div class="step-head">
        <div class="step-title"><span id="stepNum2" class="step-num">2</span> AI Studio</div>
        <span id="step2Pill" class="pill">Pending</span>
      </div>
      <p>Secondary <code>brain-code</code> &amp; fallback provider via <code>AIStudio2API</code>.</p>
      <div class="chips">
        <span id="chipAiAuth" class="chip">AI Studio: Checking</span>
      </div>
    </article>

    <div id="conn23" class="step-conn" aria-hidden="true">&#8594;</div>

    <article id="stepCard3" class="step glass step-pending">
      <div class="step-head">
        <div class="step-title"><span id="stepNum3" class="step-num">3</span> Orchestrator Ready</div>
        <span id="step3Pill" class="pill">Pending</span>
      </div>
      <p>OmniRoute routing chains and <code>mcp-bridge.json</code> auto-sync.</p>
      <div class="chips">
        <span id="chipCombo" class="chip">brain-combo: Checking</span>
        <span id="chipMcp" class="chip">mcp-bridge.json: Checking</span>
      </div>
    </article>
  </section>

  <details id="advancedDetails" class="advanced glass">
    <summary>
      <span class="adv-sum-left">
        <span class="chev" aria-hidden="true">&#9656;</span>
        <span>Advanced &amp; Telemetry</span>
      </span>
      <span id="advSummaryPill" class="pill">Checking...</span>
    </summary>

    <div class="adv-body">
      <div class="adv-toolbar">
        <div class="chips">
          <span id="chipOm" class="chip">OmniRoute :20128</span>
          <span id="chipGw" class="chip">Gemini Web :8083</span>
          <span id="chipAi" class="chip">AIStudio :2048</span>
        </div>
        <div class="actions">
          <button id="btnSync" onclick="postAction('/api/sync-combo', 'Sync brain-combo', 'brainOutput')">Sync brain-combo</button>
          <button onclick="copySecret('/api/secrets/dashboard-password', 'Dashboard Password')">Copy Dashboard Password</button>
          <button class="btn-primary" onclick="postAction('/api/test-brain', 'Test Brain', 'brainOutput')">Test Brain Now</button>
        </div>
      </div>

      <div class="tel-meta">
        <span id="cacheBadge" class="pill info">--</span>
        <span id="latencyBadge">latency: -- ms</span>
        <span id="generatedBadge">updated: --</span>
      </div>

      <div class="tel-grid">
        <div class="tel-card">
          <h4>Routing Order (brain-combo)</h4>
          <div class="kv"><span>Priority 1 (Primary)</span><strong id="routeP1">gemini-4-neon-thinking</strong></div>
          <div class="kv"><span>Priority 2 (Secondary)</span><strong id="routeP2">gemini-4-hydrogen</strong></div>
          <div class="kv"><span>brain-think</span><strong id="routeThink">--</strong></div>
          <div class="kv"><span>brain-code</span><strong id="routeCode">--</strong></div>
          <div class="kv"><span>brain-combo</span><strong id="routeCombo">--</strong></div>
          <div class="kv"><span>MCP Bridge</span><strong id="telMcp">--</strong></div>
        </div>
        <div class="tel-card">
          <h4>Gemini Web Quota (8083)</h4>
          <div class="kv"><span>RPM / RPH</span><strong id="telGwRate">-- / --</strong></div>
          <div class="kv"><span>24h Requests</span><strong id="telGw24h">--</strong></div>
          <div class="kv"><span>Cookies / Models</span><strong id="telGwCounts">-- / --</strong></div>
        </div>
        <div class="tel-card">
          <h4>AI Studio (2048) &amp; OmniRoute (20128)</h4>
          <div class="kv"><span>AI Studio Auth / Health</span><strong id="telAiHealth">--</strong></div>
          <div class="kv"><span>FIRST_EVENT_TIMEOUT</span><strong id="telAiTimeout">-- s</strong></div>
          <div class="kv"><span>OmniRoute Total / 10m</span><strong id="telOmReq">-- / --</strong></div>
        </div>
      </div>

      <div class="cards" aria-label="Provider Controls and Diagnostics">
        <article id="gwCard" class="card">
          <div class="card-head">
            <div>
              <h3>1. Gemini Web / Neon</h3>
              <small>127.0.0.1:8083 · gemini-web2api-go</small>
            </div>
            <span id="gwPill" class="pill">--</span>
          </div>
          <div class="metrics">
            <div class="metric"><label>Active Cookies</label><div id="gwCookies">--</div></div>
            <div class="metric"><label>Available Models</label><div id="gwModels">--</div></div>
          </div>
          <div class="btn-row">
            <button class="btn-primary" onclick="postAction('/api/login/gemini-web/open', 'Open Google Login', 'gwMsg')">1. Open Google Login</button>
            <button onclick="postAction('/api/login/gemini-web/capture', 'Save Session & Connect', 'gwMsg')">2. Save Session &amp; Connect</button>
          </div>
          <div id="gwMsg" class="box">Ready. Use Secondary Account B when logging in.</div>
        </article>

        <article id="aiCard" class="card">
          <div class="card-head">
            <div>
              <h3>2. AI Studio Web</h3>
              <small>127.0.0.1:2048 · AIStudio2API</small>
            </div>
            <span id="aiPill" class="pill">--</span>
          </div>
          <div class="metrics">
            <div class="metric"><label>Available Models</label><div id="aiModels">--</div></div>
            <div class="metric"><label>FIRST_EVENT_TIMEOUT</label><div id="aiTimeout">--</div></div>
          </div>
          <div class="btn-row">
            <button class="btn-primary" onclick="postAction('/api/login/aistudio', 'Connect AI Studio', 'aiLog')">Connect Google Account (AI Studio)</button>
          </div>
          <div id="aiLog" class="box">Waiting for status telemetry...</div>
        </article>

        <article id="aiCard" class="card">
          <div class="card-head">
            <div>
              <h3>3. OmniRoute &amp; MCP</h3>
              <small>127.0.0.1:20128 · Orchestrator &amp; Bridge</small>
            </div>
            <span id="omPill" class="pill">--</span>
          </div>
          <div class="metrics">
            <div class="metric" style="grid-column:span 2"><label>Active Routing Chain</label><div id="omChain">--</div></div>
          </div>
          <div id="brainOutput" class="box">Click "Test Brain Now" to run a live completion check.</div>
        </article>
      </div>
    </div>
  </details>

  <details id="settingsDetails" class="advanced glass">
    <summary>
      <span class="adv-sum-left">
        <span class="chev" aria-hidden="true">&#9656;</span>
        <span>Customize &amp; Settings</span>
      </span>
      <span id="settingsModePill" class="pill info">Mode: Dual</span>
    </summary>

    <div class="adv-body">
      <div class="settings-grid">
        <div class="settings-group">
          <h4>Provider Mode &amp; Routing</h4>
          <div class="field">
            <label for="setProviderMode">Active Provider Mode</label>
            <select id="setProviderMode" onchange="syncSettingsFormState()">
              <option value="web-only">Web Only (Recommended — Gemini Web for both)</option>
              <option value="dual">Dual (Gemini Web + Optional AI Studio)</option>
              <option value="aistudio-only">AI Studio Only (Optional)</option>
            </select>
            <small id="setModeHint">Uses Gemini Web (8083) only for both brain-think and brain-code.</small>
          </div>
          <div class="field">
            <label for="setThinkPrimary">brain-think Primary (Dual Mode)</label>
            <select id="setThinkPrimary">
              <option value="gemini-web">Gemini Web (8083)</option>
              <option value="aistudio">AI Studio (2048)</option>
            </select>
          </div>
          <div class="field">
            <label for="setCodePrimary">brain-code Primary (Dual Mode)</label>
            <select id="setCodePrimary">
              <option value="aistudio">AI Studio (2048)</option>
              <option value="gemini-web">Gemini Web (8083)</option>
            </select>
          </div>
          <div class="field">
            <label for="setWebThinkModel">Web Think Model ID (brain-think)</label>
            <input id="setWebThinkModel" type="text" placeholder="gemini-4-neon-thinking" />
          </div>
          <div class="field">
            <label for="setWebCodeModel">Web Code Model ID (brain-code)</label>
            <input id="setWebCodeModel" type="text" placeholder="gemini-4-hydrogen" />
          </div>
          <div class="field">
            <label for="setAiModel">AI Studio Model ID (Optional)</label>
            <input id="setAiModel" type="text" placeholder="gemini-4-hydrogen" />
          </div>
        </div>

        <div class="settings-group">
          <h4>Retries &amp; Turn Limits</h4>
          <div class="field">
            <label for="setMaxRepair">Max Auto-Repair Retries</label>
            <div class="limit-row">
              <input id="setMaxRepair" type="number" min="0" step="1" />
              <label class="check-row"><input id="setRepairUnlimited" type="checkbox" onchange="syncSettingsFormState()" /> Unlimited</label>
            </div>
            <small>Verification repair attempts per apply call (0+ or Unlimited).</small>
          </div>
          <div class="field">
            <label for="setMaxTurns">Runner Max Turns</label>
            <div class="limit-row">
              <input id="setMaxTurns" type="number" min="1" step="1" />
              <label class="check-row"><input id="setTurnsUnlimited" type="checkbox" onchange="syncSettingsFormState()" /> Unlimited</label>
            </div>
            <small>Headless brain-runner loop cap (1+ or Unlimited).</small>
          </div>
          <div class="field">
            <label for="setAutoPush" class="check-row">
              <input id="setAutoPush" type="checkbox" />
              <span>Auto-push verified phase commits to origin</span>
            </label>
            <small>Automatically push clean verified phase commits on or before consulting.</small>
          </div>
          <div class="field">
            <label for="setToolCallingMode">Tool-Calling Protocol (Brain 2.0)</label>
            <select id="setToolCallingMode">
              <option value="legacy">Legacy (===FILE/PATCH=== blocks)</option>
              <option value="auto">Auto (Native tool_calls + fallback)</option>
              <option value="native">Native (OpenAI tool_calls only)</option>
            </select>
            <small>Controls how consult_brain_apply interacts with Brain Code.</small>
          </div>
          <div class="field">
            <label for="setMaxToolSteps">Max Tool Steps (1-50)</label>
            <input id="setMaxToolSteps" type="number" min="1" max="50" step="1" />
          </div>
          <div class="field">
            <label for="setToolCallingReasoningEffort">Tool-Calling Reasoning Effort</label>
            <select id="setToolCallingReasoningEffort">
              <option value="low">Low (fastest)</option>
              <option value="medium">Medium (recommended)</option>
              <option value="high">High (slowest)</option>
            </select>
          </div>
          <div class="field">
            <label for="setAllowedWorkspaces">Allowed Workspaces (one path per line)</label>
            <textarea id="setAllowedWorkspaces" rows="3" placeholder="Leave empty to restrict MCP to current repo root only"></textarea>
            <small>Additional workspace roots permitted for MCP tools. Empty = current repo root only.</small>
          </div>
        </div>

        <div class="settings-group">
          <h4>Timeouts &amp; Heartbeats</h4>
          <div class="field">
            <label for="setRequestTimeout">Request Timeout (sec, 30-1800)</label>
            <input id="setRequestTimeout" type="number" min="30" max="1800" step="10" />
          </div>
          <div class="field">
            <label for="setFirstEventTimeout">AI Studio FIRST_EVENT_TIMEOUT (sec, 5-180)</label>
            <input id="setFirstEventTimeout" type="number" min="5" max="180" step="1" />
          </div>
          <div class="field">
            <label for="setHeartbeatMs">MCP Progress Heartbeat (ms, 1000-30000)</label>
            <input id="setHeartbeatMs" type="number" min="1000" max="30000" step="500" />
          </div>
        </div>
      </div>

      <div id="restartBanner" class="banner-warn hidden">
        <strong>Restart required:</strong> <span id="restartServices"></span> settings changed. Click Stop All and restart the stack to apply env changes.
      </div>

      <div class="adv-toolbar" style="margin-top: 12px;">
        <span id="settingsFeedback" class="settings-status">Loaded from .omniroute-data/brain-settings.json</span>
        <div class="actions">
          <button type="button" onclick="resetSettings()">Reset to Defaults</button>
          <button id="btnSaveSettings" type="button" class="btn-primary" onclick="saveSettings()">Save Settings</button>
        </div>
      </div>
    </div>
  </details>
</div>
<div id="toast" class="toast"></div>

<script>
(function () {
  var el = function (id) { return document.getElementById(id); };
  var toastTimer = null;
  var gwLoginOpened = false;
  var currentHeroAction = null;

  function toast(msg, isErr) {
    var t = el('toast');
    t.textContent = msg;
    t.className = 'toast show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = 'toast'; }, 3200);
  }

  function setPill(id, kind, text) {
    var n = el(id);
    if (!n) return;
    n.className = 'pill' + (kind ? ' ' + kind : '');
    n.textContent = text;
  }

  function setChip(id, ok, text) {
    var n = el(id);
    if (!n) return;
    n.className = 'chip ' + (ok ? 'ok' : 'err');
    if (text) n.textContent = text;
  }

  function setStepVisual(cardId, numId, stepIndex, state) {
    var card = el(cardId);
    var num = el(numId);
    if (card) card.className = 'step glass step-' + state;
    if (num) num.textContent = state === 'done' ? '\\u2713' : String(stepIndex);
  }

  function isUp(obj) {
    if (!obj) return false;
    return Boolean(obj.up || obj.ok || obj.running || obj.healthy || obj.online || obj.status === 'ok' || obj.status === 'online' || obj.status === 'ready');
  }

  function pick(val, fallback) {
    return (val === undefined || val === null || val === '') ? fallback : val;
  }

  function formatOut(data, text) {
    if (typeof data === 'string') return data;
    if (data && typeof data === 'object') {
      if (data.message || data.output || data.reply || data.error) {
        return [data.message, data.output, data.reply, data.error].filter(Boolean).join('\\n');
      }
      return JSON.stringify(data, null, 2);
    }
    return text || 'Done.';
  }

  async function writeClipboard(val) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(val);
    } else {
      var ta = document.createElement('textarea');
      ta.value = val;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
  }

  async function req(url, method, body) {
    var opts = { method: method || 'GET', headers: { 'Accept': 'application/json' } };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    var res = await fetch(url, opts);
    var txt = await res.text();
    var json = null;
    try { json = JSON.parse(txt); } catch (e) {}
    return { ok: res.ok, status: res.status, data: json, text: txt };
  }

  var DEFAULT_SETTINGS = ${defaultSettingsJson};

  window.syncSettingsFormState = function () {
    var mode = el('setProviderMode') ? el('setProviderMode').value : 'web-only';
    var isDual = mode === 'dual';
    if (el('setThinkPrimary')) el('setThinkPrimary').disabled = !isDual;
    if (el('setCodePrimary')) el('setCodePrimary').disabled = !isDual;
    if (el('setAiModel')) el('setAiModel').disabled = mode === 'web-only';
    if (el('setModeHint')) {
      el('setModeHint').textContent = mode === 'web-only'
        ? 'Uses Gemini Web (8083) only for both brain-think and brain-code.'
        : (mode === 'aistudio-only'
            ? 'Uses AI Studio (2048) only for both brain-think and brain-code.'
            : 'Uses Gemini Web and AI Studio simultaneously with automatic fallback.');
    }
    if (el('setMaxRepair') && el('setRepairUnlimited')) {
      el('setMaxRepair').disabled = el('setRepairUnlimited').checked;
    }
    if (el('setMaxTurns') && el('setTurnsUnlimited')) {
      el('setMaxTurns').disabled = el('setTurnsUnlimited').checked;
    }
    if (el('settingsModePill')) {
      var label = mode === 'web-only' ? 'Web Only' : (mode === 'aistudio-only' ? 'AI Studio Only' : 'Dual');
      el('settingsModePill').textContent = 'Mode: ' + label;
    }
  };

  function applySettingsToForm(s) {
    if (!s) return;
    var r = s.routing || {};
    var ex = s.execution || {};
    var wf = s.workflow || {};
    if (el('setProviderMode')) el('setProviderMode').value = s.providerMode || 'web-only';
    if (el('setThinkPrimary')) el('setThinkPrimary').value = r.thinkPrimary || 'gemini-web';
    if (el('setCodePrimary')) el('setCodePrimary').value = r.codePrimary || 'aistudio';
    if (el('setWebThinkModel')) el('setWebThinkModel').value = r.webThinkModel || r.webModel || 'gemini-4-neon-thinking';
    if (el('setWebCodeModel')) el('setWebCodeModel').value = r.webCodeModel || 'gemini-4-hydrogen';
    if (el('setAiModel')) el('setAiModel').value = r.aistudioModel || 'gemini-4-hydrogen';

    var repairUnlim = ex.maxRepairAttempts === 'unlimited';
    if (el('setRepairUnlimited')) el('setRepairUnlimited').checked = repairUnlim;
    if (el('setMaxRepair')) el('setMaxRepair').value = repairUnlim ? '2' : String(ex.maxRepairAttempts !== undefined ? ex.maxRepairAttempts : 2);

    var turnsUnlim = ex.runnerMaxTurns === 'unlimited';
    if (el('setTurnsUnlimited')) el('setTurnsUnlimited').checked = turnsUnlim;
    if (el('setMaxTurns')) el('setMaxTurns').value = turnsUnlim ? '10' : String(ex.runnerMaxTurns !== undefined ? ex.runnerMaxTurns : 10);

    if (el('setRequestTimeout')) el('setRequestTimeout').value = String(ex.requestTimeoutSec !== undefined ? ex.requestTimeoutSec : 300);
    if (el('setFirstEventTimeout')) el('setFirstEventTimeout').value = String(ex.aistudioFirstEventTimeoutSec !== undefined ? ex.aistudioFirstEventTimeoutSec : 60);
    if (el('setHeartbeatMs')) el('setHeartbeatMs').value = String(ex.mcpProgressHeartbeatMs !== undefined ? ex.mcpProgressHeartbeatMs : 5000);
    if (el('setAutoPush')) el('setAutoPush').checked = wf.autoPushOnPhaseComplete !== false;
    if (el('setToolCallingMode')) el('setToolCallingMode').value = wf.toolCallingMode || 'legacy';
    if (el('setMaxToolSteps')) el('setMaxToolSteps').value = String(wf.maxToolSteps !== undefined ? wf.maxToolSteps : 16);
    if (el('setToolCallingReasoningEffort')) el('setToolCallingReasoningEffort').value = wf.toolCallingReasoningEffort || 'medium';
    var sec = s.security || {};
    if (el('setAllowedWorkspaces')) {
      el('setAllowedWorkspaces').value = Array.isArray(sec.allowedWorkspaces) ? sec.allowedWorkspaces.join('\\n') : '';
    }
    window.syncSettingsFormState();
  }

  function setSettingsFeedback(msg, kind) {
    var fb = el('settingsFeedback');
    if (!fb) return;
    fb.textContent = msg;
    fb.className = 'settings-status' + (kind ? ' ' + kind : '');
  }

  async function loadSettings() {
    try {
      var r = await req('/api/settings', 'GET');
      if (r.ok && r.data && r.data.settings) {
        applySettingsToForm(r.data.settings);
        setSettingsFeedback('Settings synced from server.', '');
      }
    } catch (e) {
      setSettingsFeedback('Could not load settings: ' + (e && e.message ? e.message : e), 'err');
    }
  }

  window.saveSettings = async function () {
    var btn = el('btnSaveSettings');
    if (btn) btn.disabled = true;
    setSettingsFeedback('Saving settings...', '');
    try {
      var payload = {
        providerMode: el('setProviderMode').value,
        routing: {
          thinkPrimary: el('setThinkPrimary').value,
          codePrimary: el('setCodePrimary').value,
          webModel: el('setWebThinkModel').value.trim(),
          webThinkModel: el('setWebThinkModel').value.trim(),
          webCodeModel: el('setWebCodeModel').value.trim(),
          aistudioModel: el('setAiModel').value.trim(),
        },
        execution: {
          maxRepairAttempts: el('setRepairUnlimited').checked ? 'unlimited' : Number(el('setMaxRepair').value),
          runnerMaxTurns: el('setTurnsUnlimited').checked ? 'unlimited' : Number(el('setMaxTurns').value),
          requestTimeoutSec: Number(el('setRequestTimeout').value),
          aistudioFirstEventTimeoutSec: Number(el('setFirstEventTimeout').value),
          mcpProgressHeartbeatMs: Number(el('setHeartbeatMs').value),
        },
        workflow: {
          autoPushOnPhaseComplete: Boolean(el('setAutoPush').checked),
          toolCallingMode: el('setToolCallingMode') ? el('setToolCallingMode').value : 'legacy',
          maxToolSteps: el('setMaxToolSteps') ? Number(el('setMaxToolSteps').value) : 16,
          toolCallingReasoningEffort: el('setToolCallingReasoningEffort') ? el('setToolCallingReasoningEffort').value : 'medium',
        },
        security: {
          allowedWorkspaces: (el('setAllowedWorkspaces') ? el('setAllowedWorkspaces').value : '')
            .split(/\\r?\\n/)
            .map(function (s) { return s.trim(); })
            .filter(function (s) { return s.length > 0; }),
        },
      };
      var r = await req('/api/settings', 'POST', payload);
      if (!r.ok || !r.data || r.data.ok === false) {
        var errMsg = (r.data && r.data.error) || ('HTTP ' + r.status);
        setSettingsFeedback('Save failed: ' + errMsg, 'err');
        toast('Save settings failed: ' + errMsg, true);
        return;
      }
      applySettingsToForm(r.data.settings);
      var restartList = Array.isArray(r.data.restartRequired) ? r.data.restartRequired : [];
      var banner = el('restartBanner');
      if (banner) {
        if (restartList.length > 0) {
          el('restartServices').textContent = restartList.join(', ');
          banner.className = 'banner-warn';
        } else {
          banner.className = 'banner-warn hidden';
        }
      }
      setSettingsFeedback('Saved' + (r.data.comboSynced ? ' and synced OmniRoute combos.' : '.'), 'ok');
      toast('Settings saved' + (r.data.comboSynced ? ' & combos synced' : ''));
      await window.refreshStatus(true);
    } catch (e) {
      var msg = e && e.message ? e.message : String(e);
      setSettingsFeedback('Save error: ' + msg, 'err');
      toast('Save error: ' + msg, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  window.resetSettings = async function () {
    applySettingsToForm(DEFAULT_SETTINGS);
    await window.saveSettings();
  };

  window.copyText = async function (val, label) {
    try {
      await writeClipboard(val);
      toast('Copied ' + (label || val) + ' to clipboard');
    } catch (e) {
      toast('Copy failed: ' + (e && e.message ? e.message : e), true);
    }
  };

  window.copySecret = async function (endpoint, label) {
    try {
      var r = await req(endpoint, 'GET');
      var val = r.data && r.data.value;
      if (!r.ok || !val) {
        toast(label + ' unavailable (' + r.status + ')', true);
        return;
      }
      await writeClipboard(val);
      toast('Copied ' + label + ' to clipboard');
    } catch (e) {
      toast('Copy failed: ' + (e && e.message ? e.message : e), true);
    }
  };

  window.postAction = async function (endpoint, label, boxId) {
    var box = boxId ? el(boxId) : null;
    if (box) box.textContent = label + '...';
    var heroBtn = el('heroBtn');
    if (heroBtn) heroBtn.disabled = true;
    try {
      var r = await req(endpoint, 'POST');
      var msg = formatOut(r.data, r.text);
      if (box) box.textContent = msg;
      if (endpoint === '/api/login/gemini-web/open' && r.ok) {
        gwLoginOpened = true;
      }
      if (endpoint === '/api/login/gemini-web/capture' && r.ok) {
        gwLoginOpened = false;
      }
      toast(r.ok ? (label + ' succeeded') : (label + ' failed (' + r.status + ')'), !r.ok);
      refreshStatus(true);
    } catch (e) {
      var errMsg = label + ' error: ' + (e && e.message ? e.message : e);
      if (box) box.textContent = errMsg;
      toast(errMsg, true);
    } finally {
      if (heroBtn) heroBtn.disabled = false;
    }
  };

  window.runHeroAction = function () {
    if (typeof currentHeroAction === 'function') currentHeroAction();
  };

  window.stopAll = async function () {
    if (!confirm('Stop OmniRoute, Gemini Web, AI Studio, and Control Panel?')) return;
    toast('Stopping local Brain stack...');
    try {
      var r = await req('/api/stop-all', 'POST');
      toast(r.ok ? 'Stop signal sent' : 'Stop failed (' + r.status + ')', !r.ok);
    } catch (e) {
      toast('Control Panel stopped or unreachable');
    }
  };

  window.refreshStatus = async function (fresh) {
    var btn = el('btnRefresh');
    if (btn) btn.disabled = true;
    try {
      var r = await req(fresh ? '/api/status?fresh=1' : '/api/status', 'GET');
      if (!r.ok || !r.data) throw new Error('HTTP ' + r.status);
      render(r.data);
    } catch (e) {
      setPill('overallPill', 'err', 'Offline / Error');
      setPill('advSummaryPill', 'err', 'Offline');
      toast('Status check failed: ' + (e && e.message ? e.message : e), true);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  function updateHero(gwAuth, gwPending, aiAuth, step3Done, ep) {
    var banner = el('heroBanner');
    var kicker = el('heroKicker');
    var title = el('heroTitle');
    var helper = el('heroHelper');
    var btn = el('heroBtn');
    var secBtn = el('heroSecondaryBtn');
    var readyCues = el('heroReadyCues');
    var gwEnabled = !ep || ep.geminiWeb !== false;
    var aiEnabled = !ep || ep.aistudio !== false;

    banner.className = 'hero glass';
    btn.className = 'btn-hero';
    secBtn.className = 'btn-ghost hidden';
    readyCues.className = 'ready-chips hidden';

    if (gwEnabled && !gwAuth && !gwPending) {
      kicker.textContent = 'Next Step · 1 of 3';
      title.textContent = 'Step 1: Sign in to Gemini Web';
      helper.textContent = 'Click below to open the local login window and sign in with Secondary Account B.';
      btn.textContent = 'Login Gemini Web';
      currentHeroAction = function () {
        postAction('/api/login/gemini-web/open', 'Open Google Login', 'gwMsg');
      };
    } else if (gwEnabled && !gwAuth && gwPending) {
      kicker.textContent = 'Next Step · 1b of 3';
      title.textContent = 'Step 1b: Save your Gemini Web session';
      helper.textContent = 'Once you have finished signing in inside the browser window, click Save Session to connect.';
      btn.textContent = 'Save Session';
      secBtn.className = 'btn-ghost';
      currentHeroAction = function () {
        postAction('/api/login/gemini-web/capture', 'Save Session & Connect', 'gwMsg');
      };
    } else if (aiEnabled && !aiAuth) {
      kicker.textContent = 'Next Step · 2 of 3';
      title.textContent = 'Step 2: Connect AI Studio';
      helper.textContent = 'Enables AI Studio routing (and fallback in dual mode).';
      btn.textContent = 'Login AI Studio';
      currentHeroAction = function () {
        postAction('/api/login/aistudio', 'Connect AI Studio', 'aiLog');
      };
    } else if (!step3Done) {
      kicker.textContent = 'Next Step · 3 of 3';
      title.textContent = 'Step 3: Sync Orchestrator Routing';
      helper.textContent = 'Sync brain-combo and verify OmniRoute and MCP Bridge readiness.';
      btn.textContent = 'Sync brain-combo';
      currentHeroAction = function () {
        postAction('/api/sync-combo', 'Sync brain-combo', 'brainOutput');
      };
    } else {
      banner.className = 'hero glass hero-ready';
      kicker.textContent = 'Stack Ready';
      title.textContent = 'All Ready!';
      var modeDesc = (!gwEnabled)
        ? 'AI Studio and OmniRoute are online.'
        : (!aiEnabled ? 'Gemini Web and OmniRoute are online.' : 'Gemini Web, AI Studio, and OmniRoute are online.');
      helper.textContent = modeDesc + ' Start working with your orchestrator:';
      btn.className = 'btn-hero hidden';
      readyCues.className = 'ready-chips';
      currentHeroAction = null;
    }
  }

  function render(d) {
    var s = d.services || {};
    var om = d.omniroute || s.omniroute || {};
    var gw = d.geminiWeb || d.gemini || s.geminiWeb || s.gemini || {};
    var ai = d.aistudio || d.aiStudio || s.aistudio || s.aiStudio || {};
    var mcp = d.mcp || d.mcpBridge || d.bridge || {};
    var combo = d.combo || d.brainCombo || om.combo || {};
    var tel = d.telemetry || d.quota || {};

    var omUp = isUp(om), gwUp = isUp(gw), aiUp = isUp(ai);
    var upCount = (omUp ? 1 : 0) + (gwUp ? 1 : 0) + (aiUp ? 1 : 0);
    var gwCookies = pick(gw.cookieCount !== undefined ? gw.cookieCount : (gw.cookies !== undefined ? gw.cookies : (Array.isArray(gw.accounts) ? gw.accounts.length : null)), 0);
    var gwModels = pick(gw.modelCount !== undefined ? gw.modelCount : (Array.isArray(gw.models) ? gw.models.length : gw.models), 0);
    var aiModels = pick(ai.modelCount !== undefined ? ai.modelCount : (Array.isArray(ai.models) ? ai.models.length : ai.models), 0);
    var aiTimeout = pick(ai.firstEventTimeout || ai.FIRST_EVENT_TIMEOUT || (ai.config && ai.config.FIRST_EVENT_TIMEOUT), 15);
    var aiAuth = Boolean(ai.authenticated || ai.hasAuth || ai.auth || ai.loggedIn || Number(aiModels) > 0);
    var gwAuth = Boolean(gw.authenticated || gw.hasCookies || Number(gwCookies) > 0);
    if (gwAuth) gwLoginOpened = false;
    var gwPending = !gwAuth && Boolean(gwLoginOpened || gw.loginOpen || gw.loginInProgress || gw.browserOpen || gw.pendingCapture || gw.cdpActive || d.geminiLoginOpen);

    var omTel = tel.omniroute && typeof tel.omniroute === 'object' ? tel.omniroute : {};
    var comboChain = Array.isArray(omTel.brainComboChain) && omTel.brainComboChain.length > 0
      ? omTel.brainComboChain
      : (Array.isArray(d.brainComboModels) && d.brainComboModels.length > 0
          ? d.brainComboModels
          : (Array.isArray(combo.models) ? combo.models : []));
    var comboOk = Boolean(combo.ready || combo.ok || combo.exists || comboChain.length > 0);
    var mcpOk = Boolean(mcp.ready || mcp.ok || mcp.exists || mcp.synced || d.mcpBridgeReady);

    var ep = d.enabledProviders || { geminiWeb: !gw.disabled, aistudio: !ai.disabled };
    var gwEnabled = ep.geminiWeb !== false;
    var aiEnabled = ep.aistudio !== false;

    var omUp = isUp(om), gwUp = isUp(gw), aiUp = isUp(ai);
    var activeCount = (omUp ? 1 : 0) + (gwEnabled && gwUp ? 1 : 0) + (aiEnabled && aiUp ? 1 : 0);
    var expectedCount = 1 + (gwEnabled ? 1 : 0) + (aiEnabled ? 1 : 0);
    var allUp = omUp && (!gwEnabled || gwUp) && (!aiEnabled || aiUp);
    var step1Done = !gwEnabled || gwAuth;
    var step2Done = !aiEnabled || aiAuth;
    var step3Done = omUp && comboOk && mcpOk;
    var allReady = step1Done && step2Done && step3Done;

    setPill('overallPill', allReady ? 'ok' : (omUp ? 'warn' : 'err'), allReady ? 'All Ready' : (omUp ? 'Setup Needed' : 'Stack Stopped'));

    var latText = d.latencyMs !== undefined && d.latencyMs !== null ? (d.latencyMs + ' ms') : '-- ms';
    setPill('advSummaryPill', allUp ? 'ok' : (activeCount > 0 ? 'warn' : 'err'), activeCount + '/' + expectedCount + ' up · ' + latText);

    updateHero(gwAuth, gwPending, aiAuth, step3Done, ep);

    // 1 -> 2 -> 3 Stepper states
    var s1State = step1Done ? 'done' : 'active';
    var s2State = step2Done ? 'done' : (step1Done ? 'active' : 'pending');
    var s3State = step3Done ? 'done' : ((step1Done && step2Done) ? 'active' : 'pending');

    setStepVisual('stepCard1', 'stepNum1', 1, s1State);
    setStepVisual('stepCard2', 'stepNum2', 2, s2State);
    setStepVisual('stepCard3', 'stepNum3', 3, s3State);
    if (el('stepCard1')) el('stepCard1').classList.toggle('is-muted', !gwEnabled);
    if (el('stepCard2')) el('stepCard2').classList.toggle('is-muted', !aiEnabled);

    setPill('step1Pill', !gwEnabled ? 'muted' : (s1State === 'done' ? 'ok' : 'info'), !gwEnabled ? 'Disabled by mode' : (s1State === 'done' ? 'Completed' : (gwPending ? 'Save Session' : 'Current Step')));
    setPill('step2Pill', !aiEnabled ? 'muted' : (s2State === 'done' ? 'ok' : (s2State === 'active' ? 'info' : '')), !aiEnabled ? 'Disabled by mode' : (s2State === 'done' ? 'Completed' : (s2State === 'active' ? 'Current Step' : 'Pending')));
    setPill('step3Pill', s3State === 'done' ? 'ok' : (s3State === 'active' ? 'info' : ''), s3State === 'done' ? 'Completed' : (s3State === 'active' ? 'Current Step' : 'Pending'));

    var c12 = el('conn12');
    var c23 = el('conn23');
    if (c12) c12.className = 'step-conn' + (step1Done ? ' conn-done' : '');
    if (c23) c23.className = 'step-conn' + (step1Done && step2Done ? ' conn-done' : '');

    setChip('chipGwAuth', !gwEnabled || gwAuth, 'Gemini Web: ' + (!gwEnabled ? 'Disabled by mode' : (gwAuth ? 'Connected' : (gwPending ? 'Awaiting Save' : 'Login Required'))));
    setChip('chipAiAuth', !aiEnabled || aiAuth, 'AI Studio: ' + (!aiEnabled ? 'Disabled by mode' : (aiAuth ? 'Connected' : 'Login Required')));
    setChip('chipCombo', comboOk, 'brain-combo: ' + (comboOk ? 'Ready' : 'Not Synced'));
    setChip('chipMcp', mcpOk, 'mcp-bridge.json: ' + (mcpOk ? 'Synced' : 'Missing'));

    // Advanced & Telemetry updates (always live even when collapsed)
    setChip('chipOm', omUp, 'OmniRoute :20128 ' + (omUp ? 'OK' : 'DOWN'));
    setChip('chipGw', !gwEnabled || gwUp, 'Gemini Web :8083 ' + (!gwEnabled ? 'DISABLED' : (gwUp ? 'OK' : 'DOWN')));
    setChip('chipAi', !aiEnabled || aiUp, 'AIStudio :2048 ' + (!aiEnabled ? 'DISABLED' : (aiUp ? 'OK' : 'DOWN')));

    setPill('cacheBadge', d.cached ? 'info' : 'ok', d.cached ? 'CACHED' : 'FRESH');
    el('latencyBadge').textContent = 'latency: ' + pick(d.latencyMs, '--') + ' ms';
    el('generatedBadge').textContent = 'updated: ' + (d.generatedAt ? new Date(d.generatedAt).toLocaleTimeString() : '--');

    var chain = comboChain.length > 0 ? comboChain : (combo.chain || d.routingOrder || tel.routingOrder || ['gemini-4-neon-thinking', 'gemini-4-hydrogen']);
    var chainArr = Array.isArray(chain) ? chain : String(chain).split('->');
    el('routeP1').textContent = pick(chainArr[0], 'gemini-4-neon-thinking');
    el('routeP2').textContent = pick(chainArr[1], 'gemini-4-hydrogen');
    var rs = omTel.routingState || {};
    var formatRoute = function (r, fallbackChain) {
      if (r && r.activeMode) {
        var tag = r.activeMode === 'PRIMARY'
          ? '[Primary: ' + (r.activeProvider || '--') + ']'
          : (r.activeMode === 'FALLBACK'
              ? '[Fallback: ' + (r.activeProvider || '--') + ' — ' + (r.reason || 'Primary unavailable') + ']'
              : '[Unavailable]');
        return tag;
      }
      return Array.isArray(fallbackChain) && fallbackChain.length > 0 ? fallbackChain.join(' -> ') : '--';
    };
    el('routeThink').textContent = formatRoute(rs.brainThink, omTel.brainThinkChain);
    el('routeCode').textContent = formatRoute(rs.brainCode, omTel.brainCodeChain);
    if (el('routeCombo')) el('routeCombo').textContent = chainArr.length > 0 ? chainArr.join(' -> ') : '--';
    el('telMcp').textContent = mcpOk ? 'Synced' : 'Missing';

    var gwTel = tel.geminiWeb && typeof tel.geminiWeb === 'object' ? tel.geminiWeb : {};
    var gwRate = gwTel.rateLimit || gw.usage || {};
    var gwStats = gwTel.stats || gw.stats || {};
    el('telGwRate').textContent = pick(gwRate.rpm, 0) + ' / ' + pick(gwRate.rph, 0);
    el('telGw24h').textContent = String(pick(gwStats.totalRequests !== undefined ? gwStats.totalRequests : gwStats.last24h, 0));
    el('telGwCounts').textContent = gwCookies + ' / ' + gwModels;

    var omStats = om.stats || om.usage || tel.omniroute || {};
    el('telAiHealth').textContent = (aiAuth ? 'Auth OK' : 'No Auth') + ' · ' + (aiUp ? 'Healthy' : 'Down');
    el('telAiTimeout').textContent = aiTimeout + ' s';
    el('telOmReq').textContent = pick(omStats.totalRequests, 0) + ' / ' + pick(omStats.last10Minutes, 0);

    if (el('gwCard')) el('gwCard').classList.toggle('is-muted', !gwEnabled);
    setPill('gwPill', !gwEnabled ? 'muted' : (gwUp ? (gwAuth ? 'ok' : 'warn') : 'err'), !gwEnabled ? 'Disabled by mode' : (gwUp ? (gwAuth ? 'Online' : 'No Session') : 'Offline'));
    el('gwCookies').textContent = String(gwCookies);
    el('gwModels').textContent = String(gwModels);
    if (gw.message) el('gwMsg').textContent = gw.message;

    if (el('aiCard')) el('aiCard').classList.toggle('is-muted', !aiEnabled);
    setPill('aiPill', !aiEnabled ? 'muted' : (aiUp ? (aiAuth ? 'ok' : 'warn') : 'err'), !aiEnabled ? 'Disabled by mode' : (aiUp ? (aiAuth ? 'Online' : 'Auth Needed') : 'Offline'));
    el('aiModels').textContent = String(aiModels);
    el('aiTimeout').textContent = aiTimeout + 's';
    var aiLogs = ai.logs || ai.recentLogs || ai.log;
    if (aiLogs) el('aiLog').textContent = Array.isArray(aiLogs) ? aiLogs.join('\\n') : String(aiLogs);

    setPill('omPill', omUp ? (comboOk && mcpOk ? 'ok' : 'warn') : 'err', omUp ? (comboOk && mcpOk ? 'Ready' : 'Sync Needed') : 'Offline');
    el('omChain').textContent = chainArr.join(' -> ');
  }

  loadSettings();
  refreshStatus(false);
  setInterval(function () { if (!document.hidden) refreshStatus(false); }, 6000);
})();
</script>
</body>
</html>`;
}
