export function renderUiClientScript(defaultSettingsJson: string): string {
  return `(function () {
  var el = function (id) { return document.getElementById(id); };
  var toastTimer = null;
  var gwLoginOpened = false;
  var currentHeroAction = null;
  var DEFAULT_SETTINGS = ${defaultSettingsJson};
  var VALID_VIEWS = ['overview', 'quotas', 'routing', 'settings'];

  function toast(msg, isErr) {
    var t = el('toast');
    if (!t) return;
    t.textContent = msg;
    t.className = 'toast show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = 'toast'; }, 3200);
  }

  function closeDrawer() {
    var sb = el('sidebar-nav');
    var bd = el('drawerBackdrop');
    var mt = el('menuToggleBtn');
    if (sb) sb.classList.remove('open');
    if (bd) bd.classList.remove('open');
    if (mt) mt.setAttribute('aria-expanded', 'false');
  }

  window.toggleDrawer = function () {
    var sb = el('sidebar-nav');
    var bd = el('drawerBackdrop');
    var mt = el('menuToggleBtn');
    if (!sb) return;
    var open = sb.classList.toggle('open');
    if (bd) bd.classList.toggle('open', open);
    if (mt) mt.setAttribute('aria-expanded', open ? 'true' : 'false');
  };

  window.setActiveView = function (view) {
    var target = VALID_VIEWS.indexOf(view) !== -1 ? view : 'overview';
    var panels = document.querySelectorAll('.view-panel');
    for (var i = 0; i < panels.length; i++) {
      var v = panels[i].getAttribute('data-view');
      if (v === target) panels[i].removeAttribute('hidden');
      else panels[i].setAttribute('hidden', '');
    }
    var navs = document.querySelectorAll('.nav-btn[data-nav]');
    for (var j = 0; j < navs.length; j++) {
      var nv = navs[j].getAttribute('data-nav');
      if (nv === target) navs[j].setAttribute('aria-current', 'page');
      else navs[j].removeAttribute('aria-current');
    }
    try { localStorage.setItem('brain_cp_view', target); } catch (e) {}
    if (window.location.hash !== '#' + target) {
      try { history.replaceState(null, '', '#' + target); } catch (e) { window.location.hash = target; }
    }
    closeDrawer();
  };

  function initNav() {
    var navs = document.querySelectorAll('.nav-btn[data-nav]');
    for (var i = 0; i < navs.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          window.setActiveView(btn.getAttribute('data-nav'));
        });
      })(navs[i]);
    }
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') closeDrawer();
    });
    var hashView = (window.location.hash || '').replace(/^#/, '');
    var saved = '';
    try { saved = localStorage.getItem('brain_cp_view') || ''; } catch (e) {}
    var initial = VALID_VIEWS.indexOf(hashView) !== -1 ? hashView : (VALID_VIEWS.indexOf(saved) !== -1 ? saved : 'overview');
    window.setActiveView(initial);
  }

  function setPill(id, cls, text) {
    var p = el(id);
    if (!p) return;
    p.className = 'pill' + (cls ? ' ' + cls : '');
    p.textContent = text;
  }

  function setChip(id, ok, text) {
    var c = el(id);
    if (!c) return;
    c.className = 'chip ' + (ok ? 'ok' : 'bad');
    c.textContent = text;
  }

  function setStepVisual(cardId, numId, num, state) {
    var card = el(cardId), n = el(numId);
    if (!card || !n) return;
    card.className = 'step glass ' + (state === 'done' ? 'step-done' : (state === 'active' ? 'step-active' : ''));
    n.textContent = state === 'done' ? '\\u2713' : String(num);
  }

  function pick(v, d) { return (v === undefined || v === null || v === '') ? d : v; }

  function fmtTokens(n) {
    var num = Number(n) || 0;
    if (num >= 1000000) return (num / 1000000).toFixed(2) + 'M';
    if (num >= 1000) return (num / 1000).toFixed(1) + 'K';
    return String(num);
  }

  function fmtUsd(v) {
    var num = Number(v) || 0;
    return num >= 0.01 ? ('$' + num.toFixed(2)) : ('$' + num.toFixed(4));
  }

  function setQuotaBar(prefix, pct, text, invertDanger) {
    var txtEl = el(prefix + 'Text');
    var barEl = el(prefix + 'Bar');
    var roleEl = el(prefix + 'BarRole');
    if (txtEl) txtEl.textContent = text;
    var p = (pct === null || pct === undefined || isNaN(pct)) ? 0 : Math.min(100, Math.max(0, Number(pct)));
    if (barEl) {
      barEl.style.width = p + '%';
      var cls = 'qbar-fill';
      if (invertDanger) {
        if (p < 75) cls += ' danger';
        else if (p < 90) cls += ' warn';
      } else {
        if (p >= 90) cls += ' danger';
        else if (p >= 75) cls += ' warn';
      }
      barEl.className = cls;
    }
    if (roleEl) roleEl.setAttribute('aria-valuenow', String(Math.round(p)));
  }

  async function req(url, method, bodyObj) {
    var opts = { method: method || 'GET', headers: {} };
    if (bodyObj !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(bodyObj);
    }
    var res = await fetch(url, opts);
    var txt = await res.text();
    var json = null;
    try { json = JSON.parse(txt); } catch (e) {}
    return { ok: res.ok, status: res.status, data: json, text: txt };
  }

  window.syncSettingsFormState = function () {
    if (el('setMaxRepair') && el('setRepairUnlimited')) el('setMaxRepair').disabled = el('setRepairUnlimited').checked;
    if (el('setMaxTurns') && el('setTurnsUnlimited')) el('setMaxTurns').disabled = el('setTurnsUnlimited').checked;
    if (el('settingsModePill')) el('settingsModePill').textContent = 'Mode: Web Only';
  };

  function applySettingsToForm(s) {
    if (!s) return;
    var r = s.routing || {}, ex = s.execution || {}, wf = s.workflow || {}, rev = s.review || {}, sec = s.security || {};
    if (el('setWebThinkModel')) el('setWebThinkModel').value = r.webThinkModel || r.webModel || 'gemini-4-neon-thinking';
    if (el('setWebCodeModel')) el('setWebCodeModel').value = r.webCodeModel || 'gemini-4-hydrogen';
    var repairUnlim = ex.maxRepairAttempts === 'unlimited';
    if (el('setRepairUnlimited')) el('setRepairUnlimited').checked = repairUnlim;
    if (el('setMaxRepair')) el('setMaxRepair').value = repairUnlim ? '2' : String(ex.maxRepairAttempts !== undefined ? ex.maxRepairAttempts : 2);
    var turnsUnlim = ex.runnerMaxTurns === 'unlimited';
    if (el('setTurnsUnlimited')) el('setTurnsUnlimited').checked = turnsUnlim;
    if (el('setMaxTurns')) el('setMaxTurns').value = turnsUnlim ? '10' : String(ex.runnerMaxTurns !== undefined ? ex.runnerMaxTurns : 10);
    if (el('setRequestTimeout')) el('setRequestTimeout').value = String(ex.requestTimeoutSec !== undefined ? ex.requestTimeoutSec : 300);
    if (el('setHeartbeatMs')) el('setHeartbeatMs').value = String(ex.mcpProgressHeartbeatMs !== undefined ? ex.mcpProgressHeartbeatMs : 5000);
    if (el('setAutoPush')) el('setAutoPush').checked = wf.autoPushOnPhaseComplete !== false;
    if (el('setReviewEnabled')) el('setReviewEnabled').checked = Boolean(rev.enabled);
    if (el('setReviewModel')) el('setReviewModel').value = rev.model || 'brain-review';
    if (el('setReviewerModel')) {
      var sel = el('setReviewerModel'), tv = rev.reviewerModel || 'auto';
      var hasOpt = Array.prototype.some.call(sel.options, function (o) { return o.value === tv; });
      if (!hasOpt && tv) {
        var opt = document.createElement('option');
        opt.value = tv; opt.textContent = tv + ' (saved)';
        sel.appendChild(opt);
      }
      sel.value = tv;
    }
    if (el('setAllowedWorkspaces')) el('setAllowedWorkspaces').value = Array.isArray(sec.allowedWorkspaces) ? sec.allowedWorkspaces.join('\\n') : '';
    window.syncSettingsFormState();
  }

  function setSettingsFeedback(msg, kind) {
    var fb = el('settingsFeedback');
    if (!fb) return;
    fb.textContent = msg;
    fb.style.color = kind === 'err' ? '#fca5a5' : (kind === 'ok' ? '#86efac' : 'var(--muted)');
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
        providerMode: 'web-only',
        routing: {
          webModel: el('setWebThinkModel').value.trim(),
          webThinkModel: el('setWebThinkModel').value.trim(),
          webCodeModel: el('setWebCodeModel').value.trim(),
        },
        execution: {
          maxRepairAttempts: el('setRepairUnlimited').checked ? 'unlimited' : Number(el('setMaxRepair').value),
          runnerMaxTurns: el('setTurnsUnlimited').checked ? 'unlimited' : Number(el('setMaxTurns').value),
          requestTimeoutSec: Number(el('setRequestTimeout').value),
          mcpProgressHeartbeatMs: Number(el('setHeartbeatMs').value),
        },
        workflow: { autoPushOnPhaseComplete: Boolean(el('setAutoPush').checked) },
        review: {
          enabled: Boolean(el('setReviewEnabled') && el('setReviewEnabled').checked),
          model: el('setReviewModel') ? el('setReviewModel').value.trim() : 'brain-review',
          reviewerModel: el('setReviewerModel') ? el('setReviewerModel').value : 'auto',
        },
        security: {
          allowedWorkspaces: (el('setAllowedWorkspaces') ? el('setAllowedWorkspaces').value : '')
            .split(/\\r?\\n/).map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 0; }),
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
      setSettingsFeedback('Saved' + (r.data.comboSynced ? ' & synced OmniRoute combos.' : '.'), 'ok');
      toast('Settings saved');
      await window.refreshStatus(true);
    } catch (e) {
      setSettingsFeedback('Save error: ' + (e && e.message ? e.message : e), 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  window.resetSettings = function () {
    applySettingsToForm(DEFAULT_SETTINGS);
    setSettingsFeedback('Defaults loaded in form. Click Save Settings to apply.', '');
  };

  window.runHeroAction = function () { if (typeof currentHeroAction === 'function') currentHeroAction(); };

  window.copyText = async function (text, label) {
    try { await navigator.clipboard.writeText(text); toast((label || 'Text') + ' copied'); }
    catch (e) { toast('Clipboard copy failed', true); }
  };

  window.copySecret = async function (endpoint, label) {
    try {
      var r = await req(endpoint, 'GET');
      var val = r.data && (r.data.value || r.data.password || r.data.token || r.data.secret);
      if (!r.ok || !val) throw new Error((r.data && r.data.error) || 'Secret unavailable');
      await navigator.clipboard.writeText(val);
      toast(label + ' copied');
    } catch (e) { toast('Failed to copy ' + label, true); }
  };

  var chatgptPollTimer = null;
  function startChatgptConnectPoll() {
    if (chatgptPollTimer) clearInterval(chatgptPollTimer);
    var attempts = 0;
    chatgptPollTimer = setInterval(async function () {
      attempts++;
      if (attempts > 48) {
        clearInterval(chatgptPollTimer);
        chatgptPollTimer = null;
        return;
      }
      await window.refreshStatus(true);
      var chip = el('chipRevAuth');
      if (chip && chip.textContent && chip.textContent.indexOf('Connected') !== -1 && chip.textContent.indexOf('Not Connected') === -1) {
        clearInterval(chatgptPollTimer);
        chatgptPollTimer = null;
        toast('ChatGPT connected & brain-review synced!');
      }
    }, 2500);
  }

  window.postAction = async function (url, label, targetBox) {
    if (url.indexOf('gemini-web/open') !== -1) gwLoginOpened = true;
    var isChatgptOpen = url.indexOf('chatgpt/open') !== -1;
    var box = targetBox ? el(targetBox) : null;
    if (box) box.textContent = label + '...';
    try {
      var r = await req(url, 'POST', {});
      var msg = (r.data && (r.data.message || r.data.error || r.data.output)) || r.text || ('HTTP ' + r.status);
      if (box) box.textContent = typeof msg === 'string' ? msg : JSON.stringify(msg, null, 2);
      if (isChatgptOpen && r.ok) {
        if (r.data && r.data.authUrl) {
          window.open(r.data.authUrl, '_blank', 'noopener');
          if (box) {
            box.textContent = '';
            var txt = document.createTextNode('Complete sign-in in the opened tab (or click: ');
            var link = document.createElement('a');
            link.href = r.data.authUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = 'Open ChatGPT OAuth';
            link.style.color = '#58a6ff';
            box.appendChild(txt);
            box.appendChild(link);
            box.appendChild(document.createTextNode(')'));
          }
        }
        toast('ChatGPT OAuth opened — complete sign-in in the browser tab');
        startChatgptConnectPoll();
      } else {
        toast(label + (r.ok ? ' succeeded' : ' failed'), !r.ok);
        setTimeout(function () { window.refreshStatus(true); }, 600);
      }
    } catch (e) {
      if (box) box.textContent = label + ' error: ' + (e && e.message ? e.message : e);
      toast(label + ' error', true);
    }
  };

  window.stopAllServices = async function () {
    if (!confirm('Stop OmniRoute, Gemini Web, and Control Panel?')) return;
    await window.postAction('/api/stop-all', 'Stop All', 'brainOutput');
  };

  window.refreshStatus = async function (fresh) {
    var btn = el('btnRefresh');
    if (btn) btn.disabled = true;
    try {
      var r = await req('/api/status' + (fresh ? '?fresh=1' : ''), 'GET');
      if (!r.ok || !r.data) throw new Error('HTTP ' + r.status);
      render(r.data);
    } catch (e) {
      setPill('overallPill', 'err', 'Offline / Error');
      toast('Status check failed', true);
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  function render(d) {
    var om = d.omniroute || {}, gw = d.geminiWeb || {}, tel = d.telemetry || {};
    var omUp = Boolean(om.online), gwUp = Boolean(gw.online);
    var gwCookies = pick(gw.cookieCount, 0), gwModels = pick(gw.modelCount, 0);
    var gwAuth = Number(gwCookies) > 0;
    if (gwAuth) gwLoginOpened = false;
    var gwPending = !gwAuth && gwLoginOpened;

    var omTel = tel.omniroute && typeof tel.omniroute === 'object' ? tel.omniroute : {};
    var comboChain = Array.isArray(omTel.brainComboChain) && omTel.brainComboChain.length > 0 ? omTel.brainComboChain : (Array.isArray(d.brainComboModels) ? d.brainComboModels : []);
    var comboOk = comboChain.length > 0;
    var mcpOk = Boolean(d.mcpBridgeReady);
    var step1Done = gwAuth, step2Done = omUp && comboOk && mcpOk, allReady = step1Done && step2Done;

    setPill('overallPill', allReady ? 'ok' : (omUp ? 'warn' : 'err'), allReady ? 'All Ready' : (omUp ? 'Setup Needed' : 'Stack Stopped'));
    setPill('navBadgeOverview', allReady ? 'ok' : 'warn', allReady ? 'Ready' : 'Setup');
    setChip('chipOm', omUp, 'OmniRoute :20128 ' + (omUp ? 'OK' : 'DOWN'));
    setChip('chipGw', gwUp, 'Gemini Web :8083 ' + (gwUp ? 'OK' : 'DOWN'));
    if (el('generatedBadge')) el('generatedBadge').textContent = 'updated: ' + (d.generatedAt ? new Date(d.generatedAt).toLocaleTimeString() : '--');

    var rev = d.brainReview || {}, revConn = Boolean(rev.connected), revEnabled = Boolean(rev.enabled), revReady = rev.routingState === 'READY';
    var needsReviewSync = revConn && revEnabled && !revReady;
    var needsFixAll = (gwAuth && !step2Done) || needsReviewSync;
    var banner = el('heroBanner'), btn = el('heroBtn'), secBtn = el('heroSecondaryBtn'), readyCues = el('heroReadyCues'), fixAllBtn = el('btnFixAll');
    if (fixAllBtn) fixAllBtn.className = 'btn-hero' + (needsFixAll ? '' : ' hidden');
    if (banner && btn && secBtn && readyCues) {
      banner.className = 'hero glass'; btn.className = 'btn-hero'; secBtn.className = 'btn-ghost hidden'; readyCues.className = 'actions hidden';
      if (!gwAuth && !gwPending) {
        el('heroKicker').textContent = 'Next Step · 1 of 2'; el('heroTitle').textContent = 'Step 1: Sign in to Gemini Web';
        el('heroHelper').textContent = 'Open the local login window and sign in with Secondary Account B.'; btn.textContent = 'Login Gemini Web';
        currentHeroAction = function () { window.postAction('/api/login/gemini-web/open', 'Open Google Login', 'gwMsg'); };
      } else if (!gwAuth && gwPending) {
        el('heroKicker').textContent = 'Next Step · 1b of 2'; el('heroTitle').textContent = 'Step 1b: Save Gemini Web Session';
        el('heroHelper').textContent = 'After signing in, click Save Session to connect.'; btn.textContent = 'Save Session'; secBtn.className = 'btn-ghost';
        currentHeroAction = function () { window.postAction('/api/login/gemini-web/capture', 'Save Session & Connect', 'gwMsg'); };
      } else if (!step2Done || needsReviewSync) {
        el('heroKicker').textContent = needsReviewSync ? 'Sync Needed' : 'Next Step · 2 of 2';
        el('heroTitle').textContent = needsReviewSync ? 'Sync ChatGPT Reviewer (brain-review)' : 'Step 2: Sync Orchestrator Routing';
        el('heroHelper').textContent = 'One-click fix: start any stopped services, sync brain-combo / brain-review, and verify MCP Bridge.';
        btn.className = 'btn-hero hidden';
        currentHeroAction = null;
      } else {
        banner.className = 'hero glass hero-ready'; el('heroKicker').textContent = 'Stack Ready'; el('heroTitle').textContent = 'All Ready!';
        el('heroHelper').textContent = 'Gemini Web and OmniRoute are online. Start working with your orchestrator:';
        btn.className = 'btn-hero hidden'; readyCues.className = 'actions'; currentHeroAction = null;
      }
    }
    var syncRevBtn = el('btnSyncRevOverview');
    if (syncRevBtn) syncRevBtn.className = 'btn-primary' + (needsReviewSync ? '' : ' hidden');
    setStepVisual('stepCard1', 'stepNum1', 1, step1Done ? 'done' : 'active');
    setStepVisual('stepCardRev', 'stepNumRev', 2, (revConn && (!revEnabled || revReady)) ? 'done' : (revConn ? 'active' : 'pending'));
    setStepVisual('stepCard2', 'stepNum2', 3, step2Done ? 'done' : (step1Done ? 'active' : 'pending'));
    setPill('step1Pill', step1Done ? 'ok' : 'info', step1Done ? 'Completed' : 'Current Step');
    setPill('stepRevPill', revReady ? 'ok' : (revConn ? 'info' : 'muted'), revReady ? 'Ready' : (revConn ? 'Connected' : 'Optional'));
    setPill('step2Pill', step2Done ? 'ok' : (step1Done ? 'info' : ''), step2Done ? 'Completed' : (step1Done ? 'Current Step' : 'Pending'));
    if (el('conn12')) el('conn12').className = 'step-conn' + (step1Done ? ' conn-done' : '');
    if (el('conn23')) el('conn23').className = 'step-conn' + (step1Done ? ' conn-done' : '');
    setChip('chipGwAuth', gwAuth, 'Gemini Web: ' + (gwAuth ? 'Connected' : 'Login Required'));
    setChip('chipRevAuth', revConn, 'ChatGPT: ' + (revConn ? ('Connected' + (rev.connectionName ? ' (' + rev.connectionName + ')' : '')) : 'Not Connected'));
    setChip('chipRevCombo', !revEnabled || revReady, 'brain-review: ' + (!revEnabled ? 'Disabled' : (revReady ? 'Ready' : 'Sync Needed')));
    setChip('chipCombo', comboOk, 'brain-combo: ' + (comboOk ? 'Ready' : 'Not Synced'));
    setChip('chipMcp', mcpOk, 'mcp-bridge.json: ' + (mcpOk ? 'Synced' : 'Missing'));

    var q = d.quotas || {}, qg = q.geminiWeb || {}, qc = q.codex || {};
    setPill('navBadgeQuotas', (qg.available && (!revEnabled || qc.connected)) ? 'ok' : 'warn', (qg.available ? 'GW OK' : 'GW Off') + (qc.connected ? ' · CX' : ''));
    setPill('navBadgeRouting', comboOk ? 'ok' : 'warn', revReady ? '3+1' : 'Web');
    setQuotaBar('qGwRpm', qg.rpmPct, (qg.rpm !== undefined ? qg.rpm : 0) + ' / ' + (qg.limitRpm || '--'), false);
    setQuotaBar('qGwRph', qg.rphPct, (qg.rph !== undefined ? qg.rph : 0) + ' / ' + (qg.limitRph || '--'), false);
    setQuotaBar('qGwConc', qg.inflightPct, (qg.inflight !== undefined ? qg.inflight : 0) + ' / ' + (qg.limitConcurrent || '--'), false);
    setQuotaBar('qGwSucc', qg.successRate, qg.successRate !== null && qg.successRate !== undefined ? (qg.successRate + '%') : '--', true);
    if (el('qGwTotal')) el('qGwTotal').textContent = String(pick(qg.totalRequests, 0));
    if (el('qGwAvg')) el('qGwAvg').textContent = qg.avgMs !== null && qg.avgMs !== undefined ? (qg.avgMs + ' ms') : '--';
    if (el('gwCookies')) el('gwCookies').textContent = String(gwCookies);
    if (el('gwModels')) el('gwModels').textContent = String(gwModels);
    setPill('gwPill', gwUp ? (gwAuth ? 'ok' : 'warn') : 'err', gwUp ? (gwAuth ? 'Online' : 'No Session') : 'Offline');

    setPill('revPill', revReady ? 'ok' : (revConn ? 'warn' : 'muted'), revReady ? 'Ready' : (revConn ? 'Connected' : 'Optional'));
    if (el('revAuth')) el('revAuth').textContent = revConn ? (qc.name || rev.connectionName || 'Connected') + (qc.testStatus ? ' (' + qc.testStatus + ')' : '') : 'Not Connected';
    if (el('revModel')) el('revModel').textContent = (rev.model || 'brain-review') + (revEnabled ? '' : ' (off)');
    if (el('qCxReq')) el('qCxReq').textContent = String(pick(qc.requests, 0));
    if (el('qCxCost')) el('qCxCost').textContent = fmtUsd(qc.costUsd);
    if (el('qCxPrompt')) { el('qCxPrompt').textContent = fmtTokens(qc.promptTokens); el('qCxPrompt').title = String(pick(qc.promptTokens, 0)); }
    if (el('qCxComp')) { el('qCxComp').textContent = fmtTokens(qc.completionTokens); el('qCxComp').title = String(pick(qc.completionTokens, 0)); }
    if (el('qCxCached')) el('qCxCached').textContent = fmtTokens(qc.cachedInputTokens) + (qc.cacheHitPct !== null && qc.cacheHitPct !== undefined ? (' (' + qc.cacheHitPct + '%)') : '');
    if (el('qCxReview')) el('qCxReview').textContent = (pick(qc.reviewRequests, 0)) + ' req · ' + fmtUsd(qc.reviewCostUsd);
    if (el('snapGemini')) el('snapGemini').textContent = (qg.rpm || 0) + '/' + (qg.limitRpm || '-') + ' RPM · ' + (qg.rph || 0) + '/' + (qg.limitRph || '-') + ' RPH · ' + (qg.totalRequests || 0) + ' total';
    if (el('snapCodex')) el('snapCodex').textContent = qc.connected ? ((qc.requests || 0) + ' req · ' + fmtTokens(qc.totalTokens) + ' tok · ' + fmtUsd(qc.costUsd)) : 'Not Connected (Optional)';

    var chainArr = comboChain.length > 0 ? comboChain : ['gemini-4-neon-thinking', 'gemini-4-hydrogen'];
    if (el('routeP1')) el('routeP1').textContent = pick(chainArr[0], 'gemini-4-neon-thinking');
    if (el('routeP2')) el('routeP2').textContent = pick(chainArr[1], 'gemini-4-hydrogen');
    var rs = omTel.routingState || {};
    var fmtR = function (r, fb) { return (r && r.activeMode) ? (r.activeMode === 'PRIMARY' ? '[Primary: ' + (r.activeProvider || '--') + ']' : '[Unavailable]') : (Array.isArray(fb) && fb.length ? fb.join(' -> ') : '--'); };
    if (el('routeThink')) el('routeThink').textContent = fmtR(rs.brainThink, omTel.brainThinkChain);
    if (el('routeCode')) el('routeCode').textContent = fmtR(rs.brainCode, omTel.brainCodeChain);
    if (el('routeCombo')) el('routeCombo').textContent = chainArr.join(' -> ');
    if (el('telMcp')) el('telMcp').textContent = mcpOk ? 'Synced' : 'Missing';
    if (el('telOmReq')) el('telOmReq').textContent = pick(omTel.totalRequests, 0) + ' / ' + pick(omTel.last10Minutes, 0);
    setPill('cacheBadge', d.cached ? 'info' : 'ok', d.cached ? 'CACHED' : 'FRESH');
    if (el('latencyBadge')) el('latencyBadge').textContent = 'latency: ' + pick(d.latencyMs, '--') + ' ms';
    setPill('omPill', omUp ? (comboOk && mcpOk ? 'ok' : 'warn') : 'err', omUp ? (comboOk && mcpOk ? 'Ready' : 'Sync Needed') : 'Offline');
    if (el('omChain')) el('omChain').textContent = chainArr.join(' -> ');

    var rTargets = Array.isArray(rev.resolvedTargets) ? rev.resolvedTargets : [];
    var chainText = rTargets.length > 0 ? ('Active chain: ' + rTargets.join(' -> ')) : 'No codex/* models connected yet.';
    if (el('reviewChainHint')) el('reviewChainHint').textContent = chainText;
    if (el('routingRevChain')) el('routingRevChain').textContent = rTargets.length > 0 ? rTargets.join(' -> ') : 'Disabled / Not Connected';
    if (el('setReviewerModel')) {
      var rSel = el('setReviewerModel'), curVal = rSel.value || rev.reviewerModel || 'auto';
      var avail = Array.isArray(rev.availableReviewModels) ? rev.availableReviewModels : [];
      var wanted = ['auto'].concat(avail);
      if (curVal && wanted.indexOf(curVal) === -1) wanted.push(curVal);
      if (Array.prototype.map.call(rSel.options, function (o) { return o.value; }).join('|') !== wanted.join('|')) {
        rSel.innerHTML = '';
        for (var wi = 0; wi < wanted.length; wi++) {
          var wv = wanted[wi], wo = document.createElement('option');
          wo.value = wv;
          wo.textContent = wv === 'auto' ? 'Auto (Recommended: GPT-6.2 Sol / GPT-6 Luna High)' : wv;
          rSel.appendChild(wo);
        }
      }
      rSel.value = curVal;
    }
  }

  var updateInFlight = false;
  var lastUpdateState = null;

  function shortShaOf(val) {
    if (!val || typeof val !== 'string') return '';
    var s = val.trim();
    return s.length > 7 ? s.slice(0, 7) : s;
  }

  function renderUpdateStatus(d) {
    lastUpdateState = d || null;
    var applyBtn = el('btnApplyUpdate');
    var msgBox = el('updateMsg');
    var branchEl = el('updateBranchSha');
    var summaryEl = el('updateUpstreamSummary');

    if (!d || typeof d !== 'object') {
      setPill('updateStatusPill', 'err', 'Offline / Unavailable');
      if (branchEl) branchEl.textContent = '--';
      if (summaryEl) summaryEl.textContent = 'Update status unavailable';
      if (applyBtn) applyBtn.disabled = true;
      if (msgBox) msgBox.textContent = 'Could not retrieve update status.';
      return;
    }

    var branch = pick(d.branch || d.currentBranch, 'detached');
    var sha = shortShaOf(d.shortSha || d.commitShort || d.shortCommit || d.localShortSha || d.commit || d.headSha || d.localSha);
    if (branchEl) branchEl.textContent = sha ? (branch + ' @ ' + sha) : String(branch);

    var isDirty = Boolean(d.dirty || d.isDirty || d.workingTreeDirty);
    var behind = Number(d.behind !== undefined ? d.behind : (d.behindCount !== undefined ? d.behindCount : (d.commitsBehind || 0))) || 0;
    var ahead = Number(d.ahead !== undefined ? d.ahead : (d.aheadCount !== undefined ? d.aheadCount : (d.commitsAhead || 0))) || 0;
    var updateAvailable = Boolean(d.updateAvailable);
    var canAutoUpdate = Boolean(d.canAutoUpdate);
    var isOffline = d.ok === false || d.available === false || d.offline === true || d.status === 'offline' || d.status === 'unavailable';
    var reason = d.reason || d.blockedReason || d.error || d.message || '';

    if (isOffline) {
      setPill('updateStatusPill', 'err', 'Offline / Unavailable');
      if (summaryEl) summaryEl.textContent = 'Remote unreachable or git unavailable';
      if (msgBox) msgBox.textContent = reason || 'Unable to reach remote repository.';
    } else if (isDirty) {
      setPill('updateStatusPill', 'warn', 'Dirty working tree');
      if (summaryEl) {
        summaryEl.textContent = updateAvailable
          ? ('Update available (+' + (behind > 0 ? behind : 1) + '), local changes present')
          : 'Uncommitted local changes detected';
      }
      if (msgBox) msgBox.textContent = reason || 'Commit or stash local changes before updating.';
    } else if (updateAvailable) {
      setPill('updateStatusPill', 'info', 'Update available (+' + (behind > 0 ? behind : 1) + ')');
      var remoteSha = shortShaOf(d.remoteShortSha || d.upstreamShortSha || d.remoteSha || d.upstreamSha);
      if (summaryEl) {
        summaryEl.textContent = (behind > 0 ? (behind + ' commit' + (behind === 1 ? '' : 's') + ' behind') : 'Newer commits available')
          + (remoteSha ? (' (' + remoteSha + ')') : '');
      }
      if (msgBox) {
        msgBox.textContent = reason || (canAutoUpdate
          ? 'Ready to fast-forward update.'
          : 'Auto-update is not available for the current branch state.');
      }
    } else {
      setPill('updateStatusPill', 'ok', 'Up to date');
      if (summaryEl) summaryEl.textContent = ahead > 0 ? ('Up to date (' + ahead + ' ahead)') : 'Up to date with upstream';
      if (msgBox) msgBox.textContent = reason || 'Local repository is up to date.';
    }

    if (applyBtn) {
      applyBtn.disabled = updateInFlight || !(updateAvailable && canAutoUpdate);
    }
  }

  window.loadUpdateStatus = async function (fresh) {
    var checkBtn = el('btnCheckUpdates');
    var applyBtn = el('btnApplyUpdate');
    if (checkBtn) checkBtn.disabled = true;
    if (fresh && el('updateMsg')) el('updateMsg').textContent = 'Checking for updates...';
    try {
      var r = await req('/api/update/check' + (fresh ? '?fresh=1' : ''), 'GET');
      if (!r.ok || !r.data) {
        var errMsg = (r.data && (r.data.error || r.data.message)) || ('HTTP ' + r.status);
        renderUpdateStatus({ ok: false, error: errMsg });
        if (fresh) toast('Update check failed: ' + errMsg, true);
        return;
      }
      renderUpdateStatus(r.data);
      if (fresh) toast('Update check complete');
    } catch (e) {
      var msg = e && e.message ? e.message : String(e);
      renderUpdateStatus({ ok: false, error: msg });
      if (fresh) toast('Update check failed', true);
    } finally {
      if (checkBtn) checkBtn.disabled = false;
      if (applyBtn && lastUpdateState) {
        applyBtn.disabled = updateInFlight || !(Boolean(lastUpdateState.updateAvailable) && Boolean(lastUpdateState.canAutoUpdate));
      }
    }
  };

  window.applyUpdate = async function () {
    if (updateInFlight) return;
    var applyBtn = el('btnApplyUpdate');
    var checkBtn = el('btnCheckUpdates');
    var msgBox = el('updateMsg');
    var banner = el('updateRestartBanner');
    var bannerText = el('updateRestartText');

    updateInFlight = true;
    if (applyBtn) applyBtn.disabled = true;
    if (checkBtn) checkBtn.disabled = true;
    if (msgBox) msgBox.textContent = 'Applying update...';

    var succeeded = false;
    try {
      var r = await req('/api/update/apply', 'POST', {});
      var data = r.data || {};
      if (!r.ok || data.ok === false) {
        var errMsg = data.error || data.reason || data.message || r.text || ('HTTP ' + r.status);
        if (msgBox) msgBox.textContent = 'Update failed: ' + errMsg;
        if (data.dirty || data.isDirty || data.workingTreeDirty) {
          setPill('updateStatusPill', 'warn', 'Dirty working tree');
          if (lastUpdateState) lastUpdateState.canAutoUpdate = false;
        }
        toast('Update failed: ' + errMsg, true);
        return;
      }

      succeeded = true;
      if (data.restartRequired && banner) {
        banner.className = 'banner-warn';
        if (bannerText) {
          bannerText.textContent = data.restartMessage || 'Update applied. Restart the Control Panel and local services to run the new version.';
        }
      }
      if (msgBox) msgBox.textContent = data.message || 'Update applied successfully.';
      toast('Update applied');
    } catch (e) {
      var msg = e && e.message ? e.message : String(e);
      if (msgBox) msgBox.textContent = 'Update error: ' + msg;
      toast('Update error', true);
    } finally {
      updateInFlight = false;
      if (checkBtn) checkBtn.disabled = false;
      if (succeeded) {
        await window.loadUpdateStatus(true);
      } else if (applyBtn) {
        applyBtn.disabled = !(lastUpdateState && Boolean(lastUpdateState.updateAvailable) && Boolean(lastUpdateState.canAutoUpdate));
      }
    }
  };

  initNav();
  loadSettings();
  window.loadUpdateStatus(false);
  window.refreshStatus(false);
  setInterval(function () { if (!document.hidden) window.refreshStatus(false); }, 6000);
})();`;
}
