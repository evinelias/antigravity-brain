import { DEFAULT_BRAIN_SETTINGS } from "./lib/settings.ts";
import { renderUiClientScript } from "./ui/client.ts";
import {
  renderOverviewView,
  renderQuotasView,
  renderRoutingView,
  renderSettingsView,
  renderSidebarShell,
} from "./ui/sections.ts";
import { renderUiStyles } from "./ui/styles.ts";

export interface ProviderCardVisualState {
  badgeKind: "muted" | "err" | "warn" | "ok";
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
  if (!opts.enabled) return { badgeKind: "muted", badgeText: "Disabled by mode", muted: true };
  if (!opts.online) return { badgeKind: "err", badgeText: "Offline", muted: false };
  if (!opts.authed) return { badgeKind: "warn", badgeText: opts.unauthLabel ?? "Auth Needed", muted: false };
  return { badgeKind: "ok", badgeText: opts.onlineLabel ?? "Online", muted: false };
}

export function renderControlPanelHtml(): string {
  const defaultSettingsJson = JSON.stringify(DEFAULT_BRAIN_SETTINGS).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>OmniRoute Brain Control Panel</title>
  <style>${renderUiStyles()}</style>
</head>
<body>
<a class="skip-link" href="#main-content">Skip to main content</a>
<div id="drawerBackdrop" class="backdrop" onclick="toggleDrawer()"></div>
<div class="app-shell">
  ${renderSidebarShell()}
  <div class="main-wrap">
    <header class="topbar">
      <div class="topbar-left">
        <button id="menuToggleBtn" type="button" class="menu-toggle" aria-expanded="false" aria-controls="sidebar-nav" onclick="toggleDrawer()">Menu</button>
        <span style="font-weight:700;font-size:15px">Control Panel</span>
        <span id="overallPill" class="pill">Checking...</span>
      </div>
      <div class="actions">
        <button id="btnRefresh" type="button" onclick="refreshStatus(true)">Refresh</button>
        <button type="button" class="btn-danger" onclick="stopAllServices()">Stop All</button>
      </div>
    </header>
    <main id="main-content" class="main-content">
      ${renderOverviewView()}
      ${renderQuotasView()}
      ${renderRoutingView()}
      ${renderSettingsView()}
    </main>
  </div>
</div>
<div id="toast" class="toast"></div>
<script>${renderUiClientScript(defaultSettingsJson)}</script>
</body>
</html>`;
}
