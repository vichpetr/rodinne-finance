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
  --bg: #f6f7f9;
  --surface: #ffffff;
  --text: #1d2330;
  --muted: #5c6475;
  --border: #e1e4ea;
  --accent: #2f6f5e;
  --accent-text: #ffffff;
  --ok: #2f7a4f;
  --warn: #9a6200;
  --error: #b3261e;
  --radius: 10px;
  --series-1: #257de0;
  --series-2: #f47230;
  --grid: #e8eaef;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #12151b;
    --surface: #1b1f27;
    --text: #e6e8ee;
    --muted: #9aa2b2;
    --border: #2c323d;
    --accent: #5fb39a;
    --accent-text: #0f1a16;
    --ok: #6cc28e;
    --warn: #e0a84a;
    --error: #f08b84;
    --series-1: #338ced;
    --series-2: #e76624;
    --grid: #262b34;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: 15px/1.5 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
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
.brand { font-weight: 650; color: var(--text); text-decoration: none; }
main { max-width: 1600px; margin: 0 auto; padding: 24px; }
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
.notice {
  border-left: 4px solid var(--accent);
  background: var(--surface);
  border-radius: var(--radius);
  padding: 10px 14px;
  margin-bottom: 16px;
}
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
  background: var(--accent);
  color: var(--accent-text);
  border: 0;
  border-radius: 8px;
  padding: 7px 14px;
  cursor: pointer;
  text-decoration: none;
}
button.secondary {
  background: transparent;
  color: var(--text);
  border: 1px solid var(--border);
}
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
.address code { font-size: 1.1rem; user-select: all; }
.badge.received, .badge.parsed { color: var(--muted); }
.error-text { color: var(--error); font-size: 0.9rem; }
form.filters { margin: 16px 0 12px; }
select, input[type='search'] { font: inherit; padding: 5px 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text); }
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
figure.chart { margin: 16px 0; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px; }
figure.chart figcaption { font-weight: 600; margin-bottom: 4px; }
figure.chart svg { width: 100%; height: auto; display: block; }
figure.chart .grid { stroke: var(--grid); stroke-width: 1; }
figure.chart .grid.zero { stroke: var(--muted); }
figure.chart .tick { fill: var(--muted); font-size: 10px; }
.s-income { fill: var(--series-1); background: var(--series-1); }
.s-expense { fill: var(--series-2); background: var(--series-2); }
figure.chart path:hover { opacity: 0.8; }
.legend { display: flex; gap: 16px; font-size: 0.875rem; color: var(--muted); margin-bottom: 4px; }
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

.tx-edit { display: flex; flex-direction: column; gap: .4rem; min-width: 13rem; }
.tx-edit select { max-width: 22rem; width: 100%; }
.tx-edit [data-save-status] { max-width: 22rem; overflow-wrap: anywhere; }
.save-toasts { position: fixed; top: .75rem; right: .75rem; width: min(24rem, calc(100vw - 1.5rem)); max-height: 45vh; overflow-y: auto; z-index: 20; pointer-events: none; }
.save-toast { display: flex; align-items: start; gap: .75rem; padding: .8rem; margin-bottom: .5rem; border: 1px solid #659a70; background: #f0fff2; color: #173c22; box-shadow: 0 2px 8px #0002; border-radius: .5rem; overflow-wrap: anywhere; pointer-events: auto; }
.save-toast span { min-width: 0; flex: 1; }
.save-toast button { flex-shrink: 0; color: inherit; border-color: currentColor; }
.save-toast button:hover { color: inherit; background: #0000000d; }
.save-toast-error { background: #fff3f3; color: #7c2020; border-color: #b55050; }
@media (max-width: 640px) { .save-toasts { position: sticky; bottom: 0; top: auto; margin: .75rem 0 0 auto; max-height: 30vh; } }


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

`;

/** Krátký otisk obsahu do adresy souboru, aby prohlížeč po nasazení nebral starou verzi z mezipaměti. */
export function assetVersion(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

export const CSS_URL = `/assets/app.css?v=${assetVersion(CSS)}`;
