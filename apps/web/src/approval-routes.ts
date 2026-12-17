import { Hono, type Context } from 'hono';
import { CATALOG_POLICY } from './catalog/policy';
import {
  BULK_LISTED,
  BULK_NAME_LENGTH,
  claimFlash,
  setFlash,
  toastOf,
  type BulkReason,
  type Toast,
} from './flash';
import { CHANGE_POLICIES } from './investment-policy';
import { escape, formatDateTime, tenantPage } from './layout';
import { PAGE_SIZE, pageNumber, pager } from './listing';
import { errorSummary, isDatabaseBusy } from './log';
import { decideApproved, requireOwner } from './mcp/approved-changes';
import { ToolError } from './mcp/tools';
import { FlowSourceConflictError } from './investments/flow-source';
import { TenantAccessError, type TenantScope } from './tenancy';
import { categoryOptions, personOptions } from './transactions';
import type { AppEnv } from './types';
import { button, callout, infoTip, linkButton } from './ui';

export type ApprovalTab = 'ceka' | 'historie';
export type ApprovalType = '' | 'claude' | 'pravidla';

const TYPES: [ApprovalType, string][] = [
  ['', 'Vše'],
  ['claude', 'Sady změn'],
  ['pravidla', 'Pravidla z oprav'],
];
const SET_STATES: Record<string, string> = {
  proposed: 'K potvrzení',
  applied: 'Provedeno',
  rejected: 'Odmítnuto',
  reverted: 'Vráceno',
};
const RULE_STATES: Record<string, string> = {
  pending: 'K potvrzení',
  accepted: 'Přijato',
  rejected: 'Odmítnuto',
};
const MODULES: Record<string, string> = {
  mcp_classification_v1: 'Zařazení pohybů a pravidla',
  mcp_documents_v1: 'Doklady',
  mcp_investments_v1: 'Investiční evidence',
  mcp_subscriptions_v1: 'Předplatná',
  mcp_networth_v1: 'Čisté jmění, úvěry a pohledávky',
  mcp_contracts_v1: 'Smlouvy a pojistky',
  mcp_guardianship_v1: 'Opatrovnictví',
  [CATALOG_POLICY]: 'Katalog kategorií',
};
const LABELS: Record<string, string> = {
  accountId: 'Účet',
  direction: 'Směr',
  counterpartyAccount: 'Protiúčet',
  counterpartyExact: 'Přesná protistrana',
  counterparty: 'Protistrana obsahuje',
  keyword: 'Text obsahuje',
  vs: 'Variabilní symbol',
  categoryId: 'Kategorie',
  personId: 'Osoba (starší návrh, nelze potvrdit)',
  type: 'Typ',
  recurrence: 'Pravidelnost',
};
const VALUES: Record<string, string> = {
  in: 'příjem',
  out: 'výdaj',
  income: 'příjem',
  expense: 'výdaj',
  internal_transfer: 'vlastní převod',
  investment: 'investice',
  extraordinary: 'mimořádné',
  tenant_transfer: 'převod mezi rodinami',
  one_off: 'jednorázově',
  monthly: 'měsíčně',
  quarterly: 'čtvrtletně',
  yearly: 'ročně',
  irregular: 'nepravidelně',
};

const base = (tenantId: string) => `/t/${encodeURIComponent(tenantId)}/ke-schvaleni`;

export function approvalsHref(tenantId: string, tab: ApprovalTab, type: ApprovalType): string {
  const q = new URLSearchParams();
  if (tab === 'historie') q.set('zalozka', 'historie');
  if (type) q.set('typ', type);
  const s = q.toString();
  return s ? `${base(tenantId)}?${s}` : base(tenantId);
}

const parseTab = (v: unknown): ApprovalTab => (v === 'historie' ? 'historie' : 'ceka');
const parseType = (v: unknown): ApprovalType => (v === 'claude' || v === 'pravidla' ? v : '');

/** Návrat po rozhodnutí z této stránky: jen pevné hodnoty záložky a filtru, nikdy adresa z formuláře. */
export function approvalReturn(tenantId: string, body: Record<string, unknown>): string | null {
  if (body.zpet !== 'ceka' && body.zpet !== 'historie') return null;
  return approvalsHref(tenantId, parseTab(body.zpet), parseType(body.typ));
}

const returnFields = (tab: ApprovalTab, type: ApprovalType) =>
  `<input type="hidden" name="zpet" value="${tab}"><input type="hidden" name="typ" value="${type}">`;

/** Sady změn vidí a rozhoduje jen vlastník (stejně jako /zmeny), návrhy pravidel čte každý s transactions:read. */
export const canSeeSets = (t: TenantScope) => t.membership.role === 'owner';

type Row = {
  kind: 'set' | 'rule';
  id: string;
  status: string;
  created_at: string;
  source: string | null;
  description: string | null;
  operation_count: number | null;
  policy: string | null;
  conditions: string | null;
  actions: string | null;
  confirmations: number | null;
  evidence: string | null;
};

async function loadRows(
  tenant: TenantScope,
  tab: ApprovalTab,
  sets: boolean,
  rules: boolean,
  page: number,
) {
  const policies = JSON.stringify(Object.keys(CHANGE_POLICIES));
  const pending = tab === 'ceka' ? 1 : 0;
  const union = `
    SELECT 'set' AS kind, id, status, created_at, source, description,
      json_array_length(operations) AS operation_count, json_extract(review, '$.policy') AS policy,
      NULL AS conditions, NULL AS actions, NULL AS confirmations, NULL AS evidence
    FROM change_sets WHERE tenant_id = ?1 AND ?2 = 1 AND source IN ('mcp', 'ui')
      AND json_extract(review, '$.policy') IN (SELECT value FROM json_each(?4))
      AND (status = 'proposed') = (?5 = 1)
    UNION ALL
    SELECT 'rule', id, status, created_at, NULL, NULL, NULL, NULL, conditions, actions, confirmations, evidence
    FROM rule_suggestions WHERE tenant_id = ?1 AND ?3 = 1 AND (status = 'pending') = (?5 = 1)`;
  const flags = [sets ? 1 : 0, rules ? 1 : 0, policies, pending] as const;
  const [rows, total] = await Promise.all([
    tenant
      .prepare(
        `SELECT * FROM (${union}) ORDER BY created_at DESC, id LIMIT ?6 OFFSET ?7`,
        ...flags,
        PAGE_SIZE,
        (page - 1) * PAGE_SIZE,
      )
      .all<Row>(),
    tenant.prepare(`SELECT count(*) AS n FROM (${union})`, ...flags).first<{ n: number }>(),
  ]);
  return { rows: rows.results, total: total?.n ?? 0 };
}

/** Počty čekajících položek pro záložku a filtr (stejný výběr jako seznam). */
async function pendingCounts(tenant: TenantScope, sets: boolean) {
  const r = await tenant
    .prepare(
      `SELECT
         CASE WHEN ?2 = 1 THEN (SELECT COUNT(*) FROM change_sets WHERE tenant_id = ?1 AND status = 'proposed'
           AND source IN ('mcp', 'ui') AND json_extract(review, '$.policy') IN (SELECT value FROM json_each(?3)))
         ELSE 0 END AS sets,
         (SELECT COUNT(*) FROM rule_suggestions WHERE tenant_id = ?1 AND status = 'pending') AS rules`,
      sets ? 1 : 0,
      JSON.stringify(Object.keys(CHANGE_POLICIES)),
    )
    .first<{ sets: number; rules: number }>();
  return { sets: r?.sets ?? 0, rules: r?.rules ?? 0 };
}

async function definitionRenderer(tenant: TenantScope) {
  const [accounts, categories, persons] = await Promise.all([
    tenant
      .prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1')
      .all<{ id: string; name: string }>(),
    categoryOptions(tenant),
    personOptions(tenant),
  ]);
  const names: Record<string, Map<string, string>> = {
    accountId: new Map(accounts.results.map((a) => [a.id, a.name])),
    categoryId: new Map(categories.map((a) => [a.id, a.label])),
    personId: new Map(persons.map((a) => [a.id, a.name])),
  };
  return (json: string | null, separator: string) => {
    let value: unknown;
    try {
      value = JSON.parse(json ?? '');
    } catch {
      value = null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Neplatný starší návrh';
    const parts = Object.entries(value).map(
      ([key, val]) =>
        `${escape(Object.hasOwn(LABELS, key) ? LABELS[key]! : key)}: ${escape((Object.hasOwn(names, key) ? names[key]?.get(String(val)) : undefined) ?? (Object.hasOwn(VALUES, String(val)) ? VALUES[String(val)]! : String(val)))}`,
    );
    return parts.length ? parts.join(separator) : 'bez podmínek';
  };
}

const plural = (n: number, one: string, few: string, many: string) =>
  n === 1 ? one : n >= 2 && n <= 4 ? few : many;

const BULK_FORM = 'sady-vybrane';
/** Nejvýš tolik sad v jednom hromadném rozhodnutí (jedna stránka seznamu). */
export const BULK_LIMIT = PAGE_SIZE;
/**
 * Po tolika ms hromadné rozhodnutí další sady nezačne: D1 odmítá dotazy po vyčerpání výkonu za 10 s
 * a stránka po přesměrování (i ostatní uživatelé) potřebuje rezervu.
 */
export const BULK_TIME_BUDGET_MS = 3000;

/** Hromadně jen sady, které jde potvrdit i jednotlivě přímo ze seznamu (katalog má vlastní náhled). */
const bulkSelectable = (r: Row, write: boolean) =>
  write && r.kind === 'set' && r.status === 'proposed' && r.policy !== CATALOG_POLICY;

function bulkBar(tenantId: string, type: ApprovalType): string {
  const action = `${base(tenantId)}/sady`;
  const count = `<span data-selection-count="${BULK_FORM}">0</span>`;
  const open = (
    dialog: string,
    text: string,
    variant: 'primary' | 'reject',
    name: 'check' | 'close',
  ) =>
    button(text, {
      variant,
      icon: name,
      type: 'button',
      attrs: `data-dialog-open="${dialog}" data-requires-selection="${BULK_FORM}" aria-haspopup="dialog" disabled`,
    });
  const dialog = (id: string, title: string, text: string, akce: string, confirm: string) =>
    `<dialog id="${id}" class="modal modal-confirm" aria-labelledby="${id}-title"><h2 id="${id}-title">${title}</h2><p>${text}</p><form method="dialog"><div class="actions">${button(confirm, { variant: akce === 'schvalit' ? 'primary' : 'reject', icon: akce === 'schvalit' ? 'check' : 'close', attrs: `form="${BULK_FORM}" name="akce" value="${akce}"` })}${button('Zrušit', { variant: 'secondary' })}</div></form></dialog>`;
  return `<div class="actions bulk-bar"><label class="bulk-all"><input type="checkbox" data-select-all="${BULK_FORM}"> Vybrat vše na stránce</label>${open('schvalit-vybrane', 'Schválit vybrané', 'primary', 'check')}${open('odmitnout-vybrane', 'Odmítnout vybrané', 'reject', 'close')}<span class="muted">Vybrané sady: ${count}. Najednou nejvýš ${BULK_LIMIT}.</span></div><form id="${BULK_FORM}" method="post" action="${action}">${returnFields('ceka', type)}<input type="hidden" name="potvrzeno" value="1"></form>${dialog(
    'schvalit-vybrane',
    'Schválit vybrané sady',
    `Potvrdit a provést vybrané sady změn (${count})? Každá se provede samostatně se stejnými kontrolami jako při potvrzení jedné sady. Sada, u které se změnil kontext, zůstane ke schválení a ostatní se provedou. Provedenou sadu jde vrátit v historii.`,
    'schvalit',
    'Schválit vybrané',
  )}${dialog(
    'odmitnout-vybrane',
    'Odmítnout vybrané sady',
    `Odmítnout vybrané sady změn (${count})? Nic z nich se neprovede a data se nezmění. Odmítnutou sadu nejde potvrdit, návrh je pak potřeba vytvořit znovu.`,
    'odmitnout',
    'Odmítnout vybrané',
  )}`;
}

type BulkRow = { id: string; status: string; description: string | null; policy: string | null };

const STATUS_REASON: Record<string, BulkReason> = {
  applied: 'applied',
  rejected: 'rejected',
  reverted: 'reverted',
};

/**
 * Rozhodne vybrané sady jednu po druhé stávající cestou `decideApproved` (každá vlastní dávka s guardy, auditem
 * a undo). Neúspěch jedné nezastaví ostatní; přetížená D1 nebo vyčerpaný časový rozpočet zbytek nechá
 * ke schválení, aby se fronta dál nezahlcovala.
 */
async function decideBulk(
  tenant: TenantScope,
  userId: string,
  ids: string[],
  action: 'apply' | 'reject',
) {
  const rows = await tenant
    .prepare(
      `SELECT c.id, c.status, c.description, json_extract(c.review, '$.policy') AS policy
       FROM json_each(?2) j CROSS JOIN change_sets c ON c.tenant_id = ?1 AND c.id = j.value
       WHERE c.source IN ('mcp', 'ui')`,
      JSON.stringify(ids),
    )
    .all<BulkRow>();
  const byId = new Map(rows.results.map((r) => [r.id, r]));
  const n = { provedeno: 0, chyb: 0, nestihlo: 0, odlozeno: 0 };
  const started = Date.now();
  const failed: [string, BulkReason][] = [];
  const fail = (name: string, reason: BulkReason) => {
    n.chyb++;
    if (failed.length < BULK_LISTED)
      failed.push([
        name.length > BULK_NAME_LENGTH ? `${name.slice(0, BULK_NAME_LENGTH).trimEnd()}…` : name,
        reason,
      ]);
  };
  for (const [index, id] of ids.entries()) {
    if (index > 0 && Date.now() - started >= BULK_TIME_BUDGET_MS) {
      n.odlozeno = ids.length - index;
      break;
    }
    const row = byId.get(id);
    const name = row?.description || id;
    if (!row || !row.policy || !Object.hasOwn(CHANGE_POLICIES, row.policy)) fail(name, 'missing');
    else if (row.policy === CATALOG_POLICY) fail(name, 'catalog');
    else if (row.status !== 'proposed') fail(name, STATUS_REASON[row.status] ?? 'context');
    else
      try {
        await decideApproved(tenant, id, userId, action, 'ui');
        n.provedeno++;
      } catch (error) {
        if (isDatabaseBusy(error)) {
          n.nestihlo = ids.length - index;
          break;
        }
        if (error instanceof FlowSourceConflictError) fail(name, 'flowSource');
        else if (error instanceof ToolError) fail(name, 'context');
        else if (error instanceof TenantAccessError) fail(name, 'access');
        else {
          console.error('bulk decision failed', errorSummary(error));
          fail(name, 'error');
        }
      }
  }
  return { n, failed };
}

/** Stav sady po neúspěšném rozhodnutí: opakované odeslání téhož rozhodnutí není konflikt. */
export async function alreadyDecided(
  tenant: TenantScope,
  id: string,
  action: 'apply' | 'reject' | 'revert',
) {
  const status = await tenant
    .prepare('SELECT status FROM change_sets WHERE tenant_id = ?1 AND id = ?2', id)
    .first<string>('status');
  const wanted = { apply: 'applied', reject: 'rejected', revert: 'reverted' } as const;
  if (status !== wanted[action]) return null;
  return action === 'apply'
    ? 'change_already_applied'
    : action === 'reject'
      ? 'change_already_rejected'
      : 'change_already_reverted';
}

function setItem(
  tenantId: string,
  r: Row,
  tab: ApprovalTab,
  type: ApprovalType,
  write: boolean,
): string {
  const tid = encodeURIComponent(tenantId);
  const select = bulkSelectable(r, write)
    ? `<input type="checkbox" class="approval-select" name="id" value="${escape(r.id)}" form="${BULK_FORM}" aria-label="Vybrat sadu ${escape(r.description ?? r.id)}">`
    : '';
  const own = `/t/${tid}/zmeny/${encodeURIComponent(r.id)}`;
  const catalog = r.policy === CATALOG_POLICY;
  const preview = catalog ? `/t/${tid}/kategorie/zmeny/${encodeURIComponent(r.id)}` : own;
  const ops = r.operation_count ?? 0;
  const form = (action: string, text: string, variant: 'primary' | 'secondary' | 'reject') =>
    `<form method="post" action="${own}/${action}" class="inline">${returnFields(tab, type)}${button(
      text,
      {
        variant,
        icon: action === 'potvrdit' ? 'check' : action === 'vratit' ? 'undo' : 'close',
      },
    )}</form>`;
  // Katalog se potvrzuje, odmítá i vrací jen ve svém úplném náhledu (stejně jako na detailu sady).
  const actions = [linkButton('Náhled', preview, { variant: 'secondary', icon: 'eye' })];
  if (write && !catalog && r.status === 'proposed')
    actions.push(form('potvrdit', 'Potvrdit', 'primary'), form('odmitnout', 'Odmítnout', 'reject'));
  if (write && !catalog && r.status === 'applied')
    actions.push(form('vratit', 'Vrátit', 'secondary'));
  const chip =
    r.source === 'mcp'
      ? '<span class="chip chip-claude">Návrh přes MCP</span>'
      : '<span class="chip chip-app">Návrh z aplikace</span>';
  const meta = [
    r.source === 'mcp' ? 'MCP (např. Claude)' : 'Aplikace',
    formatDateTime(r.created_at),
    `${ops} ${plural(ops, 'operace', 'operace', 'operací')}`,
  ];
  if (tab === 'historie') meta.push(SET_STATES[r.status] ?? r.status);
  return `<li class="approval-item">${select}<div class="approval-body"><div class="approval-meta">${chip}<span>${escape(meta.join(' · '))}</span></div><div class="approval-title">${escape(r.description ?? r.id)}</div><div class="approval-detail">${escape(MODULES[r.policy ?? ''] ?? 'Sada změn')}</div></div><div class="actions">${actions.join('')}</div></li>`;
}

function ruleItem(
  tenantId: string,
  r: Row,
  tab: ApprovalTab,
  type: ApprovalType,
  write: boolean,
  definition: (json: string | null, separator: string) => string,
): string {
  const action = `/t/${encodeURIComponent(tenantId)}/pravidla/navrhy/${encodeURIComponent(r.id)}`;
  const confirmations = r.confirmations ?? 0;
  const actions =
    r.status === 'pending' && write
      ? `${confirmations > 0 ? `<form method="post" action="${action}/potvrdit" class="inline">${returnFields(tab, type)}${button('Potvrdit', { icon: 'check' })}</form>` : ''}<form method="post" action="${action}/odmitnout" class="inline">${returnFields(tab, type)}${button('Odmítnout', { variant: 'reject', icon: 'close' })}</form>`
      : '';
  const legacy =
    r.evidence === '[]' && confirmations > 0
      ? '<div class="muted">Starší návrh; pro automatické potvrzení se započítá jen doložený původní pohyb.</div>'
      : '';
  const meta = [
    `oprava ${formatDateTime(r.created_at)}`,
    `potvrzeno ${confirmations}×`,
    ...(tab === 'historie' ? [RULE_STATES[r.status] ?? r.status] : []),
  ];
  return `<li class="approval-item"><div class="approval-body"><div class="approval-meta"><span class="chip chip-rule">Pravidlo z oprav</span><span>${escape(meta.join(' · '))}</span></div><div class="approval-title">${definition(r.conditions, ', ')} → ${definition(r.actions, ', ')}</div>${legacy}</div>${actions ? `<div class="actions">${actions}</div>` : ''}</li>`;
}

/** Hláška po potvrzení sady nabídne Vrátit přes stávající krok vrácení a vrátí se sem. */
function toasts(c: Context<AppEnv>, type: ApprovalType): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  if (flash.k === 'change_applied' && flash.id && canSeeSets(c.get('tenant')))
    toast.action = `<form method="post" action="/t/${encodeURIComponent(c.get('tenant').tenantId)}/zmeny/${encodeURIComponent(flash.id)}/vratit">${returnFields('historie', type)}<button type="submit">Vrátit</button></form>`;
  return [toast];
}

export function approvalRoutes() {
  const app = new Hono<AppEnv>();
  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const owner = canSeeSets(tenant);
    const write = tenant.can('transactions', 'write') && owner;
    const tab = parseTab(c.req.query('zalozka'));
    const type: ApprovalType = owner ? parseType(c.req.query('typ')) : '';
    const page = pageNumber(c.req.query('strana'));
    const sets = owner && type !== 'pravidla';
    const rules = type !== 'claude';
    const [{ rows, total }, counts] = await Promise.all([
      loadRows(tenant, tab, sets, rules, page),
      pendingCounts(tenant, owner),
    ]);
    const definition = rows.some((r) => r.kind === 'rule')
      ? await definitionRenderer(tenant)
      : () => '';
    const pendingTotal = counts.sets + counts.rules;
    const tabLink = (t: ApprovalTab, text: string) =>
      `<a href="${escape(approvalsHref(tenant.tenantId, t, type))}"${t === tab ? ' aria-current="page"' : ''}>${escape(text)}</a>`;
    const tabs = `<nav class="seg-tabs" aria-label="Záložky">${tabLink('ceka', `${owner ? 'Čeká na vás' : 'Čeká na schválení'} (${pendingTotal.toLocaleString('cs-CZ')})`)}${tabLink('historie', 'Historie změn')}</nav>`;
    const filter = owner
      ? `<nav class="chip-filter" aria-label="Typ položek">${TYPES.map(
          ([value, text]) =>
            `<a href="${escape(approvalsHref(tenant.tenantId, tab, value))}"${value === type ? ' aria-current="true"' : ''}>${escape(text)}${tab === 'ceka' ? ` <span class="muted">${(value === 'claude' ? counts.sets : value === 'pravidla' ? counts.rules : pendingTotal).toLocaleString('cs-CZ')}</span>` : ''}</a>`,
        ).join('')}</nav>`
      : '';
    const items = rows
      .map((r) =>
        r.kind === 'set'
          ? setItem(tenant.tenantId, r, tab, type, write)
          : ruleItem(tenant.tenantId, r, tab, type, write, definition),
      )
      .join('');
    const empty =
      tab === 'ceka'
        ? '<p class="muted">Nic nečeká na schválení.</p>'
        : '<p class="muted">Zatím žádné rozhodnuté položky.</p>';
    const intro = owner
      ? '<p class="muted">Jedno místo pro vše, co čeká na vaše rozhodnutí: sady změn navržené přes MCP (např. Claudem) nebo v aplikaci i pravidla odvozená z vašich oprav. Nic se neprovede bez potvrzení; před potvrzením sady si otevřete její náhled.</p>'
      : callout(
          'info',
          '<p>Návrhy pravidel z oprav potvrzuje nebo odmítá vlastník domácnosti.</p>',
        );
    const oneOff =
      write && tab === 'ceka' && type !== 'claude' && counts.rules > 0
        ? `<form method="post" action="/t/${encodeURIComponent(tenant.tenantId)}/pravidla/navrhy-jednorazove/odmitnout" class="inline">${returnFields(tab, type)}${button('Odmítnout návrhy z neopakovaných plateb', { variant: 'secondary', icon: 'close' })}</form>`
        : '';
    const bulk =
      tab === 'ceka' && rows.some((r) => bulkSelectable(r, write))
        ? bulkBar(tenant.tenantId, type)
        : '';
    const href = base(tenant.tenantId);
    const query: Record<string, string> = {};
    if (tab === 'historie') query.zalozka = 'historie';
    if (type) query.typ = type;
    return c.html(
      await tenantPage(
        c,
        'Ke schválení',
        `<div class="approvals"><h1>Ke schválení ${infoTip('navrhy', 'Oprava zařazení vytvoří návrh pravidla, jen když se platba opakuje (podmínky sedí aspoň na dva pohyby). Dvě shodné opravy různých pohybů jej potvrdí automaticky. Protichůdné návrhy zůstávají k ručnímu potvrzení. Pravidlo se použije na budoucí nezařazené pohyby. Sady změn navržené přes MCP nemění data ani učení, dokud je výslovně nepotvrdíte.', 'Jak vznikají návrhy')}</h1>${intro}<div class="approvals-bar">${tabs}${filter}</div>${oneOff ? `<div class="actions">${oneOff}</div>` : ''}${bulk}${items ? `<ul class="approval-list">${items}</ul>` : empty}${pager(href, query, page, total)}</div>`,
        { toasts: toasts(c, type) },
      ),
    );
  });
  app.post('/sady', async (c) => {
    const tenant = c.get('tenant');
    requireOwner(tenant);
    tenant.require('transactions', 'write');
    const body = await c.req.parseBody({ all: true });
    const back = approvalReturn(tenant.tenantId, body) ?? base(tenant.tenantId);
    const action = body.akce === 'schvalit' ? 'apply' : body.akce === 'odmitnout' ? 'reject' : null;
    if (!action) return c.text('Neznámá akce', 400);
    if (body.potvrzeno !== '1') {
      setFlash(c, 'confirm_required');
      return c.redirect(back, 303);
    }
    const ids = [
      ...new Set(
        [body.id].flat().filter((v): v is string => typeof v === 'string' && v.length > 0),
      ),
    ];
    if (!ids.length) {
      setFlash(c, 'changes_bulk_empty');
      return c.redirect(back, 303);
    }
    if (ids.length > BULK_LIMIT) {
      setFlash(c, 'changes_bulk_too_many', { n: { limit: BULK_LIMIT, vybrano: ids.length } });
      return c.redirect(back, 303);
    }
    const { n, failed } = await decideBulk(tenant, c.get('user').id, ids, action);
    setFlash(c, action === 'apply' ? 'changes_bulk_applied' : 'changes_bulk_rejected', {
      n,
      ...(failed.length ? { r: failed } : {}),
    });
    return c.redirect(back, 303);
  });
  return app;
}
