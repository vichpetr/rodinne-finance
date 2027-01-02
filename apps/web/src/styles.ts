export const CSS = `
.catalog { min-width: 0; overflow-wrap: anywhere; }
.catalog .table-wrap { max-width: 100%; margin: 12px 0; }
.catalog table { min-width: 60rem; table-layout: fixed; }
.catalog th { width: 20rem; }
.catalog input, .catalog select { max-width: 100%; min-width: 0; width: 100%; }
.catalog label { display: flex; flex-direction: column; gap: 6px; }
.catalog form { margin: 12px 0; }
.catalog-cell { max-height: 10rem; overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; }
.catalog-cell:focus-visible, .catalog .table-wrap:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

.cat-page { max-width: 980px; margin: 0 auto; min-width: 0; overflow-wrap: anywhere; }
.cat-head { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-end; justify-content: space-between; }
.cat-head h1 { margin-bottom: 4px; }
.cat-head p { margin: 0; }
.cat-head .button { min-height: 44px; }
.cat-toolbar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; margin: 20px 0 12px; }
.cat-tabs { display: flex; flex-wrap: wrap; gap: 4px; background: var(--border); padding: 4px; border-radius: 10px; }
.page-tabs { width: fit-content; margin: 4px 0 12px; }
.cat-tab { padding: 7px 14px; border-radius: 7px; color: var(--text); text-decoration: none; min-height: 36px; display: inline-flex; align-items: center; gap: 6px; }
.cat-tab.active { background: var(--surface); font-weight: 600; box-shadow: 0 1px 2px #0002; }
.cat-search { display: flex; gap: 8px; }
.cat-search input { min-width: 0; width: 14rem; }
.cat-tree { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); overflow-x: auto; }
.cat-row { display: grid; grid-template-columns: minmax(14rem, 1fr) 7rem 8rem 8.5rem; gap: 12px; align-items: center; padding: 4px 16px; min-height: 46px; border-bottom: 1px solid var(--border); min-width: 40rem; }
.cat-row .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.cat-header { min-height: 36px; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); font-weight: 600; }
.cat-row:hover, .cat-node > summary:hover > .cat-row { background: color-mix(in srgb, var(--accent) 12%, transparent); }
.cat-row:hover .cat-label strong, .cat-row:hover .cat-label { color: var(--accent); }
.cat-node > summary { list-style: none; cursor: pointer; }
.cat-node > summary::-webkit-details-marker { display: none; }
.cat-label { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cat-row.d1 .cat-label { padding-left: 26px; } .cat-row.d2 .cat-label { padding-left: 52px; } .cat-row.d3 .cat-label { padding-left: 78px; } .cat-row.d4 .cat-label { padding-left: 104px; }
.cat-chevron, .cat-spacer { width: 20px; height: 20px; flex: none; display: inline-flex; align-items: center; justify-content: center; }
.cat-chevron::before { content: ''; width: 7px; height: 7px; border-right: 2px solid var(--muted); border-bottom: 2px solid var(--muted); transform: rotate(-45deg); transition: transform .15s; }
.cat-node[open] > summary .cat-chevron::before { transform: rotate(45deg); }
.cat-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent); flex: none; }
.cat-dot.sub { border-radius: 3px; opacity: .5; }
.cat-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cat-name.top { font-weight: 600; }
.cat-kids { font-size: .8rem; white-space: nowrap; }
.cat-actions { display: flex; justify-content: flex-end; gap: 2px; }
.cat-actions .icon-only { opacity: .7; }
.cat-row:hover .cat-actions .icon-only, .cat-actions .icon-only:focus-visible { opacity: 1; }
.cat-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.cat-rename { display: flex; flex: 1; gap: 6px; align-items: center; min-width: 0; }
.cat-rename input { flex: 1; min-width: 0; font: inherit; padding: 6px 8px; border: 1px solid var(--accent); border-radius: 6px; background: var(--surface); color: var(--text); }
.cat-empty { padding: 16px; margin: 0; }
.cat-archived { margin-top: 16px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 16px; }
.cat-archived summary { cursor: pointer; color: var(--muted); }
.cat-dialog { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 24px; max-width: 560px; box-shadow: 0 10px 30px #0001; }
.cat-dialog h1 { font-size: 1.3rem; }
.cat-dialog form.stack { max-width: none; }
.cat-choice { display: flex; gap: 10px; align-items: flex-start; padding: 12px; border: 1px solid var(--border); border-radius: 10px; margin-bottom: 8px; }
.cat-choice:has(input:checked) { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 7%, transparent); }
.cat-choice > span { display: flex; flex-direction: column; gap: 6px; min-width: 0; flex: 1; }
.cat-choice input[type='radio'] { margin-top: 4px; }
.cat-choice select { width: 100%; }
.cat-warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 10%, transparent); border-radius: 8px; padding: 8px 10px; font-size: .9rem; }
.cat-buttons { display: flex; flex-wrap: wrap; gap: 10px; justify-content: flex-end; margin-top: 16px; }
.cat-buttons > * { min-height: 44px; }
.cat-diff .cat-row { grid-template-columns: minmax(12rem, 1fr) minmax(12rem, 1fr); min-width: 0; }
.cat-map .cat-row { grid-template-columns: minmax(10rem, 1fr) minmax(10rem, 1fr) 6rem; min-width: 0; }
.diff-note { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; font-size: .9rem; min-width: 0; }
.diff-badge { border-radius: 999px; padding: 1px 10px; font-size: .75rem; font-weight: 600; white-space: nowrap; }
.diff-new { background: var(--ok-bg); color: var(--ok-text); }
.diff-renamed, .diff-restored { background: var(--info-bg); color: var(--info-text); }
.diff-moved { background: var(--warn-bg); color: var(--warn-text); }
.diff-archived, .diff-removed { background: var(--error-bg); color: var(--error-text); }
.diff-gone { text-decoration: line-through; color: var(--muted); }
.diff-gain { font-size: .85rem; color: var(--ok-text); }
.cat-row.diff-changed { box-shadow: inset 3px 0 0 var(--accent); }
.diff-lead { font-size: 1.1rem; margin: 16px 0 8px; }
.diff-actions { display: flex; flex-wrap: wrap; gap: 10px; margin: 12px 0 4px; }
.diff-page .diff-actions form { margin: 0; }
.diff-actions button { min-height: 44px; }
.diff-dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; }
.diff-dl dt { color: var(--muted); }
.diff-dl dd { margin: 0; }
@media (max-width: 640px) {
  .cat-row { grid-template-columns: minmax(0, 1fr) auto 7.5rem; min-width: 0; padding: 4px 8px; gap: 8px; }
  .cat-row > .num:nth-child(3), .cat-kids { display: none; }
  .cat-row.d1 .cat-label { padding-left: 14px; } .cat-row.d2 .cat-label { padding-left: 28px; } .cat-row.d3 .cat-label { padding-left: 42px; } .cat-row.d4 .cat-label { padding-left: 56px; }
  .cat-search { flex: 1; }
  .cat-diff .cat-row, .cat-map .cat-row { grid-template-columns: minmax(0, 1fr); }
  .cat-search input { width: auto; flex: 1; }
}

.documents { min-width: 0; overflow-wrap: anywhere; }
.documents .table-wrap { max-width: 100%; }
.documents table { table-layout: fixed; }
.documents .document-list { min-width: 48rem; }
.documents .document-list th:nth-child(1) { width: 20rem; }
.documents .document-list th:nth-child(2) { width: 12rem; }
.documents .document-list th:nth-child(3) { width: 16rem; }
.documents .document-missing { min-width: 64rem; }
.documents .document-missing th:nth-child(1) { width: 20rem; }
.documents .document-missing th:nth-child(2) { width: 12rem; }
.documents .document-missing th:nth-child(3) { width: 22rem; }
.documents .document-missing th:nth-child(4) { width: 10rem; }
.documents input, .documents select { max-width: 100%; min-width: 0; }
.documents li { margin-bottom: 1rem; }
.documents .filters { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; }
.documents .filters label { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.documents .filters label.check { flex-direction: row; align-items: center; align-self: center; gap: 8px; white-space: nowrap; }
.documents .table-wrap:focus-visible { outline: 3px solid var(--accent); }
.document-review table { min-width: 56rem; table-layout: fixed; }
.document-review th:first-child { width: 12rem; }
.document-review th:not(:first-child) { width: 22rem; }
.document-review td { overflow-wrap: anywhere; }
.document-cell-content { max-height: 10rem; max-width: 100%; min-width: 0; overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; }
.document-cell-content:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

:root {
  color-scheme: light dark;
  --bg: #fafafb;
  --surface: #ffffff;
  --text: #1e1c22;
  --muted: #67636e;
  --border: #e7e6ea;
  --border-row: #efedef;
  --accent: #7a3410;
  --accent-text: #ffffff;
  --ok: #2f8553;
  --warn: #9a6200;
  --error: #c23b46;
  --radius: 12px;
  --series-1: #3d8fd6;
  --series-2: #e3843a;
  --series-3: #1f7a4d;
  --bar: #ebaa00;
  --grid: #ecebec;
  --rail: #ffffff;
  --hover: #f5f4f7;
  --nav-text: #57535e;
  --nav-label: #75717c;
  --nav-active-bg: #fff0bd;
  --nav-active-text: #4a2412;
  --badge-bg: #7a3410;
  --badge-text: #ffffff;
  --btn-primary-bg: #7a3410;
  --btn-primary-text: #ffffff;
  --btn-secondary-bg: #ffffff;
  --btn-secondary-border: #e2e0e2;
  --btn-danger-bg: #c23b46;
  --btn-reject-border: #ebb3b8;
  --ok-bg: #e4f3ea; --ok-border: #b5dcc4; --ok-text: #1d5a37;
  --info-bg: #e4e9f6; --info-border: #b7c4e6; --info-text: #2c3f73;
  --warn-bg: #fdf3dc; --warn-border: #ecd39a; --warn-text: #5c3b00;
  --error-bg: #fcebed; --error-border: #f0c0c5; --error-text: #7c1d27;
  --tip-bg: #242424;
  --tip-text: #faf9fa;
  --chip-claude-bg: #ece9f8; --chip-claude-text: #4f3d8f;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161412;
    --surface: #1f1c19;
    --text: #f0ebe5;
    --muted: #aea69c;
    --border: #37312b;
    --accent: #ffd35c;
    --accent-text: #2b1409;
    --border-row: #2b2622;
    --nav-label: #9a9187;
    --ok: #6cc28e;
    --warn: #e0a84a;
    --error: #f08b84;
    --series-1: #338ced;
    --series-2: #e76624;
    --series-3: #2fa36f;
    --bar: #ffcf33;
    --grid: #2b2622;
    --rail: #1a1715;
    --rail-border: #2b2622;
    --hover: #28231f;
    --nav-text: #d8d1c8;
    --nav-active-bg: #3d2f12;
    --nav-active-text: #ffe08a;
    --badge-bg: #ffcf33;
    --badge-text: #2b1409;
    --btn-primary-bg: #ffcf33;
    --btn-primary-text: #2b1409;
    --btn-secondary-bg: #2a2521;
    --btn-secondary-border: #433c35;
    --btn-danger-bg: #c9473f;
    --btn-reject-border: #5a2a28;
    --ok-bg: #17352a; --ok-border: #2f6f5e; --ok-text: #bfe8d2;
    --info-bg: #16263b; --info-border: #2c4f7a; --info-text: #c4dcf7;
    --warn-bg: #3a2d14; --warn-border: #7a5a1e; --warn-text: #f3d9a6;
    --error-bg: #3a1b1b; --error-border: #7a2f2b; --error-text: #f6c4c0;
    --tip-bg: #f0ebe5;
    --tip-text: #161412;
    --chip-claude-bg: #2a2140; --chip-claude-text: #d7c8f5;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: 13px/1.5 Roboto, system-ui, -apple-system, 'Segoe UI', sans-serif;
  -webkit-font-smoothing: antialiased;
}
a { color: var(--accent); }
.topbar {
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}
.topbar-inner {
  max-width: 1600px;
  margin: 0 auto;
  padding: 12px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.brand { display: inline-flex; align-items: center; gap: 9px; color: var(--text); text-decoration: none; }
.brand-mark { width: 32px; height: 32px; flex: none; }
.brand-text { display: grid; gap: 4px; }
.brand-word { height: 15px; width: auto; display: block; justify-self: start; fill: currentColor; }
.brand-sub { font-size: 10.5px; line-height: 1; color: var(--muted); white-space: nowrap; }
main { max-width: 1600px; margin: 0 auto; padding: 24px; }
[hidden] { display: none !important; }
.topbar .user-actions { gap: 10px; }
.topbar .user-actions .muted { font-size: 0.9rem; }
.icon { flex: none; }

.skip-link { position: absolute; left: -999px; top: 8px; z-index: 50; background: var(--surface); padding: 8px 12px; border-radius: 8px; }
.skip-link:focus { left: 8px; }

body.app { min-height: 100vh; display: flex; flex-direction: column; }
.app-topbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 8px 16px; min-height: 56px; position: sticky; top: 0; z-index: 30; }
.app-topbar .spacer { flex: 1; }
.app-topbar .brand { margin-right: 6px; }
.icon-btn { width: 40px; height: 40px; border: 0; border-radius: 8px; background: transparent; color: var(--text); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; padding: 0; }
.icon-btn:hover, .nav-item:hover, .switcher-item:hover, .switcher > summary:hover, .pick-item:hover { background: var(--hover); }
:where(a, button, summary, .icon-btn):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.menu-open { position: absolute; opacity: 0; width: 1px; height: 1px; pointer-events: none; }
.menu-burger { display: none; }
.menu-open:focus-visible ~ .app-topbar .menu-burger { outline: 2px solid var(--accent); outline-offset: 2px; }

.avatar { width: 32px; height: 32px; border-radius: 8px; display: inline-flex; align-items: center; justify-content: center; font-weight: 800; font-size: 12px; flex: none; color: #0f1a16; }
.avatar.lg { width: 44px; height: 44px; border-radius: 11px; font-size: 16px; }
.av-0 { background: #5fb39a; } .av-1 { background: #b39ddb; } .av-2 { background: #f0b46a; } .av-3 { background: #7fb2f0; }
.av-4 { background: #e98f8a; } .av-5 { background: #9ccc65; } .av-6 { background: #f48fb1; } .av-7 { background: #80cbc4; }
.av-1, .av-4, .av-6 { color: #1a1426; }

.switcher { position: relative; }
.switcher > summary { list-style: none; display: inline-flex; align-items: center; gap: 10px; background: var(--bg); border: 1px solid var(--border); border-radius: 10px; padding: 4px 10px 4px 4px; min-height: 40px; cursor: pointer; }
.switcher > summary::-webkit-details-marker { display: none; }
.switcher-text { display: flex; flex-direction: column; align-items: flex-start; line-height: 1.2; min-width: 0; }
.switcher-text small { font-size: 0.75rem; color: var(--muted); }
.switcher-text strong { font-size: 0.9rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 16rem; }
.switcher-panel { position: absolute; top: calc(100% + 8px); left: 0; width: min(340px, calc(100vw - 24px)); background: var(--surface); border: 1px solid var(--border); border-radius: 12px; box-shadow: 0 16px 40px #0003; padding: 8px; z-index: 40; }
.switcher-panel ul { list-style: none; margin: 0; padding: 0; }
.switcher-head { font-size: 0.8rem; color: var(--muted); padding: 6px 10px; margin: 4px 0 0; }
.switcher-current, .switcher-item { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; color: var(--text); text-decoration: none; min-height: 44px; }
.switcher-current .switcher-text { flex: 1; }
.switcher-current > .icon { color: var(--accent); }
.switcher-default { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; border-top: 1px solid var(--border); margin-top: 6px; padding: 10px; }
.switcher-note { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 0.9rem; color: var(--muted); }
.switcher-note .icon { color: var(--accent); }
.switcher-all { display: block; padding: 8px 10px; }

.shell { display: flex; flex: 1; align-items: stretch; min-height: 0; }
.sidebar { flex: none; width: 248px; background: var(--rail); border-right: 1px solid var(--border); padding: 12px 8px; position: sticky; top: 56px; align-self: flex-start; height: calc(100vh - 56px); overflow-y: auto; }
.sidebar ul { list-style: none; margin: 0; padding: 0; }
.nav-group { margin-bottom: 10px; }
.nav-group > summary { list-style: none; display: flex; align-items: center; justify-content: space-between; color: var(--muted); font-size: 0.75rem; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; padding: 8px 10px; min-height: 32px; cursor: pointer; border-radius: 6px; }
.nav-group > summary::-webkit-details-marker { display: none; }
.nav-group:not([open]) > summary .icon { transform: rotate(-90deg); }
.nav-item { display: flex; align-items: center; gap: 12px; border-radius: 8px; min-height: 40px; margin: 1px 0; padding: 0 10px; font-size: 0.93rem; color: var(--nav-text); text-decoration: none; }
.nav-item.active { background: var(--nav-active-bg); color: var(--nav-active-text); font-weight: 600; }
.nav-item.disabled { color: var(--muted); opacity: .7; cursor: default; }
.nav-item.disabled:hover { background: transparent; }
.nav-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav-soon { font-size: 0.7rem; border: 1px solid var(--border); border-radius: 999px; padding: 0 6px; }
.nav-badge { background: var(--badge-bg); color: var(--badge-text); font-size: 0.75rem; font-weight: 700; border-radius: 9px; padding: 0 7px; min-width: 20px; text-align: center; }
.scrim { display: none; }
.approvals-bar { display: flex; flex-wrap: wrap; gap: 12px; justify-content: space-between; align-items: center; margin: 12px 0; }
.seg-tabs { display: flex; gap: 4px; background: var(--surface); border: 1px solid var(--border); padding: 4px; border-radius: 10px; }
.seg-tabs a { padding: 6px 14px; border-radius: 7px; color: var(--muted); text-decoration: none; font-weight: 600; min-height: 32px; display: inline-flex; align-items: center; }
.seg-tabs a[aria-current] { background: var(--nav-active-bg); color: var(--nav-active-text); }
.chip-filter { display: flex; flex-wrap: wrap; gap: 6px; }
.chip-filter a { border: 1px solid var(--border); border-radius: 999px; padding: 4px 12px; color: var(--text); text-decoration: none; font-size: 0.9rem; min-height: 32px; display: inline-flex; align-items: center; gap: 4px; }
.chip-filter a[aria-current] { background: var(--nav-active-bg); border-color: var(--accent); color: var(--nav-active-text); font-weight: 600; }
.approval-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
.approval-item { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; }
.approval-body { flex: 1 1 380px; min-width: 0; }
.approval-select { flex: none; width: 18px; height: 18px; margin: 0; }
.bulk-all { display: inline-flex; align-items: center; gap: 6px; }
.approval-meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 4px; font-size: 0.8rem; color: var(--muted); }
.approval-title { font-weight: 600; overflow-wrap: anywhere; }
.approval-detail { font-size: 0.85rem; color: var(--muted); }
.chip { border-radius: 999px; padding: 1px 10px; font-size: 0.75rem; font-weight: 600; }
.chip-rule { background: var(--info-bg); color: var(--info-text); }
.chip-claude { background: var(--chip-claude-bg); color: var(--chip-claude-text); }
.chip-app { background: var(--btn-secondary-bg); color: var(--text); }
.chip-tag { background: transparent; border: 1px solid var(--border); color: var(--muted); font-weight: 500; display: inline-flex; align-items: center; gap: 2px; }
.chip-tag.archived { border-style: dashed; }
.chip-tag button { background: none; border: 0; padding: 0 2px; min-height: 0; color: inherit; cursor: pointer; font-size: 0.85rem; line-height: 1; }
.tx-tags { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; margin-top: 4px; }
.tx-tags select { font-size: 0.8rem; padding: 0 4px; min-height: 0; width: auto; max-width: 12em; }
.tag-filter { border: 0; padding: 0; margin: 0; display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; }
.rules-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
.admin { max-width: 1100px; margin: 0 auto; }
.admin-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 6px; }
.admin-head h1 { margin: 0; }
form.stack { display: grid; gap: 12px; max-width: 520px; }
form.stack label { display: grid; gap: 4px; }
.switcher-admin { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-top: 1px solid var(--border); }
.rules-head h1 { margin: 0; }
.pending-bar { display: flex; gap: 10px; align-items: center; background: var(--warn-bg); border: 1px solid var(--warn-border); color: var(--warn-text); border-radius: 10px; padding: 12px 14px; margin-bottom: 14px; text-decoration: none; font-weight: 600; }
.pending-bar .grow { flex: 1; }
.rules-table table { min-width: 760px; }
.rule-actions .actions { justify-content: flex-end; align-items: flex-start; }
.rule-actions .confirm-panel { text-align: left; white-space: normal; width: 280px; }
.muted.small, p.small { font-size: 0.85rem; }
fieldset.rule-part { border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 14px; margin: 0; display: flex; flex-direction: column; gap: 12px; }
fieldset.rule-part legend { font-weight: 600; padding: 0 4px; }
form.stack label > span:has(.tip) { display: inline-flex; align-items: center; gap: 2px; min-height: 0; }
body.app main { flex: 1; min-width: 0; max-width: none; margin: 0; padding: 22px 32px 80px; }
body.app main > * { max-width: none; }
body.app main > .cat-page { max-width: 980px; }
body.app main p { max-width: 140ch; }
.crumbs { font-size: 0.85rem; color: var(--muted); margin-bottom: 6px; }
.crumbs a { color: var(--muted); }
.crumbs .sep { margin: 0 2px; }

@media (min-width: 901px) {
  .rail-collapsed .sidebar { width: 64px; }
  .rail-collapsed .nav-label, .rail-collapsed .nav-soon { display: none; }
  .rail-collapsed .nav-group > summary { font-size: 0; min-height: 0; padding: 0; height: 1px; background: var(--border); margin: 8px 10px; pointer-events: none; }
  .rail-collapsed .nav-group > summary .icon { display: none; }
  .rail-collapsed .nav-item { justify-content: center; padding: 0; position: relative; }
  .rail-collapsed .nav-badge { position: absolute; top: 2px; right: 2px; font-size: 0.65rem; padding: 0 4px; min-width: 16px; }
}
@media (max-width: 900px) {
  .rail-toggle { display: none !important; }
  .menu-burger { display: inline-flex; }
  .app-topbar .brand-text { display: none; }
  .switcher-text strong { max-width: 9rem; }
  .topbar .user-actions .muted { display: none; }
  .sidebar { position: fixed; top: 0; left: 0; bottom: 0; height: auto; width: min(300px, 85vw); z-index: 45; transform: translateX(-105%); visibility: hidden; transition: transform .2s, visibility .2s; }
  .menu-open:checked ~ .shell .sidebar { transform: none; visibility: visible; box-shadow: 0 0 40px #0005; }
  .menu-open:checked ~ .shell .scrim { display: block; position: fixed; inset: 0; background: #0006; z-index: 44; }
  body.app main { padding: 16px 14px 60px; }
}
@media (prefers-reduced-motion: reduce) { .sidebar { transition: none; } }

.pick { max-width: 560px; margin: 40px auto; }
.pick-list { list-style: none; margin: 0 0 18px; padding: 0; display: grid; gap: 10px; }
.pick-item { display: flex; width: 100%; align-items: center; gap: 14px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 16px; color: var(--text); text-align: left; min-height: 72px; }
.pick-item strong { font-size: 1.05rem; }

h1 { font-size: 1.6rem; margin: 0 0 16px; letter-spacing: -0.01em; }
h2 { font-size: 1.15rem; margin: 24px 0 8px; }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 16px 20px;
  margin-bottom: 16px;
}
.muted { color: var(--muted); }
.summary-preview h1 { font-size: 1.3rem; }
.summary-preview h2 { font-size: 1.05rem; margin: 18px 0 6px; }
.summary-intro { color: var(--muted); }
.summary-badge { font-weight: normal; color: var(--warn); }
.summary-unavailable .summary-badge { color: var(--muted); }
.dropzone {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: flex-start;
  border: 2px dashed var(--border);
  border-radius: var(--radius);
  padding: 20px;
  margin-bottom: 12px;
  cursor: pointer;
}
.dropzone.dragging { border-color: var(--accent); background: var(--bg, transparent); }
.message-text { white-space: pre-wrap; max-height: 24rem; overflow: auto; }
ul.links { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
ul.links a {
  display: block;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 12px 16px;
  text-decoration: none;
  color: var(--text);
  font-weight: 550;
}
ul.links a:hover { border-color: var(--accent); }
form.inline { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
form.tx-edit { gap: 6px; }
form.tx-edit select { max-width: 220px; }
button, .button {
  font: inherit;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  background: var(--btn-primary-bg);
  color: var(--btn-primary-text);
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 0 14px;
  cursor: pointer;
  text-decoration: none;
  line-height: 1.2;
}
button:hover, .button:hover { filter: brightness(1.06); }
button:disabled { opacity: .6; cursor: default; filter: none; }
button.secondary, .button.secondary { background: var(--btn-secondary-bg); color: var(--text); border-color: var(--btn-secondary-border); }
button.danger, .button.danger { background: var(--btn-danger-bg); color: #fff; }
button.reject, .button.reject { background: transparent; color: var(--error); border-color: var(--btn-reject-border); }
button.reject:hover, .button.reject:hover { background: color-mix(in srgb, var(--error) 8%, transparent); filter: none; }
button.link { background: transparent; color: inherit; font-weight: 600; text-decoration: underline; padding: 0 4px; min-height: 0; border: 0; }
.icon-only { width: 40px; padding: 0; position: relative; }
[data-tip] { position: relative; }
[data-tip]:hover::after, [data-tip]:focus-visible::after { content: attr(data-tip); position: absolute; bottom: calc(100% + 6px); right: 0; background: var(--tip-bg); color: var(--tip-text); font-size: .8rem; font-weight: 500; line-height: 1.3; padding: 5px 8px; border-radius: 6px; white-space: nowrap; pointer-events: none; z-index: 55; }
details.confirm { display: inline-block; position: relative; }
details.confirm > summary { list-style: none; }
details.confirm > summary::-webkit-details-marker { display: none; }
dialog.modal { max-width: 520px; width: calc(100% - 32px); border: 1px solid var(--error-border); border-radius: 12px; padding: 20px 22px; background: var(--surface); color: inherit; box-shadow: 0 12px 40px #0004; }
th.select, td.select { width: 1%; }
.bulk-bar { align-items: center; margin: 8px 0; }
body.app main > dialog.modal { max-width: 520px; }
dialog.modal::backdrop { background: #0006; }
dialog.modal h2 { margin-top: 0; }
dialog.modal.modal-confirm { border-color: var(--border); }
.confirm-panel { margin-top: 8px; max-width: 360px; background: var(--surface); border: 1px solid var(--error-border); border-radius: 10px; box-shadow: 0 6px 18px #0002; padding: 12px 14px; }
details.confirm[open] { display: block; }
.confirm-panel p { margin: 0 0 10px; font-weight: 400; }
.confirm-panel form { margin: 0; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

.toasts { display: flex; flex-direction: column; gap: 8px; margin: 12px 16px 0; }
.toasts:empty { display: none; }
@media (scripting: enabled) {
  .toasts { position: fixed; right: 16px; top: 16px; margin: 0; width: min(420px, calc(100vw - 32px)); max-height: 60vh; overflow-y: auto; z-index: 60; }
  .toast { box-shadow: 0 8px 24px #0003; }
}
.toast, .callout { display: flex; gap: 10px; align-items: flex-start; border: 1px solid; border-radius: 10px; padding: 11px 14px; overflow-wrap: anywhere; }
.toast > .icon, .callout > .icon { margin-top: 2px; }
.toast-text { flex: 1; min-width: 0; }
.toast-action form { margin: 0; display: inline; }
.toast-action button, .toast-action a { background: transparent; border: 0; color: inherit; font-weight: 700; text-decoration: underline; padding: 0; min-height: 0; }
.toast-close { background: transparent; border: 0; color: inherit; min-height: 0; width: 28px; height: 28px; padding: 0; font-size: 1.2rem; line-height: 1; margin: -3px -6px 0 0; }
.toast-close:hover { background: #0000001a; filter: none; }
.toast-success, .callout-success { background: var(--ok-bg); border-color: var(--ok-border); color: var(--ok-text); }
.toast-info, .callout-info { background: var(--info-bg); border-color: var(--info-border); color: var(--info-text); }
.toast-warning, .callout-warning { background: var(--warn-bg); border-color: var(--warn-border); color: var(--warn-text); }
.toast-error, .callout-error { background: var(--error-bg); border-color: var(--error-border); color: var(--error-text); }
.callout { margin: 0 0 16px; }
.callout p { margin: 0; }
.callout a { color: inherit; font-weight: 600; }

.tip { position: relative; display: inline-flex; vertical-align: middle; }
.tip-btn { background: transparent; color: var(--muted); border: 0; padding: 0; min-height: 0; width: 30px; height: 30px; border-radius: 50%; }
.tip-btn:hover { color: var(--text); background: var(--hover); filter: none; }
.tip-body { display: none; position: absolute; top: calc(100% + 6px); left: -8px; width: max-content; max-width: min(380px, 80vw); background: var(--tip-bg); color: var(--tip-text); font-size: .86rem; font-weight: 400; line-height: 1.45; letter-spacing: normal; text-transform: none; padding: 9px 11px; border-radius: 7px; box-shadow: 0 8px 24px #0003; z-index: 50; text-align: left; white-space: normal; }
.tip-body a { color: inherit; font-weight: 600; }
.tip:hover .tip-body, .tip-btn:focus-visible + .tip-body, .tip.open .tip-body { display: block; }

.save-state { display: inline-flex; align-items: center; gap: 4px; font-size: .85rem; color: var(--muted); }
.save-state[data-state='saved'] { color: var(--ok); }
.save-state[data-state='error'] { color: var(--error); }
.save-state .icon { margin: 0; }
@media (max-width: 1100px) { .col-person { display: none; } }
input[type='file'] { font: inherit; }
.table-wrap { overflow-x: auto; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
table { width: 100%; border-collapse: collapse; }
td.wrap { overflow-wrap: anywhere; min-width: 10ch; }
th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); font-weight: 600; }
tr:last-child td { border-bottom: 0; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.nowrap { white-space: nowrap; }
.badge { display: inline-block; font-size: 0.8rem; font-weight: 600; padding: 1px 8px; border-radius: 999px; border: 1px solid currentColor; }
.badge.imported, .badge.processed { color: var(--ok); }
.badge.needs_review, .badge.quarantined, .badge.sender_not_allowed, .badge.no_pdf { color: var(--warn); }
.badge.failed, .badge.error { color: var(--error); }
.address { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 6px 0 12px; }
.address code { font-size: 1.05rem; user-select: all; background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 8px 12px; overflow-wrap: anywhere; }
.badge.received, .badge.parsed { color: var(--muted); }
.error-text { color: var(--error); font-size: 0.9rem; }
form.filters { margin: 16px 0 12px; }
details.filter-panel { margin: 16px 0 12px; }
details.filter-panel > summary { list-style: none; display: flex; align-items: center; gap: 12px; padding: 10px 14px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); cursor: pointer; min-height: 56px; }
details.filter-panel > summary::-webkit-details-marker { display: none; }
details.filter-panel > summary:hover { background: var(--hover); }
.fp-head { display: flex; flex-direction: column; min-width: 0; flex: 1; }
.fp-title { font-weight: 600; }
.fp-summary { color: var(--muted); font-size: 0.875rem; overflow-wrap: anywhere; }
.fp-chevron { display: inline-flex; color: var(--muted); }
details.filter-panel[open] > summary .fp-chevron { transform: rotate(180deg); }
/* Lišta filtrů (jednotná na všech stránkách): kompaktní pole velká podle obsahu v jedné řadě, na užším displeji se zalomí. */
form.filter-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; margin: 12px 0; font-size: 12px; }
details.filter-panel > form.filter-bar { margin: 6px 0 0; padding: 8px 10px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
.filter-bar select, .filter-bar input:where(:not([type]), [type='text'], [type='search'], [type='date'], [type='month'], [type='number']), .filter-bar button, .filter-bar details.period > summary { width: auto; min-width: 0; min-height: 30px; padding: 0 8px; font: inherit; font-size: 12px; border-radius: 6px; }
.filter-bar select { field-sizing: content; max-width: 16rem; text-overflow: ellipsis; }
.filter-bar > input[type='search'] { width: 12rem; }
.filter-bar input[type='date'], .filter-bar input[type='month'] { padding: 0 4px; }
.filter-bar input[type='number'] { width: 5.5rem; }
.filter-bar label { display: inline-flex; align-items: center; gap: 4px; margin: 0; font-weight: 400; color: var(--muted); white-space: nowrap; }
.filter-bar label > input, .filter-bar label > select { color: var(--text); }
.filter-bar label.fb-check, .filter-bar label.check { color: var(--text); }
.filter-bar .period-field { display: inline-flex; }
.filter-bar .fb-clear { white-space: nowrap; }
.filter-bar fieldset { flex-basis: 100%; margin: 0; padding: 4px 8px 6px; border: 1px solid var(--border); border-radius: 6px; display: flex; flex-wrap: wrap; gap: 4px 14px; }
.filter-bar fieldset legend { padding: 0 4px; color: var(--muted); }
.filter-bar.fb-auto .fb-submit { position: absolute; width: 1px; height: 1px; min-height: 0; padding: 0; overflow: hidden; clip: rect(0 0 0 0); border: 0; }
@media (max-width: 700px) {
  .filter-bar > input[type='search'], .filter-bar > .tx-search { flex: 1 1 100%; width: auto; }
  .filter-bar > .tx-search input { width: 100%; }
  .filter-bar select { max-width: calc(100vw - 48px); }
}
@media (max-width: 700px) and (pointer: coarse) { .filter-bar select, .filter-bar input:not([type='checkbox']) { font-size: 16px; } }
.filter-actions { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; }
details.period { position: relative; }
details.period > summary { list-style: none; display: flex; align-items: center; gap: 8px; min-height: 34px; padding: 5px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text); font-weight: 400; cursor: pointer; }
details.period > summary::-webkit-details-marker { display: none; }
details.period[open] > summary { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.period-pop { position: absolute; z-index: 40; top: calc(100% + 6px); left: 0; width: max-content; max-width: min(360px, calc(100vw - 32px)); background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: 0 8px 24px #0003; padding: 14px; display: flex; flex-direction: column; gap: 12px; font-weight: 400; }
.period-dates { display: flex; flex-wrap: wrap; gap: 12px; }
.period-dates label { display: flex; flex-direction: column; gap: 4px; font-weight: 550; }
.period-dates input { font: inherit; padding: 5px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text); min-height: 34px; }
.period-presets { display: flex; flex-wrap: wrap; gap: 8px; }
.period-presets button { min-height: 34px; padding: 4px 12px; font-weight: 500; }
.period-presets button[aria-pressed='true'] { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
@media (max-width: 560px) { .period-pop { position: static; margin-top: 6px; width: auto; max-width: none; box-shadow: none; } }
select, input:where(:not([type]), [type='text'], [type='search'], [type='email'], [type='password'], [type='date'], [type='number']) { font: inherit; padding: 5px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text); min-height: 34px; }
form.stack { display: flex; flex-direction: column; gap: 12px; max-width: 720px; }
form.stack label { display: flex; flex-direction: column; gap: 4px; font-weight: 550; }
form.stack label.check { flex-direction: row; align-items: center; gap: 8px; font-weight: 400; }
form.stack .row { display: flex; flex-wrap: wrap; gap: 12px; }
form.stack .row label { flex: 1 1 160px; }
form.stack input:not([type='checkbox']), form.stack select { font: inherit; padding: 6px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text); }
label.check { display: inline-flex; align-items: center; gap: 6px; }
.modules { display: inline-flex; flex-wrap: wrap; gap: 4px 12px; }
td.neg { color: var(--error); }
td.pos { color: var(--ok); }
tr.muted td { color: var(--muted); }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin: 16px 0; }
.tile { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 16px; }
.tile .hero { font-size: 1.5rem; font-weight: 650; margin: 4px 0; font-variant-numeric: tabular-nums; }
a.tile-link { display: block; color: var(--text); text-decoration: none; }
a.tile-link:hover { border-color: var(--accent); }
a.tile-link:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.tile-label { color: var(--muted); }
.tile-warn { border-color: var(--warn-border); }
.tile-warn .tile-label { color: var(--warn); }
.overview .tiles { margin-top: 0; }
.tile-error { border-color: var(--error-border); }
.tile-error .tile-label { color: var(--error); }
.tile-zero { opacity: .7; }
a.tile-link[aria-current] { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
.review-links { display: flex; flex-wrap: wrap; gap: 4px 12px; }
.overview-tiles { grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); }
.overview-tiles .hero { overflow-wrap: anywhere; }
.overview-grid { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start; }
.overview-card { flex: 1 1 360px; min-width: 0; margin: 0; }
.overview-card h2 { margin: 0 0 10px; }
.overview-card h3 { font-size: 1rem; margin: 16px 0 6px; }
.overview-head { display: flex; flex-wrap: wrap; gap: 8px; justify-content: space-between; align-items: baseline; }
.overview-month { grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); margin: 0; }
.overview-month .tile { min-width: 0; overflow-wrap: anywhere; border: 0; padding: 0; background: transparent; }
.overview-month .hero { font-size: 1.2rem; }
.attention { list-style: none; margin: 0; padding: 0; }
.attention-item { display: flex; gap: 10px; align-items: center; padding: 10px 8px; border-radius: 8px; color: var(--text); text-decoration: none; min-height: 44px; }
.attention-item:hover { background: var(--hover); }
.attention-text { flex: 1; }
.attention-open { color: var(--accent); font-weight: 600; }
.dot { width: 8px; height: 8px; border-radius: 4px; flex: none; }
.dot-warn { background: var(--warn); }
.dot-error { background: var(--error); }
.dot-info { background: var(--series-1); }
.recent-imports { margin: 0; padding-left: 18px; display: grid; gap: 4px; }
figure.chart { margin: 16px 0; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px; }
figure.chart figcaption { font-weight: 600; margin-bottom: 4px; }
figure.chart svg { width: 100%; height: auto; max-height: 520px; display: block; }
.report-charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 760px), 1fr)); gap: 0 16px; }
figure.chart .grid { stroke: var(--grid); stroke-width: 1; }
figure.chart .grid.zero { stroke: var(--muted); }
figure.chart .tick { fill: var(--muted); font-size: 10px; }
.s-income { fill: var(--series-1); background: var(--series-1); }
.s-expense { fill: var(--series-2); background: var(--series-2); }
.s-investment { fill: var(--series-3); background: var(--series-3); }
figure.chart path:hover { opacity: 0.8; }
.legend { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 0.875rem; color: var(--muted); margin-bottom: 4px; }
.legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; vertical-align: -1px; }
table.bars .bar-col { width: 30%; min-width: 80px; }
.hbar { display: block; height: 10px; border-radius: 0 4px 4px 0; min-width: 2px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
@media (max-width: 640px) { table.bars .bar-col { display: none; } }
.change-preview { min-width: 0; overflow-wrap: anywhere; }
.change-json { max-width: 100%; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; overflow-x: auto; }
.pager { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; margin: 12px 0; }
.reports { min-width: 0; overflow-wrap: anywhere; }
.reports .filters label { min-width: 0; max-width: 100%; }
.reports .filters input, .reports .filters select { min-width: 0; max-width: 100%; }
.reports .table-wrap { max-width: 100%; overflow-x: auto; }
.reports .table-wrap table { min-width: 640px; }
.reports .tile { min-width: 0; }
.reports .report-chart-scroll { max-width: 100%; overflow-x: auto; }
.reports .report-chart-scroll svg { min-width: 960px; }
.reports figure.chart .tick { font-size: 12px; }
.reports .report-chart-hint { display: none; }
@media (max-width: 1000px) { .reports .report-chart-hint { display: block; } }

.reports .report-label { width: 14rem; min-width: 14rem; }
.reports .report-label.report-period { width: 7rem; min-width: 7rem; white-space: nowrap; }
.reports .report-name { display: block; width: 14rem; max-height: 8rem; overflow: auto; overflow-wrap: anywhere; white-space: normal; }
.reports .report-status { display: grid; gap: .25rem; min-width: 14rem; max-width: 20rem; }
.reports .rtree { min-width: 72rem; }
.reports .rt-row { display: grid; grid-template-columns: minmax(16rem, 2fr) repeat(2, minmax(7rem, 1fr)) 5rem minmax(7rem, 1fr) 4rem minmax(14rem, 2fr) minmax(5rem, 1fr); gap: 12px; align-items: center; padding: 6px 12px; border-bottom: 1px solid var(--border); }
.reports .rt-row .num { text-align: right; font-variant-numeric: tabular-nums; }
.reports .rt-head { font-weight: 600; color: var(--muted); }
.reports .rt-label { display: flex; align-items: center; gap: 6px; min-width: 0; }
.reports .rt-label .report-name { width: auto; }
.reports .rt-row.d1 .rt-label { padding-left: 20px; } .reports .rt-row.d2 .rt-label { padding-left: 40px; } .reports .rt-row.d3 .rt-label { padding-left: 60px; } .reports .rt-row.d4 .rt-label { padding-left: 80px; } .reports .rt-row.d5 .rt-label { padding-left: 100px; }
.reports .rt-node > summary { list-style: none; cursor: pointer; }
.reports .rt-node > summary::-webkit-details-marker { display: none; }
.reports .rt-node > summary:hover > .rt-row { background: color-mix(in srgb, var(--accent) 12%, transparent); }
.reports .rt-node[open] > summary .cat-chevron::before { transform: rotate(45deg); }

.tx-edit { display: flex; flex-direction: column; gap: .4rem; min-width: 13rem; }
.tx-edit select { max-width: 22rem; width: 100%; }
.tx-edit [data-save-status] { max-width: 22rem; overflow-wrap: anywhere; }


.investment-evidence { min-width: 0; overflow-wrap: anywhere; }
.investment-evidence .table-wrap { max-width: 100%; }
.investment-evidence td, .investment-evidence th { min-width: 12rem; max-width: 24rem; }
.investment-cell { width: 16rem; max-height: 12rem; overflow: auto; overflow-wrap: anywhere; }

.investment-change { min-width: 0; overflow-wrap: anywhere; }
.investment-review-scroll { max-width: 100%; overflow-x: auto; }
.investment-review-scroll table { min-width: 58rem; }
.investment-review-scroll th:first-child { width: 14rem; min-width: 14rem; }
.investment-review-scroll td { min-width: 22rem; max-width: 28rem; vertical-align: top; }
.investment-change dl { margin: 0; }
.investment-change dd { margin: 0 0 .75rem; }
.investment-change dt { font-weight: 600; }
.investment-change ol { margin: 0; padding-left: 1.25rem; }

/* Přehled investic (RFIN-43): serverové SVG, barvy jen třídami (CSP bez inline stylů) */
.investment-dashboard { min-width: 0; overflow-wrap: anywhere; }
.investment-dashboard .iv-nav { margin: 0 0 8px; }
.investment-dashboard .iv-tiles { grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); }
.investment-dashboard .iv-tiles .hero { font-size: 1.3rem; overflow-wrap: anywhere; }
.investment-dashboard .iv-unknown { font-size: 0.95rem; font-weight: 600; color: var(--warn-text); }
.investment-dashboard .iv-currency { margin-bottom: 0; }
.iv-charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 520px), 1fr)); gap: 0 16px; }
.iv-chart .iv-legend { flex-wrap: wrap; gap: 6px 16px; }
.iv-chart-scroll { max-width: 100%; }
.iv-chart-hint { display: none; }
.iv-chart .tick { font-size: 12px; }
path.iv-line { fill: none; stroke-width: 2.25; stroke-linejoin: round; stroke-linecap: round; }
.iv-dot { stroke-width: 2; }
.iv-dot.iv-hollow { fill: var(--surface); }
.iv-value { stroke: var(--series-1); fill: var(--series-1); background: var(--series-1); }
.iv-invested { stroke: var(--series-2); fill: var(--series-2); background: var(--series-2); }
.iv-line.iv-invested { stroke-dasharray: 7 4; }
.iv-gain { stroke: var(--ok); fill: var(--ok); background: var(--ok); }
.iv-cost { stroke: var(--error); fill: var(--error); background: var(--error); }
rect.iv-bar { stroke: none; }
.iv-other { fill: var(--muted); background: var(--muted); opacity: 0.45; }
.legend i.iv-key.iv-other { opacity: 0.45; }
line.iv-loss { stroke: var(--error); stroke-width: 2.5; }
.iv-loss { background: var(--error); }
.iv-plan { fill: var(--muted); background: var(--muted); }
.iv-gap line { stroke: var(--muted); stroke-width: 2; stroke-dasharray: 3 3; }
.legend i.iv-key.iv-gap { background: repeating-linear-gradient(90deg, var(--muted) 0 2px, transparent 2px 4px); }
.iv-break line { stroke: var(--text); stroke-width: 1.5; stroke-dasharray: 1 4; }
.legend i.iv-key.iv-break { background: repeating-linear-gradient(90deg, var(--text) 0 1px, transparent 1px 4px); }
.legend i.iv-key.iv-plan { clip-path: polygon(50% 0, 100% 100%, 0 100%); border-radius: 0; }
.iv-positions-form input { width: 100%; min-width: 5.5rem; }
.iv-positions-form td:first-child input { min-width: 12rem; }
form.iv-snapshot-form { max-width: none; }
.iv-facts { display: grid; grid-template-columns: minmax(8rem, 14rem) 1fr; gap: 6px 16px; margin: 0; }
.iv-facts dt { color: var(--muted); }
.iv-facts dd { margin: 0; overflow-wrap: anywhere; }
.iv-data { margin: 4px 0 16px; }
.iv-data summary, .iv-comp summary { cursor: pointer; font-weight: 600; min-height: 32px; }
.iv-table { margin: 16px 0; }
.iv-table summary { cursor: pointer; }
.iv-table summary h2 { display: inline; margin: 0; }
.iv-data .table-wrap { max-width: 100%; overflow-x: auto; }
.iv-data table { min-width: 64rem; font-variant-numeric: tabular-nums; }
.investment-dashboard .table-wrap { max-width: 100%; overflow-x: auto; }
.investment-dashboard table { overflow-wrap: normal; }
.investment-dashboard th[scope='row'] { text-transform: none; letter-spacing: normal; font-size: inherit; color: var(--text); font-weight: 600; }
.iv-compare { min-width: 60rem; }
.iv-compare th[scope='row'] { min-width: 11rem; }
.iv-compare td { min-width: 7.5rem; }
.iv-compare td, .iv-compare th { vertical-align: top; }
.iv-comps { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); gap: 8px 16px; }
.iv-comp table { width: 100%; }
.iv-comp td { font-variant-numeric: tabular-nums; }
.iv-share { display: block; height: 6px; background: var(--grid); border-radius: 3px; margin-top: 4px; }
.iv-share-bar { display: block; height: 6px; background: var(--series-1); border-radius: 3px; }
${Array.from({ length: 21 }, (_, i) => `.iv-w${i * 5} { width: ${i * 5}%; }`).join('\n')}
@media (max-width: 640px) {
  .iv-chart-scroll { overflow-x: auto; }
  .iv-chart-scroll svg { min-width: 600px; }
  .iv-chart-hint { display: block; }
  .investment-dashboard .iv-tiles .hero { font-size: 1.15rem; }
}

/* Hotovostní pohyb v Pohybech (RFIN-65) */
form.stack input[type='radio'] { padding: 0; }
.cash-form { max-width: 32rem; }
@media (max-width: 640px) {
  .cash-form button { width: 100%; justify-content: center; }
}

/* Opatrovnictví (RFIN-39): tisknutelný podklad */
.guardianship-sources { margin: 4px 0 0; padding-left: 1.25rem; font-size: .9em; }
.guardianship-narrative p { white-space: pre-wrap; }
@media print {
  .sidebar, .app-topbar, .skip-link, .toasts, .no-print, .guardianship-report form { display: none !important; }
  .guardianship-report details { display: block; }
  .guardianship-report details > summary { display: none; }
  .guardianship-report a { color: inherit; text-decoration: none; }
  .guardianship-report .table-wrap { overflow: visible; }
  .guardianship-report table { font-size: 10pt; }
  .guardianship-report h2 { break-after: avoid; }
}

/* Vzhled podle návrhu 12/2026 (RFIN-83): klidná neutrální plocha, tenké rámečky, menší písmo, víc dat na obrazovce. */
.app-topbar { min-height: 50px; padding: 0 20px; gap: 12px; flex-wrap: nowrap; }
.app-topbar .brand { font-size: 13px; font-weight: 500; letter-spacing: -0.2px; white-space: nowrap; }
.icon-btn { width: 32px; height: 32px; border-radius: 6px; border: 1px solid transparent; }
.icon-btn:hover { border-color: var(--btn-secondary-border); }
.switcher > summary { background: transparent; border-color: transparent; border-radius: 6px; min-height: 34px; padding: 2px 8px 2px 2px; }
.switcher > summary:hover, .switcher[open] > summary { border-color: var(--btn-secondary-border); }
.avatar { width: 26px; height: 26px; border-radius: 6px; font-size: 11px; }
.switcher-text small { font-size: 10.5px; }
.switcher-text strong { font-size: 12.5px; font-weight: 500; }
.topbar .user-actions .muted { font-size: 12px; }
.sidebar { top: 50px; height: calc(100vh - 50px); background: var(--rail); border-right-color: var(--border); padding: 18px 12px 20px 14px; display: flex; flex-direction: column; }
.nav-group { margin-bottom: 14px; }
.nav-group > summary { color: var(--nav-label); font-size: 11px; font-weight: 500; text-transform: none; letter-spacing: 0; padding: 0 8px 4px; min-height: 0; }
.nav-item { min-height: 30px; gap: 9px; padding: 0 8px; font-size: 12.5px; color: var(--nav-text); border-radius: 8px; }
.nav-item:hover { color: var(--nav-active-text); background: var(--nav-active-bg); }
.nav-item.active { font-weight: 500; }
.nav-item .icon { width: 16px; height: 16px; }
.nav-item.active .icon { color: var(--accent); }
.nav-footer { margin-top: auto; padding-top: 12px; border-top: 1px solid var(--border); }
.nav-badge { background: var(--badge-bg); color: var(--badge-text); font-size: 10.5px; font-weight: 600; border-radius: 4px; padding: 1px 6px; min-width: 0; line-height: 14px; }
body.app main { padding: 20px 28px 60px; }
.crumbs { font-size: 11.5px; margin-bottom: 8px; }
.page-tabs { display: flex; gap: 2px; width: auto; background: none; padding: 0; border-radius: 0; border-bottom: 1px solid var(--border); margin: 0 0 16px; }
.page-tabs .cat-tab { min-height: 34px; padding: 0 12px; border-radius: 0; border-bottom: 2px solid transparent; margin-bottom: -1px; color: var(--muted); font-weight: 500; box-shadow: none; }
.page-tabs .cat-tab:hover { color: var(--text); }
.page-tabs .cat-tab.active { background: none; box-shadow: none; color: var(--text); border-bottom-color: var(--accent); font-weight: 500; }
.tab-badge { margin-left: 2px; }
.tx-views { margin: 4px 0 10px; }
.topbar-search { display: flex; align-items: center; gap: 6px; height: 32px; padding: 0 10px; margin-right: 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--muted); width: min(320px, 34vw); }
.topbar-search:focus-within { border-color: var(--text); color: var(--text); }
.topbar-search input { border: 0; background: transparent; padding: 0; height: 30px; min-width: 0; flex: 1; font: inherit; color: var(--text); box-shadow: none; }
.topbar-search input:focus { outline: none; box-shadow: none; }
.search-results { display: grid; gap: 12px; max-width: 900px; }
.search-group h2 { margin: 0 0 6px; font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
.search-hits { list-style: none; margin: 0; padding: 0; }
.search-hits li { display: flex; align-items: center; gap: 12px; padding: 6px 0; border-top: 1px solid var(--border-row); }
.search-hits li:first-child { border-top: 0; }
.search-hits a { flex: 1; display: flex; flex-direction: column; min-width: 0; text-decoration: none; color: var(--text); }
.search-hits a:hover .search-title { text-decoration: underline; }
.search-hits .num.neg { color: var(--error); }
.search-hits .num.pos { color: var(--ok); }
@media (max-width: 700px) { .topbar-search { width: 40px; padding: 0 10px; } .topbar-search input { width: 0; } .topbar-search:focus-within { width: 60vw; } .topbar-search:focus-within input { width: auto; } }
.cov-strip { display: inline-grid; grid-template-columns: repeat(12, 10px); gap: 2px; vertical-align: middle; }
.cov-strip > span { height: 14px; border-radius: 2px; border: 1px solid var(--border); background: var(--hover); }
.cov-strip > .cov-full { background: var(--ok-bg); border-color: var(--ok-border); }
.cov-strip > .cov-part { background: var(--warn-bg); border-color: var(--warn-border); }
.tx-totals { grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); margin: 12px 0; }
.tx-totals .tile { padding: 10px 14px; }
.tx-totals .hero { font-size: 17px; margin: 2px 0 0; }
.tx-totals .hero.pos { color: var(--ok); }
.tx-table tr.tx-day th, .tx-table tr.tx-day td { background: var(--hover); font-size: 11.5px; font-weight: 500; text-transform: none; letter-spacing: 0; color: var(--text); padding-top: 6px; padding-bottom: 6px; }
.tx-table tr.tx-day:hover td { background: var(--hover); }
.tx-table tr.tx-selected td { background: var(--info-bg); }
a.tx-open { color: inherit; text-decoration: none; font-weight: 500; }
a.tx-open:hover { text-decoration: underline; }
.tx-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(300px, 380px); gap: 12px; align-items: start; }
.tx-drawer { position: sticky; top: 62px; margin: 0; max-height: calc(100vh - 80px); overflow-y: auto; }
.tx-drawer-head { display: flex; justify-content: space-between; align-items: center; }
.tx-drawer h2 { margin: 6px 0 2px; font-size: 17px; overflow-wrap: anywhere; }
.tx-drawer h3 { font-size: 10.5px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 16px 0 6px; }
.tx-drawer-amount { font-size: 20px; font-weight: 600; letter-spacing: -0.4px; font-variant-numeric: tabular-nums; }
.tx-drawer-amount.neg { color: var(--text); } .tx-drawer-amount.pos { color: var(--ok); }
.tx-kv { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 6px 12px; margin: 0; }
.tx-kv dt { color: var(--muted); } .tx-kv dd { margin: 0; overflow-wrap: anywhere; }
.tx-parts, .tx-docs { margin: 0; padding-left: 16px; }
.tx-drawer .actions { margin-top: 16px; }
.tx-layout .col-person { display: none; }
@media (max-width: 1100px) { .tx-layout { grid-template-columns: minmax(0, 1fr); } .tx-drawer { position: static; max-height: none; order: -1; } }
.tasks-btn { display: inline-flex; align-items: center; gap: 7px; height: 30px; padding: 0 10px; border: 1px solid var(--btn-secondary-border); border-radius: 6px; background: var(--surface); color: var(--text); font-weight: 500; text-decoration: none; white-space: nowrap; }
.tasks-btn:hover { background: var(--hover); }
@media (max-width: 560px) { .tasks-label { display: none; } }
.cat-header { font-size: 10.5px; font-weight: 500; }
.cat-head .button, .cat-buttons > *, .diff-actions button { min-height: 32px; }
.cat-row { min-height: 40px; }
h1 { font-size: 20px; line-height: 1.25; font-weight: 500; letter-spacing: -0.4px; margin-bottom: 14px; }
h2 { font-size: 14px; font-weight: 500; }
h3 { font-size: 13px; font-weight: 500; }
.card { border-radius: 12px; padding: 16px; }
button, .button { min-height: 32px; border-radius: 6px; font-weight: 500; padding: 0 12px; font-size: 12.5px; }
button:hover, .button:hover { filter: none; opacity: .9; }
button.secondary:hover, .button.secondary:hover { opacity: 1; background: var(--hover); }
.icon-only { width: 32px; }
select, input:where(:not([type]), [type='text'], [type='search'], [type='email'], [type='password'], [type='date'], [type='number']) { border-radius: 6px; min-height: 32px; }
form.stack input:not([type='checkbox']), form.stack select { border-radius: 6px; }
.table-wrap { border-radius: 12px; }
th, td { padding: 8px 10px; border-bottom-color: var(--border-row); }
th { font-size: 10.5px; font-weight: 500; letter-spacing: 0.03em; color: var(--muted); }
td.num, th.num, .num { font-variant-numeric: tabular-nums; }
tbody tr:hover td { background: var(--hover); }
.tile { border-radius: 10px; padding: 14px 16px; }
.tile .hero { font-size: 20px; font-weight: 600; letter-spacing: -0.4px; }
.badge { border-radius: 4px; font-size: 10.5px; font-weight: 500; padding: 1px 6px; border: 0; background: var(--hover); }
.chip { border-radius: 4px; font-size: 10.5px; font-weight: 500; padding: 1px 6px; }
.seg-tabs { border-radius: 6px; padding: 2px; }
.seg-tabs a { border-radius: 4px; min-height: 28px; padding: 0 10px; font-weight: 500; }
.chip-filter a { min-height: 26px; padding: 0 10px; font-size: 11.5px; }
.chip-filter a[aria-current] { background: var(--btn-primary-bg); color: var(--btn-primary-text); border-color: var(--btn-primary-bg); }
details.filter-panel > summary { min-height: 44px; padding: 8px 12px; }
.cat-tabs { border-radius: 8px; }
.cat-tab { min-height: 30px; padding: 4px 12px; border-radius: 6px; }
@media (min-width: 901px) { .rail-collapsed .sidebar { padding: 18px 10px 20px; } .rail-collapsed .nav-footer { padding-top: 8px; } }
@media (max-width: 900px) { body.app main { padding: 16px 14px 60px; } .app-topbar { padding: 0 10px; } .sidebar { top: 0; height: auto; } }
/* Horní lišta podle návrhu (RFIN-89): značka, přepínač domácnosti, hledání uprostřed, Úkoly a menu uživatele. */
.app-topbar { gap: 10px; }
.nav-divider { width: 1px; height: 20px; background: var(--border); }
@media (max-width: 700px) { .app-topbar { gap: 5px; padding: 0 8px; } .app-topbar .brand { margin-right: 0; } .app-topbar .brand-mark { width: 28px; height: 28px; } .app-topbar .spacer, .nav-divider { display: none; } .app-topbar .switcher { flex: 1; min-width: 0; } .app-topbar .switcher > summary { max-width: 100%; } .app-topbar .switcher-text { min-width: 0; flex: 0 1 auto; } .app-topbar .switcher-text strong { display: block; max-width: 100%; } }
.switcher-text small { display: none; }
.switcher .avatar { width: 22px; height: 22px; font-size: 10px; }
.topbar-search { margin: 0; height: 32px; border-radius: 8px; background: var(--surface); }
@media (min-width: 701px) { .topbar-search { width: min(466px, 38vw); } }
.topbar-search .kbd-hint { font-family: inherit; font-size: 10.5px; line-height: 1; color: var(--muted); border: 1px solid var(--border); border-radius: 4px; padding: 3px 5px; background: var(--bg); }
.tasks-btn .nav-badge { margin-left: 2px; }
.user-menu { position: relative; }
.user-menu > summary { list-style: none; cursor: pointer; }
.user-menu > summary::-webkit-details-marker { display: none; }
.user-menu-panel { position: absolute; right: 0; top: calc(100% + 8px); width: 260px; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; box-shadow: 0 16px 40px #0002; padding: 6px; z-index: 40; display: grid; gap: 2px; }
.user-menu-email { margin: 0; padding: 8px 10px; color: var(--muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; border-bottom: 1px solid var(--border); }
.user-menu-panel a { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 6px; color: var(--text); text-decoration: none; }
.user-menu-panel a:hover { background: var(--hover); }
.user-menu-panel form { padding: 6px 4px 2px; border-top: 1px solid var(--border); }
.user-menu-panel button { width: 100%; justify-content: center; }
@media (max-width: 900px) { .nav-divider, .topbar-search .kbd-hint { display: none; } }
/* Hlavička stránky a karty podle návrhu (RFIN-90), sdílené dalšími obrazovkami. */
.page-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 4px 0 16px; }
.page-header h1 { margin: 0; }
.page-sub { color: var(--muted); font-size: 12px; margin-top: 2px; }
.header-controls { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.chip-ok, .chip-error, .chip-neutral, .chip-warn { display: inline-flex; align-items: center; gap: 3px; border-radius: 4px; padding: 1px 6px; font-size: 10.5px; font-weight: 500; white-space: nowrap; }
.chip-ok { background: var(--ok-bg); color: var(--ok-text); }
.chip-error { background: var(--error-bg); color: var(--error-text); }
.chip-warn { background: var(--warn-bg); color: var(--warn-text); }
.chip-neutral { background: var(--nav-active-bg); color: var(--muted); }
.kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; margin-bottom: 12px; }
.kpi-card { display: block; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px 16px; color: var(--text); text-decoration: none; }
a.kpi-card:hover { border-color: var(--text); }
.kpi-title { font-size: 12.5px; font-weight: 500; }
.kpi-value { font-size: 20px; font-weight: 600; margin: 8px 0 6px; font-variant-numeric: tabular-nums; letter-spacing: -0.3px; }
.kpi-foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; color: var(--muted); font-size: 11px; }
.pos { color: var(--ok); } .neg { color: var(--error); }
.kpi-value.neg { color: var(--text); }
.ov-attention { padding: 0; margin-bottom: 12px; }
.ov-attention .attention-item { border-radius: 0; border-top: 1px solid var(--border-row); padding: 10px 16px; min-height: 40px; }
.ov-attention li:first-child .attention-item { border-top: 0; }
.ov-attention .attention-open { color: var(--muted); font-weight: 400; }
.ov-calm { display: flex; gap: 6px; align-items: center; margin: 0; padding: 12px 16px; color: var(--muted); }
.ov-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 12px; }
.ov-grid-wide { grid-template-columns: 1.7fr 1fr; }
.ov-card { margin: 0; min-width: 0; }
.card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 12px; }
.card-title { font-size: 13px; font-weight: 500; margin: 0; }
.card-sub { font-size: 11px; color: var(--muted); margin-top: 2px; }
.card-link { display: inline-flex; align-items: center; gap: 2px; font-size: 12px; color: var(--muted); text-decoration: none; white-space: nowrap; }
.card-link .icon { transform: rotate(-90deg); }
.card-link:hover { color: var(--text); }
.ov-bars { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
.ov-bars a { display: flex; justify-content: space-between; gap: 8px; color: var(--text); text-decoration: none; font-size: 12.5px; margin-bottom: 5px; }
.ov-bars a:hover .ov-bar-name { text-decoration: underline; }
.ov-bar-name { font-weight: 500; }
.ov-bar-value { font-variant-numeric: tabular-nums; }
.ov-bar { position: relative; display: block; height: 4px; border-radius: 2px; background: var(--nav-active-bg); }
.ov-bar i { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 2px; background: var(--bar); }
.ov-bar b { position: absolute; top: -3px; width: 2px; height: 10px; margin-left: -1px; background: var(--text); opacity: .45; }
.ov-bar b.m0 { display: none; }
.ov-bar i.w0 { width: 0%; } .ov-bar b.m0 { left: 0%; }
.ov-bar i.w5 { width: 5%; } .ov-bar b.m5 { left: 5%; }
.ov-bar i.w10 { width: 10%; } .ov-bar b.m10 { left: 10%; }
.ov-bar i.w15 { width: 15%; } .ov-bar b.m15 { left: 15%; }
.ov-bar i.w20 { width: 20%; } .ov-bar b.m20 { left: 20%; }
.ov-bar i.w25 { width: 25%; } .ov-bar b.m25 { left: 25%; }
.ov-bar i.w30 { width: 30%; } .ov-bar b.m30 { left: 30%; }
.ov-bar i.w35 { width: 35%; } .ov-bar b.m35 { left: 35%; }
.ov-bar i.w40 { width: 40%; } .ov-bar b.m40 { left: 40%; }
.ov-bar i.w45 { width: 45%; } .ov-bar b.m45 { left: 45%; }
.ov-bar i.w50 { width: 50%; } .ov-bar b.m50 { left: 50%; }
.ov-bar i.w55 { width: 55%; } .ov-bar b.m55 { left: 55%; }
.ov-bar i.w60 { width: 60%; } .ov-bar b.m60 { left: 60%; }
.ov-bar i.w65 { width: 65%; } .ov-bar b.m65 { left: 65%; }
.ov-bar i.w70 { width: 70%; } .ov-bar b.m70 { left: 70%; }
.ov-bar i.w75 { width: 75%; } .ov-bar b.m75 { left: 75%; }
.ov-bar i.w80 { width: 80%; } .ov-bar b.m80 { left: 80%; }
.ov-bar i.w85 { width: 85%; } .ov-bar b.m85 { left: 85%; }
.ov-bar i.w90 { width: 90%; } .ov-bar b.m90 { left: 90%; }
.ov-bar i.w95 { width: 95%; } .ov-bar b.m95 { left: 95%; }
.ov-bar i.w100 { width: 100%; } .ov-bar b.m100 { left: 100%; }
.ov-invest { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 16px; }
.ov-invest .kpi-title { color: var(--muted); font-weight: 400; font-size: 11px; }
.ov-recent { width: 100%; }
.ov-card .table-wrap { border: 0; border-radius: 0; margin: 0 -4px; }
.ov-recent td a { color: var(--text); text-decoration: none; font-weight: 500; }
.ov-recent td a:hover { text-decoration: underline; }
.ov-deadlines { list-style: none; margin: 0; padding: 0; }
.ov-deadlines a { display: flex; gap: 10px; align-items: center; padding: 10px 0; border-top: 1px solid var(--border-row); color: var(--text); text-decoration: none; }
.ov-deadlines li:first-child a { border-top: 0; }
.ov-deadlines strong { display: block; font-weight: 500; }
.ov-deadlines .muted { font-size: 11px; }
.ov-dl-icon { display: grid; place-items: center; width: 28px; height: 28px; border: 1px solid var(--border); border-radius: 6px; color: var(--muted); flex: none; }
.ov-imports { font-size: 11.5px; }
@media (max-width: 1100px) { .ov-grid, .ov-grid-wide { grid-template-columns: 1fr; } }
/* Investice – přehled podle návrhu (RFIN-93). */
.investment-dashboard .iv-tiles { grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr)); gap: 12px; margin: 0 0 12px; }
.investment-dashboard .iv-tiles .tile { padding: 14px 16px; min-width: 0; }
.investment-dashboard .iv-tiles .tile-label { font-size: 12.5px; font-weight: 500; color: var(--text); }
.investment-dashboard .iv-tiles .tile-warn .tile-label { color: var(--text); }
.investment-dashboard .iv-tiles .tile-warn { border-color: var(--border); }
.page-header > div:first-child { flex: 1 1 420px; min-width: 0; }
.investment-dashboard details.filter-panel { margin: 0 0 12px; }
.investment-dashboard details.filter-panel > summary { min-height: 0; padding: 6px 12px; gap: 8px; font-size: 12px; }
.investment-dashboard .fp-head { flex-direction: row; align-items: baseline; gap: 8px; }
.investment-dashboard .fp-summary { font-size: 11.5px; }
.iv-products td, .iv-products th[scope="row"] { font-size: 12.5px; }
.investment-dashboard .iv-tiles .hero { font-size: 20px; font-weight: 600; letter-spacing: -0.3px; margin: 8px 0 6px; }
.investment-dashboard .iv-tiles .muted.small { font-size: 11px; line-height: 1.45; }
.investment-dashboard .iv-unknown { font-size: 13px; font-weight: 500; letter-spacing: 0; }
.investment-dashboard h3.iv-currency, .investment-dashboard > h3 { font-size: 12px; font-weight: 500; color: var(--muted); margin: 4px 0 8px; }
.investment-dashboard .callout { margin: 0 0 12px; }
.iv-main { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(0, 1fr); gap: 12px; margin-bottom: 12px; align-items: start; }
.iv-main-single { grid-template-columns: minmax(0, 1fr); }
.iv-card { margin: 0 0 12px; min-width: 0; }
.iv-main .iv-card { margin: 0; }
.iv-card h3 { font-size: 12px; font-weight: 500; color: var(--muted); margin: 8px 0 4px; }
.iv-card > p.muted, .iv-note { font-size: 11.5px; }
.iv-bars { margin-bottom: 12px; }
.iv-bar-row { display: flex; justify-content: space-between; gap: 8px; font-size: 12.5px; margin-bottom: 5px; }
.iv-products .table-wrap { border: 0; border-radius: 0; margin: 0 -16px; }
.iv-products table th:first-child, .iv-products table td:first-child { padding-left: 16px; }
.iv-annuity { margin-top: 8px; }
.iv-annuity h2 { font-size: 13px; font-weight: 500; }
@media (max-width: 1100px) { .iv-main { grid-template-columns: minmax(0, 1fr); } }
/* Účty podle návrhu (RFIN-92). */
.acc-toolbar { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; margin: 0 0 12px; }
.acc-legend { margin: 0 0 0 auto; display: flex; gap: 12px; font-size: 11px; color: var(--muted); }
.acc-legend span { display: inline-flex; align-items: center; gap: 5px; }
.acc-legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; border: 1px solid var(--border); background: var(--hover); }
.acc-legend i.lg-full { background: var(--ok-bg); border-color: var(--ok-border); }
.acc-legend i.lg-part { background: var(--warn-bg); border-color: var(--warn-border); }
.acc-table .cov-strip { grid-template-columns: repeat(12, 16px); }
.acc-group { padding: 0; margin: 0 0 12px; overflow: hidden; }
.acc-group .card-head { padding: 14px 16px 6px; margin: 0; }
.acc-group .table-wrap { border: 0; border-radius: 0; margin: 0; }
.acc-table th:first-child, .acc-table td:first-child { padding-left: 16px; }
.acc-table th:last-child, .acc-table td:last-child { padding-right: 16px; }
.acc-table td { vertical-align: middle; }
a.acc-name, .acc-name { color: var(--text); text-decoration: none; font-weight: 500; }
a.acc-name:hover { text-decoration: underline; }
.acc-sub { font-size: 11px; }
.acc-owner, .acc-cur, .acc-last { color: var(--muted); font-size: 12px; }
.acc-balance { font-weight: 600; }
/* Ke kontrole podle návrhu (RFIN-94). */
.rv-groups { margin: 4px 0 10px; }
.rv-group .rv-count { font-weight: 600; }
.rv-error .rv-count { color: var(--error); }
.rv-warn .rv-count { color: var(--warn); }
.chip-filter a.rv-group[aria-current] .rv-count { color: inherit; }
.rv-empty { margin: 0 0 12px; }
.rv-empty > summary { cursor: pointer; color: var(--muted); font-size: 12px; margin-bottom: 6px; }
.rv-list { margin-top: 12px; }
.rv-list .card-head h2 { margin: 0; font-size: 14px; }
.rv-list .card-head p { margin: 2px 0 0; }
/* Rozpočet podle návrhu (RFIN-94). */
.budget > section { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 14px 16px; margin: 0 0 12px; }
.budget > section > h2 { margin: 0 0 10px; font-size: 14px; }
.budget > section > h3 { margin: 14px 0 6px; font-size: 12.5px; color: var(--muted); font-weight: 500; }
.budget > section > p { margin: 0 0 8px; }
.budget > section .table-wrap { margin-top: 4px; }
.budget-summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0 8px; margin: 0 0 4px; }
.budget-summary dt { grid-row: 1; font-size: 11.5px; color: var(--muted); font-weight: 500; padding: 10px 12px 0; background: var(--bg-soft, var(--nav-active-bg)); border-radius: 6px 6px 0 0; }
.budget-summary dd { grid-row: 2; margin: 0; padding: 2px 12px 10px; font-weight: 600; font-variant-numeric: tabular-nums; background: var(--bg-soft, var(--nav-active-bg)); border-radius: 0 0 6px 6px; }
.budget-summary dd .muted { font-weight: 400; font-size: 11.5px; display: block; }
.bd-kpis { margin-top: 4px; }
/* Sekce jako karty (RFIN-94). */
.sec-card { margin: 0 0 12px; }
.sec-card > .card-head { margin-bottom: 8px; }
.sec-card > .card-head h2 { margin: 0; font-size: 14px; }
.sec-card > .table-wrap { margin-top: 0; }
.sec-card > p:last-child, .sec-card > ul:last-child { margin-bottom: 0; }
.sec-card details.card { box-shadow: none; }
.header-controls form.inline { margin: 0; }
.doc-search { margin: 0 0 10px; }
.doc-search input[type="search"] { min-width: 260px; }
.doc-list { padding: 0; overflow: auto; }
/* Doklady: přehled, nahrání a párování (RFIN-95). */
.doc-tabs { margin: 0 0 12px; }
.doc-upload { margin: 0 0 12px; padding: 12px; }
.doc-upload form { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.doc-upload .dropzone { flex: 1 1 24rem; margin: 0; flex-direction: row; flex-wrap: wrap; align-items: center; padding: 14px 16px; gap: 6px 12px; }
.doc-upload .dropzone input[type="file"] { flex-basis: 100%; }
.doc-pending-list { list-style: none; padding: 0; margin: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(22rem, 100%), 1fr)); gap: 12px; }
.documents .doc-pending-list > li { margin: 0; }
.doc-pending { border: 1px solid var(--border); border-radius: var(--radius); padding: 12px 14px; display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.doc-pending p { margin: 0; }
.doc-pending .stack { gap: 8px; }
.doc-pending-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.doc-name { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; min-width: 0; }
.doc-warn { color: var(--warn); }
.doc-facts { font-size: 13.5px; }
.doc-review-note { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 12px; }
.doc-meta { display: block; font-size: 11.5px; margin-top: 2px; }
.doc-actions { display: flex; gap: 6px; justify-content: flex-end; }
.doc-actions form { margin: 0; }
.documents .doc-linked { min-width: 36rem; }
.documents .doc-linked th:last-child { width: 6rem; }
.documents .doc-linked th.doc-col-tx { width: 18rem; }
.documents .doc-linked th.doc-col-items { width: 8rem; }
.doc-more { margin: 0 0 12px; }
.doc-more > summary { cursor: pointer; font-weight: 600; }
.doc-more-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(20rem, 100%), 1fr)); gap: 12px; margin-top: 12px; }
.doc-more-grid .card { margin: 0; box-shadow: none; }
/* Nastavení se svislým menu (RFIN-94). */
.settings-layout { display: grid; grid-template-columns: 200px minmax(0, 1fr); gap: 24px; align-items: start; }
.settings-layout > .page-tabs { flex-direction: column; align-items: stretch; gap: 1px; border: 0; margin: 8px 0 0; position: sticky; top: 64px; }
.settings-layout .settings-group { font-size: 11px; color: var(--muted); font-weight: 500; margin: 12px 0 4px 8px; }
.settings-layout .settings-group:first-child { margin-top: 0; }
.settings-layout .cat-tab { border: 0; border-radius: 6px; padding: 6px 8px; margin: 0; }
.settings-layout .cat-tab.active { background: var(--nav-active-bg); color: var(--nav-active-text); border: 0; }
.settings-body { min-width: 0; }
@media (max-width: 900px) { .settings-layout { grid-template-columns: 1fr; } .settings-layout > .page-tabs { position: static; flex-direction: row; flex-wrap: wrap; } .settings-layout .settings-group { display: none; } }
/* Reporty podle návrhu (RFIN-94). */
.reports > h2 { margin: 24px 0 10px; padding-top: 16px; border-top: 1px solid var(--border); font-size: 14px; }
.rp-quality { margin: 8px 0 0; }
.rp-quality > summary { cursor: pointer; font-weight: 500; }
/* Pohyby podle návrhu (RFIN-91). */
.period-nav { display: inline-flex; align-items: center; gap: 2px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); min-height: 32px; padding: 0 4px; font-size: 12.5px; font-weight: 500; }
.period-nav span { padding: 0 6px; white-space: nowrap; }
.period-nav .icon-btn { width: 24px; height: 24px; min-height: 0; border: 0; font-size: 16px; text-decoration: none; color: var(--muted); display: inline-grid; place-items: center; }
.period-nav .icon-btn:hover { color: var(--text); }
.chip-count { color: var(--muted); font-variant-numeric: tabular-nums; }
.chip-filter a[aria-current] .chip-count { color: inherit; opacity: .75; }
.tx-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px 16px; flex-wrap: wrap; margin: 12px 0 8px; }
.tx-toolbar form.filter-bar, .acc-toolbar form.filter-bar { margin: 0; }
.tx-search { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); padding: 0 8px; min-height: 30px; color: var(--muted); }
.tx-search input { border: 0; outline: 0; background: transparent; padding: 0; min-height: 28px; width: 16rem; font-size: 12.5px; box-shadow: none; }
.tx-search:focus-within { border-color: var(--text); }
.tx-summary { margin: 0; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.tx-summary b { font-weight: 600; color: var(--text); }
.tx-summary b.pos { color: var(--ok); }
section.tx-page details.filter-panel { margin: 0 0 12px; }
section.tx-page details.filter-panel > summary { min-height: 0; padding: 6px 12px; gap: 8px; font-size: 12px; }
section.tx-page details.filter-panel .fp-title { font-weight: 500; }
.tx-list { padding: 0; margin: 0; overflow: hidden; min-width: 0; }
.tx-list .table-wrap { border: 0; border-radius: 0; margin: 0; }
.tx-list .tx-table th:first-child, .tx-list .tx-table td:first-child { padding-left: 16px; }
.tx-list .tx-table th:last-child, .tx-list .tx-table td:last-child { padding-right: 16px; }
.tx-table td { vertical-align: middle; }
.tx-main { min-width: 14rem; overflow-wrap: anywhere; }
.tx-sub { font-size: 11px; margin-top: 1px; }
.tx-cat .tx-edit { min-width: 0; }
.tx-cat .tx-edit select { min-height: 28px; padding: 0 6px; font-size: 12px; border-color: transparent; background-color: transparent; max-width: 16rem; }
.tx-cat .tx-edit select:hover, .tx-cat .tx-edit select:focus { border-color: var(--border); background-color: var(--surface); }
.tx-cat .tx-edit select:has(option[value=""]:checked) { border-color: var(--warn-text); background-color: var(--warn-bg); color: var(--warn-text); }
.tx-cat [data-classified-note] { font-size: 10.5px; }
.tx-cat [data-classified-note]:empty { display: none; }
.tx-amount { font-weight: 600; }
.tx-table tr.tx-day th { white-space: nowrap; }
.tx-table td.col-account, .tx-table td.col-person { font-size: 12px; color: var(--muted); }
.tx-cat > div > a { font-size: 11.5px; color: var(--muted); }
section.tx-page .fp-head { flex-direction: row; align-items: baseline; gap: 8px; }
section.tx-page .fp-summary { font-size: 11.5px; }
.tx-empty { padding: 16px; margin: 0; }
.tx-foot { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding: 8px 16px; border-top: 1px solid var(--border-row); font-size: 11.5px; }
.tx-foot .pager { margin: 0; order: 2; }
@media (max-width: 1300px) { .tx-page .col-account { display: none; } }
@media (max-width: 1100px) { .tx-page .col-tags { display: none; } .tx-search input { width: 11rem; } }
`;

/** Krátký otisk obsahu do adresy souboru, aby prohlížeč po nasazení nebral starou verzi z mezipaměti. */
export function assetVersion(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export const CSS_URL = `/assets/app.css?v=${assetVersion(CSS)}`;
