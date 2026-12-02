function renderProgressBar(idPrefix: string, label: string): string {
  return `
    <div class="qbar-wrap">
      <div class="qbar-head"><span>${label}</span><strong id="${idPrefix}Text">--</strong></div>
      <div class="qbar-track" role="progressbar" id="${idPrefix}BarRole" aria-label="${label}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <div id="${idPrefix}Bar" class="qbar-fill"></div>
      </div>
    </div>`;
}

export function renderSidebarShell(): string {
  return `
  <aside id="sidebar-nav" class="sidebar" aria-label="Sidebar Navigation">
    <div class="brand-box">
      <div class="brand-title">OmniRoute Brain</div>
      <div class="brand-sub">Web-First Control Panel · 127.0.0.1:20129</div>
    </div>
    <nav aria-label="Control Panel sections" class="nav-list">
      <button type="button" class="nav-btn" data-nav="overview" aria-current="page">
        <span>Overview</span><span id="navBadgeOverview" class="pill">--</span>
      </button>
      <button type="button" class="nav-btn" data-nav="quotas">
        <span>Providers &amp; Quotas</span><span id="navBadgeQuotas" class="pill">--</span>
      </button>
      <button type="button" class="nav-btn" data-nav="routing">
        <span>Routing &amp; Reviewer</span><span id="navBadgeRouting" class="pill">--</span>
      </button>
      <button type="button" class="nav-btn" data-nav="settings">
        <span>Settings &amp; Security</span><span id="navBadgeSettings" class="pill hidden">Restart</span>
      </button>
    </nav>
    <div class="sidebar-footer">
      <div class="chips">
        <span id="chipOm" class="chip">OmniRoute :20128</span>
        <span id="chipGw" class="chip">Gemini Web :8083</span>
      </div>
      <div style="font-size:11px;color:var(--muted)" id="generatedBadge">updated: --</div>
    </div>
  </aside>`;
}

export function renderOverviewView(): string {
  return `
  <section id="view-overview" class="view-panel" data-view="overview" style="display:grid;gap:16px">
    <section id="heroBanner" class="hero glass">
      <div>
        <div id="heroKicker" class="hero-kicker">Checking Stack</div>
        <h2 id="heroTitle">Inspecting local services...</h2>
        <p id="heroHelper">Checking OmniRoute and Gemini Web readiness.</p>
        <div id="heroReadyCues" class="actions hidden" style="margin-top:10px">
          <button type="button" class="btn-ghost" onclick="copyText('/brain-orchestrator', 'Prompt command')">/brain-orchestrator Copy</button>
          <button type="button" class="btn-ghost" onclick="copyText('bun run scripts/brain-runner.ts --goal &quot;...&quot; --verify &quot;bun test&quot;', 'Runner command')">brain-runner.ts Copy</button>
        </div>
      </div>
      <div class="actions">
        <button id="heroBtn" class="btn-hero" onclick="runHeroAction()">Checking...</button>
        <button id="btnFixAll" class="btn-hero hidden" onclick="postAction('/api/fix-all', 'Fix All Issues', 'brainOutput')">Fix All Issues</button>
        <button id="heroSecondaryBtn" class="btn-ghost hidden" onclick="postAction('/api/login/gemini-web/open', 'Re-open Google Login', 'gwMsg')">Re-open Login Window</button>
      </div>
    </section>

    <section class="stepper-track" aria-label="Setup Progress">
      <article id="stepCard1" class="step glass">
        <div class="step-head">
          <div class="step-title"><span id="stepNum1" class="step-num">1</span> Gemini Web</div>
          <span id="step1Pill" class="pill">Pending</span>
        </div>
        <p style="margin:0;font-size:12px;color:var(--muted)">Web reasoning &amp; coding via <code>gemini-web2api-go</code>.</p>
        <div class="chips"><span id="chipGwAuth" class="chip">Gemini Web: Checking</span></div>
      </article>
      <div id="conn12" class="step-conn" aria-hidden="true">&#8594;</div>
      <article id="stepCardRev" class="step glass">
        <div class="step-head">
          <div class="step-title"><span id="stepNumRev" class="step-num">2</span> ChatGPT Reviewer</div>
          <span id="stepRevPill" class="pill">Optional</span>
        </div>
        <p style="margin:0;font-size:12px;color:var(--muted)">Unbiased post-commit critic via OmniRoute (<code>brain-review</code>).</p>
        <div class="chips">
          <span id="chipRevAuth" class="chip">ChatGPT: Not Connected</span>
          <span id="chipRevCombo" class="chip">brain-review: Disabled</span>
        </div>
        <div class="btn-row">
          <button type="button" onclick="postAction('/api/login/chatgpt/open', 'Connect ChatGPT', 'revMsg')">Connect ChatGPT</button>
          <button id="btnSyncRevOverview" type="button" class="btn-primary hidden" onclick="postAction('/api/sync-combo', 'Sync brain-review', 'revMsg')">Sync brain-review</button>
        </div>
      </article>
      <div id="conn23" class="step-conn" aria-hidden="true">&#8594;</div>
      <article id="stepCard2" class="step glass">
        <div class="step-head">
          <div class="step-title"><span id="stepNum2" class="step-num">3</span> Orchestrator Ready</div>
          <span id="step2Pill" class="pill">Pending</span>
        </div>
        <p style="margin:0;font-size:12px;color:var(--muted)">OmniRoute routing chains and <code>mcp-bridge.json</code>.</p>
        <div class="chips">
          <span id="chipCombo" class="chip">brain-combo: Checking</span>
          <span id="chipMcp" class="chip">mcp-bridge.json: Checking</span>
        </div>
      </article>
    </section>

    <section class="glass card">
      <div class="card-head">
        <div><h3>Quota Snapshot</h3><small>Live Gemini Web &amp; ChatGPT/Codex usage summary</small></div>
        <button type="button" onclick="setActiveView('quotas')">Open Full Quotas &#8594;</button>
      </div>
      <div class="quota-grid">
        <div class="metric"><label>Gemini Web (RPM / RPH / 24h)</label><div id="snapGemini">--</div></div>
        <div class="metric"><label>ChatGPT / Codex (Requests / Tokens / Cost)</label><div id="snapCodex">--</div></div>
      </div>
    </section>

    <section id="updatesCard" class="glass card">
      <div class="card-head">
        <div><h3>Updates</h3><small>Local repository version &amp; safe fast-forward updater</small></div>
        <span id="updateStatusPill" class="pill">--</span>
      </div>
      <div class="quota-grid">
        <div class="metric"><label>Current Branch &amp; Commit</label><div id="updateBranchSha">--</div></div>
        <div class="metric"><label>Upstream Status</label><div id="updateUpstreamSummary">--</div></div>
      </div>
      <div id="updateRestartBanner" class="banner-warn hidden"><strong>Restart required:</strong> <span id="updateRestartText">Update applied. Restart services to load the latest code.</span></div>
      <div class="btn-row">
        <button id="btnCheckUpdates" type="button" onclick="loadUpdateStatus(true)">Check for Updates</button>
        <button id="btnApplyUpdate" type="button" class="btn-primary" onclick="applyUpdate()" disabled>Update Now</button>
      </div>
      <div id="updateMsg" class="box">Click "Check for Updates" to inspect upstream status.</div>
    </section>
  </section>`;
}

export function renderQuotasView(): string {
  return `
  <section id="view-quotas" class="view-panel" data-view="quotas" hidden style="display:grid;gap:16px">
    <div class="quota-grid">
      <article id="gwCard" class="glass card">
        <div class="card-head">
          <div><h3>Gemini Web Quota (gemini-web2api-go)</h3><small>127.0.0.1:8083 · Neon &amp; Hydrogen</small></div>
          <span id="gwPill" class="pill">--</span>
        </div>
        ${renderProgressBar("qGwRpm", "Requests / Minute (RPM)")}
        ${renderProgressBar("qGwRph", "Requests / Hour (RPH)")}
        ${renderProgressBar("qGwConc", "Concurrency (Inflight)")}
        ${renderProgressBar("qGwSucc", "Success Rate")}
        <div class="metrics">
          <div class="metric"><label>Total Requests (24h)</label><div id="qGwTotal">--</div></div>
          <div class="metric"><label>Avg Latency</label><div id="qGwAvg">--</div></div>
          <div class="metric"><label>Active Cookies</label><div id="gwCookies">--</div></div>
          <div class="metric"><label>Available Models</label><div id="gwModels">--</div></div>
        </div>
        <div class="btn-row">
          <button class="btn-primary" onclick="postAction('/api/login/gemini-web/open', 'Open Google Login', 'gwMsg')">1. Open Google Login</button>
          <button onclick="postAction('/api/login/gemini-web/capture', 'Save Session & Connect', 'gwMsg')">2. Save Session &amp; Connect</button>
        </div>
        <div id="gwMsg" class="box">Ready. Use Secondary Account B when logging in.</div>
      </article>

      <article id="revCard" class="glass card">
        <div class="card-head">
          <div><h3>ChatGPT / Codex Quota &amp; Usage</h3><small>127.0.0.1:20128 · OmniRoute OAuth</small></div>
          <span id="revPill" class="pill">--</span>
        </div>
        <div class="metrics">
          <div class="metric"><label>Connection</label><div id="revAuth">--</div></div>
          <div class="metric"><label>Review Combo</label><div id="revModel">--</div></div>
          <div class="metric"><label>Total Requests</label><div id="qCxReq">--</div></div>
          <div class="metric"><label>Estimated Cost</label><div id="qCxCost">--</div></div>
          <div class="metric"><label>Prompt Tokens</label><div id="qCxPrompt">--</div></div>
          <div class="metric"><label>Completion Tokens</label><div id="qCxComp">--</div></div>
          <div class="metric"><label>Cached Input (Hit %)</label><div id="qCxCached">--</div></div>
          <div class="metric"><label>Brain Review Usage</label><div id="qCxReview">--</div></div>
        </div>
        <div class="btn-row">
          <button class="btn-primary" onclick="postAction('/api/login/chatgpt/open', 'Connect ChatGPT', 'revMsg')">1. Connect ChatGPT (OAuth)</button>
          <button onclick="postAction('/api/sync-combo', 'Sync brain-review', 'revMsg')">2. Sync brain-review</button>
        </div>
        <div id="revMsg" class="box">Optional: Connect ChatGPT to enable unbiased post-commit review_commit.</div>
      </article>
    </div>
  </section>`;
}

export function renderRoutingView(): string {
  return `
  <section id="view-routing" class="view-panel" data-view="routing" hidden style="display:grid;gap:16px">
    <div class="quota-grid">
      <article class="glass card">
        <div class="card-head">
          <div><h3>OmniRoute Routing Chains</h3><small>127.0.0.1:20128 · brain-think, brain-code, brain-combo</small></div>
          <span id="omPill" class="pill">--</span>
        </div>
        <div class="kv"><span>Priority 1 (Primary)</span><strong id="routeP1">gemini-4-neon-thinking</strong></div>
        <div class="kv"><span>Priority 2 (Secondary)</span><strong id="routeP2">gemini-4-hydrogen</strong></div>
        <div class="kv"><span>brain-think</span><strong id="routeThink">--</strong></div>
        <div class="kv"><span>brain-code</span><strong id="routeCode">--</strong></div>
        <div class="kv"><span>brain-combo</span><strong id="routeCombo">--</strong></div>
        <div class="kv"><span>MCP Bridge</span><strong id="telMcp">--</strong></div>
        <div class="kv"><span>OmniRoute Total / 10m</span><strong id="telOmReq">-- / --</strong></div>
        <div class="btn-row">
          <button id="btnSync" onclick="postAction('/api/sync-combo', 'Sync brain-combo', 'brainOutput')">Sync Combos</button>
          <button onclick="copySecret('/api/secrets/dashboard-password', 'Dashboard Password')">Copy Dashboard Password</button>
          <button class="btn-primary" onclick="postAction('/api/test-brain', 'Test Brain', 'brainOutput')">Test Brain Now</button>
        </div>
        <div id="brainOutput" class="box">Click "Test Brain Now" to run a live completion check.</div>
      </article>

      <article class="glass card">
        <div class="card-head">
          <div><h3>Active Routing &amp; Reviewer Chain</h3><small>Live OmniRoute combo targets</small></div>
          <span id="cacheBadge" class="pill info">--</span>
        </div>
        <div class="metric"><label>Active brain-combo Chain</label><div id="omChain">--</div></div>
        <div class="metric"><label>Latency</label><div id="latencyBadge">latency: -- ms</div></div>
        <div class="metric"><label>Reviewer Chain</label><div id="routingRevChain">--</div></div>
      </article>
    </div>
  </section>`;
}

export function renderSettingsView(): string {
  return `
  <section id="view-settings" class="view-panel" data-view="settings" hidden style="display:grid;gap:16px">
    <article class="glass card">
      <div class="card-head">
        <div><h3>Customize &amp; Settings</h3><small>Persisted in .omniroute-data/brain-settings.json</small></div>
        <span id="settingsModePill" class="pill info">Mode: Web Only</span>
      </div>
      <div class="settings-grid">
        <div class="settings-group">
          <h4>Web Models &amp; Routing</h4>
          <div class="field"><label for="setWebThinkModel">Web Think Model ID (brain-think)</label><input id="setWebThinkModel" type="text" placeholder="gemini-4-neon-thinking" /></div>
          <div class="field"><label for="setWebCodeModel">Web Code Model ID (brain-code)</label><input id="setWebCodeModel" type="text" placeholder="gemini-4-hydrogen" /></div>
        </div>
        <div class="settings-group">
          <h4>Retries &amp; Turn Limits</h4>
          <div class="field">
            <label for="setMaxRepair">Max Auto-Repair Retries</label>
            <div class="limit-row">
              <input id="setMaxRepair" type="number" min="0" step="1" />
              <label class="check-row"><input id="setRepairUnlimited" type="checkbox" onchange="syncSettingsFormState()" /> Unlimited</label>
            </div>
          </div>
          <div class="field">
            <label for="setMaxTurns">Headless Runner Max Turns</label>
            <div class="limit-row">
              <input id="setMaxTurns" type="number" min="1" step="1" />
              <label class="check-row"><input id="setTurnsUnlimited" type="checkbox" onchange="syncSettingsFormState()" /> Unlimited</label>
            </div>
          </div>
        </div>
        <div class="settings-group">
          <h4>Workflow &amp; Independent Reviewer</h4>
          <div class="field">
            <label for="setAutoPush" class="check-row"><input id="setAutoPush" type="checkbox" /><span>Auto-push verified phase commits to origin</span></label>
          </div>
          <div class="field">
            <label for="setReviewEnabled" class="check-row"><input id="setReviewEnabled" type="checkbox" /><span>Independent Code Reviewer (brain-review)</span></label>
          </div>
          <div class="field"><label for="setReviewModel">Review Combo Name</label><input id="setReviewModel" type="text" placeholder="brain-review" /></div>
          <div class="field">
            <label for="setReviewerModel">Reviewer Target Model</label>
            <select id="setReviewerModel"><option value="auto">Auto (Recommended: GPT-6.2 Sol / GPT-6 Luna High)</option></select>
            <small id="reviewChainHint">Active chain: --</small>
          </div>
          <div class="field">
            <label for="setAllowedWorkspaces">Allowed Workspaces (one path per line)</label>
            <textarea id="setAllowedWorkspaces" rows="3" placeholder="Leave empty to restrict MCP to current repo root only"></textarea>
          </div>
        </div>
        <div class="settings-group">
          <h4>Timeouts &amp; Heartbeats</h4>
          <div class="field"><label for="setRequestTimeout">Request Timeout (sec, 30-1800)</label><input id="setRequestTimeout" type="number" min="30" max="1800" step="10" /></div>
          <div class="field"><label for="setHeartbeatMs">MCP Progress Heartbeat (ms, 1000-30000)</label><input id="setHeartbeatMs" type="number" min="1000" max="30000" step="500" /></div>
        </div>
      </div>
      <div id="restartBanner" class="banner-warn hidden"><strong>Restart required:</strong> <span id="restartServices"></span> settings changed.</div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px">
        <span id="settingsFeedback" style="font-size:12px;color:var(--muted)">Loaded from .omniroute-data/brain-settings.json</span>
        <div class="actions">
          <button type="button" onclick="resetSettings()">Reset to Defaults</button>
          <button id="btnSaveSettings" type="button" class="btn-primary" onclick="saveSettings()">Save Settings</button>
        </div>
      </div>
    </article>
  </section>`;
}
