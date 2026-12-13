export const CSS = `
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
.pager { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; margin: 12px 0; }
`;
