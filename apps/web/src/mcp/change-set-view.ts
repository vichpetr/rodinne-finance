/**
 * Náhled schvalované sady v chatu (MCP Apps, RFIN-98). Statické HTML bez dat, bez sítě a bez závislostí;
 * data dostane od klienta z výsledku get_change_set, tedy už zamaskovaná. Soubor nic neimportuje,
 * aby ho šlo spustit i v testu mimo Worker (scripts/change-set-view.test.mjs).
 */
export const CHANGE_SET_VIEW_URI = 'ui://rodinne-finance/change-set.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';

export const CHANGE_SET_VIEW_JS = `(() => {
  const POLICY = 'mcp_classification_v1';
  const ENTITIES = { transactions: 'Zařazení pohybu', rules: 'Pravidlo', transaction_splits: 'Část rozděleného pohybu' };
  const STATES = { proposed: 'K potvrzení', applied: 'Provedeno', rejected: 'Odmítnuto', reverted: 'Vráceno' };
  const LABELS = {
    category_id: 'Kategorie', categoryId: 'Kategorie', type: 'Typ', recurrence: 'Pravidelnost',
    recurrence_source: 'Původ pravidelnosti', rule_id: 'Pravidlo', classified_by: 'Původ zařazení',
    person_id: 'Osoba', personId: 'Osoba', pair_id: 'Spárovaný převod', name: 'Název', priority: 'Priorita',
    enabled: 'Zapnuto', learned: 'Naučené pravidlo', conditions: 'Podmínky', actions: 'Zařazení',
    position: 'Pořadí části', amount: 'Částka části', note: 'Poznámka', transaction_id: 'Pohyb',
    accountId: 'Účet', direction: 'Směr', counterparty: 'Protistrana obsahuje',
    counterpartyExact: 'Přesná protistrana', counterpartyAccount: 'Protiúčet', vs: 'Variabilní symbol',
    keyword: 'Text obsahuje', pattern: 'Stávající vzor',
  };
  const VALUES = {
    in: 'příjem', out: 'výdaj', income: 'příjem', expense: 'výdaj', internal_transfer: 'vlastní převod',
    investment: 'investice', extraordinary: 'mimořádné', tenant_transfer: 'převod mezi rodinami',
    one_off: 'jednorázově', monthly: 'měsíčně', quarterly: 'čtvrtletně', yearly: 'ročně',
    irregular: 'nepravidelně', mcp: 'Claude', ui: 'aplikace', rule: 'pravidlo', manual: 'ručně',
  };
  const TRANSLATED = ['type', 'recurrence', 'direction', 'classified_by'];
  const REFERENCES = {
    category_id: 'categories', categoryId: 'categories', person_id: 'persons', personId: 'persons',
    accountId: 'accounts',
  };
  const HIDDEN = ['id', 'tenant_id'];

  const root = document.getElementById('app');
  const pending = new Map();
  let lastId = 0, args = {}, host = {}, loaded = null, busy = false;

  const post = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const notify = (method, params) => post({ method, params: params || {} });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++lastId;
    pending.set(id, { resolve, reject });
    post({ id, method, params });
  });

  const el = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const plural = (n) => n + (n === 1 ? ' změnu' : n < 5 ? ' změny' : ' změn');
  const money = (minor, currency) => {
    if (!Number.isSafeInteger(minor)) return String(minor);
    const absolute = Math.abs(minor), whole = String(Math.floor(absolute / 100)).replace(/\\B(?=(\\d{3})+$)/g, '\\u00a0');
    return (minor < 0 ? '−' : '') + whole + ',' + String(absolute % 100).padStart(2, '0') + '\\u00a0' + currency;
  };
  const day = (value) => {
    const m = /^(\\d{4})-(\\d{2})-(\\d{2})/.exec(String(value));
    return m ? Number(m[3]) + '. ' + Number(m[2]) + '. ' + m[1] : String(value);
  };

  const show = (key, value, set, currency) => {
    if (value === null || value === undefined) return key === 'category_id' ? 'Bez kategorie' : 'Nenastaveno';
    if (key === 'enabled' || key === 'learned') return value ? 'Ano' : 'Ne';
    if (REFERENCES[key]) {
      const ref = set.references.find((r) => r.entity === REFERENCES[key] && r.id === value);
      return ref ? String(ref.name) : 'ID ' + value;
    }
    if (key === 'amount' && typeof value === 'number' && currency) return money(value, currency);
    if (Array.isArray(value)) return value.map((v) => show('', v, set, currency)).join(', ');
    if (typeof value === 'object')
      return Object.entries(value).map(([k, v]) => (LABELS[k] || k) + ': ' + show(k, v, set, currency)).join('; ') || 'žádné';
    return TRANSLATED.includes(key) && Object.hasOwn(VALUES, value) ? VALUES[value] : String(value);
  };

  const heading = (op, set) => {
    const context = op.context || {};
    if (op.entity === 'transactions')
      return [day(context.booked_at), context.counterparty_name || 'protistrana neuvedena', money(context.amount, context.currency)].join(' · ');
    if (op.entity === 'transaction_splits') {
      const id = (op.after || op.before || {}).transaction_id;
      const p = set.splitPayments.find((s) => s.transactionId === id);
      return p ? [day(p.bookedAt), p.counterpartyName || 'protistrana neuvedena', money(p.amountMinor, p.currency)].join(' · ') : 'Pohyb ID ' + id;
    }
    return String((op.after && op.after.name) || context.name || 'Bez názvu');
  };

  const operation = (op, set) => {
    const card = el('section');
    card.append(el('h2', heading(op, set)));
    const verb = op.before === null ? ' – nový záznam' : op.after === null ? ' – odstranění' : '';
    card.append(el('p', (ENTITIES[op.entity] || op.entity) + verb, 'muted'));
    const payment = set.splitPayments.find((s) => s.transactionId === (op.after || op.before || {}).transaction_id);
    const currency = (payment && payment.currency) || (op.context || {}).currency;
    const list = el('dl');
    const keys = [...new Set([...Object.keys(op.before || {}), ...Object.keys(op.after || {})])];
    for (const key of keys) {
      if (HIDDEN.includes(key)) continue;
      if (op.before && op.after && JSON.stringify(op.before[key]) === JSON.stringify(op.after[key])) continue;
      const value = el('dd');
      if (op.before) value.append(el('span', show(key, op.before[key], set, currency), 'old'));
      if (op.before && op.after) value.append(el('span', ' → '));
      if (op.after) value.append(el('strong', show(key, op.after[key], set, currency)));
      list.append(el('dt', LABELS[key] || key), value);
    }
    card.append(list);
    return card;
  };

  const button = (text, className, onClick) => {
    const node = el('button', text, className);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  };

  const read = (result) => {
    const text = ((result && result.content) || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    if (!result || result.isError) throw new Error(text || 'Nástroj selhal.');
    return JSON.parse(text);
  };
  const callTool = async (name, extra) => {
    const household = args.householdId ? { householdId: args.householdId } : {};
    return read(await request('tools/call', { name, arguments: { ...household, changeSetId: loaded.id, ...extra } }));
  };

  /** Celá sada od začátku; bez všech operací se schválení nenabídne. */
  const loadAll = async () => {
    const all = [], references = new Map(), payments = new Map();
    let limit = 100, offset = 0, page;
    for (;;) {
      try {
        page = await callTool('get_change_set', { limit, offset });
      } catch (error) {
        if (limit === 5) throw error;
        limit = limit === 100 ? 25 : 5;
        continue;
      }
      if (page.id !== loaded.id) throw new Error('Klient vrátil jinou sadu.');
      all.push(...page.operations.items);
      for (const r of page.references) references.set(r.entity + ':' + r.id, r);
      for (const p of page.splitPayments) payments.set(p.transactionId, p);
      if (!page.operations.hasMore) break;
      if (!page.operations.nextOffset || page.operations.nextOffset <= offset) throw new Error('Sadu nejde načíst celou.');
      offset = page.operations.nextOffset;
    }
    return { ...page, items: all, references: [...references.values()], splitPayments: [...payments.values()], complete: all.length === page.operationCount };
  };

  const render = (set, message, failed) => {
    loaded = set;
    root.replaceChildren();
    const supported = set.policy === POLICY && set.items.every((op) => Object.hasOwn(ENTITIES, op.entity));
    root.append(el('h1', set.reason || 'Navržené změny'));
    root.append(el('p', (STATES[set.status] || set.status) + ' · operací: ' + set.operationCount, 'muted'));
    if (!supported) {
      root.append(el('p', 'Tenhle druh změn zobrazuje celý jen aplikace. Otevřete ho tam na stránce Ke schválení.'));
    } else {
      const list = el('div', undefined, 'operations');
      for (const op of set.items) list.append(operation(op, set));
      root.append(list);
      if (!set.complete)
        root.append(el('p', 'Zobrazeno ' + set.items.length + ' z ' + set.operationCount + ' operací. Schválit jde až po zobrazení všech.', 'muted'));
    }
    if (message) {
      const status = el('p', message, failed ? 'error' : 'done');
      status.setAttribute('role', 'status');
      root.append(status);
    }
    if (supported && set.complete && set.status === 'proposed' && host.serverTools) actions(set);
  };

  const actions = (set) => {
    const row = el('div', undefined, 'actions');
    const first = () => row.replaceChildren(
      button('Schválit', 'primary', () => confirm('apply_changes', 'Opravdu provést ' + plural(set.operationCount), 'primary')),
      button('Odmítnout', '', () => confirm('reject_changes', 'Opravdu odmítnout', 'danger')),
    );
    const confirm = (tool, text, className) => row.replaceChildren(
      button(text, className, () => decide(set, tool)),
      button('Zpět', '', first),
    );
    first();
    root.append(row);
  };

  const decide = async (set, tool) => {
    if (busy) return;
    busy = true;
    for (const b of root.querySelectorAll('button')) b.disabled = true;
    const applied = tool === 'apply_changes';
    let message, failed = false, next = set;
    try {
      await callTool(tool, {});
      message = applied ? 'Změny jsou provedené.' : 'Návrh je odmítnutý, nic se nezměnilo.';
      next = { ...set, status: applied ? 'applied' : 'rejected' };
    } catch (error) {
      failed = true;
      message = error.message;
      // Po chybě rozhoduje skutečný stav sady, ne odhad.
      try { next = await loadAll(); } catch { next = { ...set, complete: false }; }
    }
    busy = false;
    render(next, message, failed);
    if (!failed && host.updateModelContext)
      request('ui/update-model-context', { content: [{ type: 'text', text: 'Uživatel v náhledu sadu ' + set.id + (applied ? ' schválil a je provedená.' : ' odmítl.') }] }).catch(() => {});
  };

  const receive = async (result) => {
    let first;
    try {
      first = read(result);
    } catch (error) {
      root.replaceChildren(el('p', error.message, 'error'));
      return;
    }
    const items = first.operations.items;
    render({ ...first, items, complete: false });
    if (first.policy !== POLICY || !host.serverTools) return;
    try {
      render(await loadAll());
    } catch (error) {
      render({ ...first, items, complete: false }, error.message, true);
    }
  };

  const theme = (context) => {
    if (context && context.theme) document.documentElement.dataset.theme = context.theme;
  };
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (event.source !== window.parent || !message || message.jsonrpc !== '2.0') return;
    if (message.method === undefined) {
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message || 'Klient volání odmítl.'));
      else waiting.resolve(message.result);
    } else if (message.method === 'ui/notifications/tool-input') args = message.params.arguments || {};
    else if (message.method === 'ui/notifications/tool-result') receive(message.params);
    else if (message.method === 'ui/notifications/host-context-changed') theme(message.params);
    else if (message.id !== undefined) post({ id: message.id, result: {} });
  });

  request('ui/initialize', {
    appInfo: { name: 'rodinne-finance-change-set', version: '1.0.0' },
    appCapabilities: {},
    protocolVersion: '2026-01-26',
  }).then((result) => {
    host = (result && result.hostCapabilities) || {};
    theme(result && result.hostContext);
    notify('ui/notifications/initialized');
    new ResizeObserver(() => notify('ui/notifications/size-changed', { height: Math.ceil(document.documentElement.getBoundingClientRect().height) })).observe(document.documentElement);
  });
})();`;

const CSS = `
:root { color-scheme: light; --text: #242424; --muted: #6f6d6f; --border: #e8e6e8; --error: #b3303c; --ok: #1d5a37; --primary: #1f1f1f; --on-primary: #fff; }
:root[data-theme='dark'] { color-scheme: dark; --text: #f1eff1; --muted: #aaa7aa; --border: #454245; --error: #ff9aa3; --ok: #8fd6ab; --primary: #f1eff1; --on-primary: #1f1f1f; }
html, body { margin: 0; background: transparent; }
body { padding: 16px; font: 14px/1.5 system-ui, sans-serif; color: var(--text); overflow-wrap: anywhere; }
h1 { font-size: 16px; margin: 0; } h2 { font-size: 14px; margin: 0; } p { margin: 4px 0 0; }
.muted, .old { color: var(--muted); } .error { color: var(--error); } .done { color: var(--ok); }
.operations { max-height: 420px; overflow-y: auto; margin-top: 12px; }
section { border-top: 1px solid var(--border); padding: 10px 0; }
dl { display: grid; grid-template-columns: minmax(90px, 160px) 1fr; gap: 2px 12px; margin: 6px 0 0; }
dt { color: var(--muted); } dd { margin: 0; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
button { min-height: 44px; padding: 0 16px; border: 1px solid var(--border); border-radius: 10px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
button.primary { background: var(--primary); color: var(--on-primary); border-color: var(--primary); }
button.danger { color: var(--error); border-color: var(--error); }
button:disabled { opacity: 0.6; cursor: default; }
`;

export const CHANGE_SET_VIEW_HTML = `<!doctype html>
<html lang="cs">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Náhled změn</title><style>${CSS}</style></head>
<body><main id="app"><p class="muted">Načítám náhled…</p></main><script>${CHANGE_SET_VIEW_JS}</script></body>
</html>`;
