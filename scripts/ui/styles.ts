export function renderUiStyles(): string {
  return `
  :root {
    --bg: #070b14;
    --bg-2: #0b1220;
    --card: rgba(16, 23, 40, 0.84);
    --card-soft: rgba(20, 29, 49, 0.65);
    --border: rgba(148, 163, 184, 0.16);
    --border-strong: rgba(148, 163, 184, 0.28);
    --text: #e2e8f0;
    --muted: #94a3b8;
    --ok: #22c55e;
    --warn: #f59e0b;
    --err: #ef4444;
    --accent: #3b82f6;
    --accent-2: #8b5cf6;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background:
      radial-gradient(900px 500px at 15% -10%, rgba(59, 130, 246, 0.14), transparent 60%),
      radial-gradient(800px 500px at 90% 0%, rgba(139, 92, 246, 0.12), transparent 60%),
      linear-gradient(180deg, var(--bg), var(--bg-2));
    color: var(--text);
  }
  .skip-link {
    position: absolute; left: -9999px; top: 8px; z-index: 200;
    background: var(--accent); color: #fff; padding: 8px 14px; border-radius: 8px; font-weight: 600;
  }
  .skip-link:focus { left: 12px; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .glass {
    background: var(--card);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border: 1px solid var(--border);
    border-radius: 16px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
  }
  .app-shell {
    display: grid;
    grid-template-columns: 256px minmax(0, 1fr);
    min-height: 100vh;
  }
  .sidebar {
    position: sticky; top: 0; height: 100vh;
    display: flex; flex-direction: column; gap: 16px;
    padding: 20px 14px;
    background: rgba(9, 14, 26, 0.92);
    border-right: 1px solid var(--border);
    z-index: 60;
  }
  .brand-box { padding: 4px 8px; }
  .brand-title { font-size: 16px; font-weight: 700; letter-spacing: -0.02em; }
  .brand-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .nav-list { display: flex; flex-direction: column; gap: 6px; }
  .nav-btn {
    width: 100%; text-align: left;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 10px 12px; border-radius: 11px;
    border: 1px solid transparent; background: transparent; color: var(--muted);
    font-size: 13px; font-weight: 600; cursor: pointer; transition: all 0.14s ease;
  }
  .nav-btn:hover { color: var(--text); background: rgba(148, 163, 184, 0.08); }
  .nav-btn[aria-current="page"] {
    color: #fff;
    background: linear-gradient(135deg, rgba(59, 130, 246, 0.22), rgba(139, 92, 246, 0.16));
    border-color: rgba(96, 165, 250, 0.4);
  }
  .sidebar-footer { margin-top: auto; display: flex; flex-direction: column; gap: 8px; padding-top: 12px; border-top: 1px solid var(--border); }
  .main-wrap { display: flex; flex-direction: column; min-width: 0; }
  .topbar {
    position: sticky; top: 0; z-index: 40;
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
    padding: 14px 24px;
    background: rgba(7, 11, 20, 0.85);
    backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--border);
  }
  .topbar-left { display: flex; align-items: center; gap: 10px; }
  .menu-toggle { display: none; }
  .main-content { padding: 20px 24px 48px; max-width: 1200px; width: 100%; margin: 0 auto; display: grid; gap: 16px; }
  .view-panel[hidden] { display: none !important; }
  .backdrop { display: none; position: fixed; inset: 0; background: rgba(2, 6, 23, 0.65); z-index: 50; }
  .backdrop.open { display: block; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
    border-radius: 999px; font-size: 11px; font-weight: 600;
    border: 1px solid var(--border); background: rgba(148, 163, 184, 0.12); color: var(--muted); white-space: nowrap;
  }
  .pill::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .pill.ok { color: var(--ok); background: rgba(34, 197, 94, 0.12); border-color: rgba(34, 197, 94, 0.3); }
  .pill.warn { color: var(--warn); background: rgba(245, 158, 11, 0.12); border-color: rgba(245, 158, 11, 0.3); }
  .pill.err { color: var(--err); background: rgba(239, 68, 68, 0.12); border-color: rgba(239, 68, 68, 0.3); }
  .pill.info { color: #60a5fa; background: rgba(59, 130, 246, 0.14); border-color: rgba(59, 130, 246, 0.32); }
  .pill.muted { color: #94a3b8; background: rgba(148, 163, 184, 0.1); border-color: rgba(148, 163, 184, 0.24); }
  .actions, .btn-row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  button {
    cursor: pointer; border: 1px solid var(--border-strong); border-radius: 10px;
    padding: 8px 13px; font-size: 13px; font-weight: 600;
    background: rgba(30, 41, 59, 0.8); color: var(--text); transition: all 0.15s ease;
  }
  button:hover:not(:disabled) { transform: translateY(-1px); border-color: rgba(148, 163, 184, 0.45); background: rgba(39, 52, 74, 0.9); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn-primary { background: linear-gradient(135deg, var(--accent), #2563eb); border-color: rgba(96, 165, 250, 0.5); color: #fff; }
  .btn-hero {
    background: linear-gradient(135deg, var(--accent), var(--accent-2));
    border: 1px solid rgba(167, 139, 250, 0.55); color: #fff;
    padding: 11px 20px; font-size: 14px; border-radius: 12px;
  }
  .btn-ghost { background: transparent; border-color: var(--border); color: var(--muted); }
  .btn-danger { background: rgba(239, 68, 68, 0.14); border-color: rgba(239, 68, 68, 0.35); color: #fca5a5; }
  .hero {
    padding: 20px 22px; display: flex; align-items: center; justify-content: space-between;
    gap: 18px; flex-wrap: wrap; border-color: rgba(96, 165, 250, 0.28);
    background: linear-gradient(135deg, rgba(22, 34, 62, 0.9), rgba(16, 23, 40, 0.85));
  }
  .hero.hero-ready {
    border-color: rgba(34, 197, 94, 0.35);
    background: linear-gradient(135deg, rgba(16, 46, 36, 0.86), rgba(16, 23, 40, 0.88));
  }
  .hero-kicker { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #93c5fd; font-weight: 700; margin-bottom: 4px; }
  .hero.hero-ready .hero-kicker { color: #86efac; }
  .hero h2 { margin: 0 0 6px; font-size: 20px; }
  .hero p { margin: 0; font-size: 13px; color: var(--muted); }
  .stepper-track { display: grid; grid-template-columns: 1fr auto 1fr auto 1fr; gap: 10px; align-items: stretch; }
  .step { padding: 15px; display: flex; flex-direction: column; gap: 10px; }
  .step-done { border-color: rgba(34, 197, 94, 0.34); }
  .step-active { border-color: rgba(59, 130, 246, 0.45); }
  .step-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .step-title { display: flex; align-items: center; gap: 9px; font-weight: 700; font-size: 14px; }
  .step-num {
    width: 24px; height: 24px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
    font-size: 12px; font-weight: 700; background: rgba(148, 163, 184, 0.16); border: 1px solid var(--border);
  }
  .step-done .step-num { background: rgba(34, 197, 94, 0.2); border-color: rgba(34, 197, 94, 0.5); color: #86efac; }
  .step-active .step-num { background: rgba(59, 130, 246, 0.25); border-color: rgba(96, 165, 250, 0.6); color: #bfdbfe; }
  .step-conn { display: flex; align-items: center; justify-content: center; color: #475569; font-size: 18px; }
  .step-conn.conn-done { color: var(--ok); }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; }
  .chip { font-size: 11px; padding: 3px 8px; border-radius: 7px; background: var(--card-soft); border: 1px solid var(--border); color: var(--muted); }
  .chip.ok { color: #86efac; border-color: rgba(34, 197, 94, 0.35); background: rgba(34, 197, 94, 0.1); }
  .chip.bad { color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); background: rgba(239, 68, 68, 0.1); }
  .quota-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  .card { padding: 18px; display: flex; flex-direction: column; gap: 12px; }
  .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; }
  .card-head h3 { margin: 0; font-size: 16px; }
  .card-head small { color: var(--muted); font-size: 12px; }
  .metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .metric { background: rgba(8, 12, 22, 0.65); border: 1px solid var(--border); border-radius: 10px; padding: 9px 11px; }
  .metric label { display: block; font-size: 11px; color: var(--muted); margin-bottom: 3px; }
  .metric div { font-size: 14px; font-weight: 700; word-break: break-word; }
  .qbar-wrap { display: flex; flex-direction: column; gap: 5px; }
  .qbar-head { display: flex; justify-content: space-between; font-size: 12px; color: var(--muted); }
  .qbar-head strong { color: var(--text); }
  .qbar-track { height: 8px; border-radius: 999px; background: rgba(148, 163, 184, 0.15); overflow: hidden; }
  .qbar-fill { height: 100%; width: 0%; border-radius: 999px; background: var(--ok); transition: width 0.25s ease; }
  .qbar-fill.warn { background: var(--warn); }
  .qbar-fill.danger { background: var(--err); }
  .kv { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; padding: 4px 0; border-bottom: 1px dashed rgba(148, 163, 184, 0.1); }
  .kv:last-child { border-bottom: 0; }
  .kv span { color: var(--muted); }
  .kv strong { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-align: right; word-break: break-word; }
  .box {
    background: rgba(5, 8, 16, 0.8); border: 1px solid var(--border); border-radius: 10px;
    padding: 10px 12px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px; color: #cbd5e1; white-space: pre-wrap; max-height: 150px; overflow: auto;
  }
  .settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
  .settings-group { background: rgba(10, 15, 28, 0.65); border: 1px solid var(--border); border-radius: 12px; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .settings-group h4 { margin: 0 0 2px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: #93c5fd; }
  .field { display: flex; flex-direction: column; gap: 5px; }
  .field label { font-size: 12px; color: var(--text); font-weight: 600; }
  .field small { font-size: 11px; color: var(--muted); }
  .field input[type="text"], .field input[type="number"], .field select, .field textarea {
    width: 100%; padding: 8px 10px; border-radius: 9px; border: 1px solid var(--border-strong);
    background: rgba(5, 8, 16, 0.85); color: var(--text); font-size: 13px;
  }
  .limit-row { display: flex; align-items: center; gap: 8px; }
  .check-row { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); cursor: pointer; }
  .banner-warn { margin-top: 12px; padding: 10px 12px; border-radius: 10px; border: 1px solid rgba(245, 158, 11, 0.45); background: rgba(245, 158, 11, 0.12); color: #fde68a; font-size: 12px; }
  .hidden { display: none !important; }
  .toast { position: fixed; right: 18px; bottom: 18px; padding: 10px 14px; border-radius: 10px; background: #0f172a; border: 1px solid var(--border-strong); font-size: 13px; opacity: 0; pointer-events: none; transition: opacity 0.2s ease; z-index: 100; }
  .toast.show { opacity: 1; }
  .toast.err { border-color: rgba(239, 68, 68, 0.55); color: #fecaca; }
  @media (max-width: 900px) {
    .quota-grid, .stepper-track { grid-template-columns: 1fr; }
    .step-conn { transform: rotate(90deg); height: 22px; }
  }
  @media (max-width: 860px) {
    .app-shell { grid-template-columns: 1fr; }
    .sidebar { position: fixed; left: 0; top: 0; bottom: 0; width: 264px; transform: translateX(-100%); transition: transform 0.2s ease; }
    .sidebar.open { transform: translateX(0); }
    .menu-toggle { display: inline-flex; }
    .main-content { padding: 16px; }
  }
  `;
}
