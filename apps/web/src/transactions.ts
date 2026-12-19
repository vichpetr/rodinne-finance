import { Hono, type Context } from 'hono';
import { TRANSACTION_JS_URL } from './transaction-script';
import { boundedBody } from './documents/files';
import { identifier, parseSave, saveTransaction, SaveError, SAVE_FIELDS } from './transaction-save';
import { listTags, MAX_FILTER_TAGS, tagsOf, type Tag } from './tags/domain';
import { parseTagSave, saveTags } from './tags/save';
import { applyChanges } from './changes';
import {
  COVERING_STATEMENT_SQL,
  RECONCILIATION_SQL,
  RECONCILIATION_LABELS,
} from './statements/reconciliation';
import { escape, formatDate, tenantPage } from './layout';
import { setFlash } from './flash';
import { callout, infoTip, label as withIcon, linkButton } from './ui';
import { icon } from './icons';
import { cashBase, cashKind, cashToasts } from './cash/routes';
import { cashCzkSql, LINKED_CASH_JOIN } from './cash/ledger';
import {
  containsSql,
  PAGE_SIZE,
  pageNumber,
  pager,
  searchText,
  selectField,
  Where,
} from './listing';
import type { TenantScope } from './tenancy';
import {
  categoryFitsAmount,
  DIRECTION_MISMATCH,
  fitsSql,
  MISMATCH_LABEL,
} from './category-direction';
import { subtreeSql } from './category-tree';
import {
  categoryMatchSql,
  partCzkSql,
  splitInvalidSql,
  splitJoinSql,
  splitPresentSql,
  splitStateSql,
} from './splits/sql';
import { partsOf, SPLIT_LOCKED, type Part } from './splits/domain';
import type { AppEnv } from './types';
import { filterPanel, filterSummary, periodField } from './filter-panel';
import { MONTHS, periodLabel, periodPresets } from './period';
import { pragueDate } from './recurrence/run';

/**
 * Osoba bankovního pohybu je vždy aktuální vlastník účtu; `transactions.person_id` je jen historický
 * sloupec. NULL znamená neznámého vlastníka. Používá alias `t` a ?1 = tenant.
 */
export const PERSON_SQL =
  '(SELECT owner_person_id FROM accounts WHERE tenant_id = ?1 AND id = t.account_id)';

export const UNKNOWN_OWNER = 'vlastník účtu neznámý';
export const PERSON_DERIVED =
  'Osobu bankovního pohybu nelze měnit: určuje ji vlastník účtu. Změňte vlastníka v nastavení účtu.';

export async function personOptions(tenant: TenantScope) {
  return (
    await tenant
      .prepare('SELECT id, name FROM persons WHERE tenant_id = ?1 AND active = 1 ORDER BY name')
      .all<{ id: string; name: string }>()
  ).results;
}

/** Hodnota filtru kategorie: pohyby bez kategorie. */
const NONE = 'bez';
/** Hodnota filtru kategorie: přiřazená kategorie nesedí ke znaménku částky. */
const MISMATCH = 'nesedi';
const mismatchOf = (column: string) =>
  `(${column} IS NOT NULL AND EXISTS (SELECT 1 FROM categories c WHERE c.tenant_id = ?1 AND c.id = ${column} AND NOT ${fitsSql('c', 't.amount')}))`;
/** Kategorie nesedí ke znaménku; u platně rozděleného pohybu rozhodují jeho části (RFIN-62). */
export const MISMATCH_SQL = categoryMatchSql('t', mismatchOf);

interface TxRow {
  id: string;
  booked_at: string;
  amount: number;
  currency: string;
  amount_czk: number | null;
  counterparty_name: string | null;
  counterparty_account: string | null;
  message: string | null;
  vs: string | null;
  kind: string | null;
  category_id: string | null;
  classified_by: string | null;
  type: string | null;
  rule_id: string | null;
  recurrence: string | null;
  current_category_name: string | null;
  person_id: string | null;
  owner_person_id: string | null;
  owner_name: string | null;
  account_name: string;
  account_id: string | null;
  statement_id: string | null;
  covering_statement_id: string | null;
  reconciliation_state: string;
  source: 'bank' | 'cash';
  split_state: 'valid' | 'invalid' | null;
  recipient_person_id: string | null;
  recipient_name: string | null;
}

/** Hodnota filtru účtu: jen hotovostní pohyby (RFIN-65). */
const CASH = 'hotovost';
const CASH_MISMATCH_SQL = `(ce.category_id IS NOT NULL AND EXISTS (SELECT 1 FROM categories k WHERE k.tenant_id = ?1 AND k.id = ce.category_id AND NOT ${fitsSql('k', 'ce.amount')}))`;
/**
 * Kč hodnota bankovního pohybu v součtech Pohybů: uložený přepočet (koruny i bez něj) po odečtu propojených
 * hotovostních útrat stejně jako `LEDGER_SQL`, takže výběr z bankomatu a útrata nejsou dva výdaje.
 */
const BANK_CZK = `(CASE WHEN l.native IS NULL THEN coalesce(t.amount_czk, CASE WHEN t.currency = 'CZK' THEN t.amount END)
  WHEN l.czk IS NULL THEN NULL
  ELSE coalesce(t.amount_czk, CASE WHEN t.currency = 'CZK' THEN t.amount END) + l.czk END)`;
const CASH_TYPE_SQL = `CASE WHEN ce.recipient_person_id IS NOT NULL THEN 'internal_transfer' WHEN ce.amount < 0 THEN 'expense' ELSE 'income' END`;

export interface CategoryOption {
  id: string;
  label: string;
  direction: string;
  archived?: boolean;
}

export function categoryPath(id: string, byId: Map<string, Record<string, unknown>>): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (let at: string | null = id; at && !seen.has(at) && parts.length < 10;) {
    seen.add(at);
    const row = byId.get(at);
    if (!row) break;
    parts.unshift(String(row.name));
    at = typeof row.parent_id === 'string' ? row.parent_id : null;
  }
  return parts.join(' › ');
}

/** Kategorie s celou cestou „Nadřazená › … › Podkategorie“, seřazené podle ní. */
export async function categoryOptions(
  tenant: TenantScope,
  includeArchived = false,
): Promise<CategoryOption[]> {
  const rows = (
    await tenant
      .prepare(
        'SELECT id, name, parent_id, archived, direction FROM categories WHERE tenant_id = ?1',
      )
      .all<{
        id: string;
        name: string;
        parent_id: string | null;
        archived: number;
        direction: string;
      }>()
  ).results;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return rows
    .filter((r) => includeArchived || r.archived === 0)
    .map((r) => ({
      id: r.id,
      label: categoryPath(r.id, byId) + (includeArchived && r.archived ? ' (archivovaná)' : ''),
      direction: r.direction,
      ...(includeArchived ? { archived: r.archived === 1 } : {}),
    }))
    .sort((a, b) => a.label.localeCompare(b.label, 'cs'));
}

export const formatAmount = (cents: number, currency = 'CZK') =>
  `${(cents / 100).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

const CLASSIFIED: Record<string, string> = {
  rule: 'pravidlem',
  user: 'ručně',
  mcp: 'přes MCP',
  import: 'z importu',
};

/**
 * Typ pohybu podle druhu kategorie, aby ruční změna kategorie seděla i v přehledech. Nezávisí na
 * znaménku ani na `direction`: vratka v kategorii výdaje zůstává výdajem.
 */
export function typeForCategory(kind: string, current: string | null): string | null {
  switch (kind) {
    case 'income':
      return 'income';
    case 'expense':
      return current === 'extraordinary' ? current : 'expense';
    case 'investment':
      return 'investment';
    case 'transfer':
      return current === 'tenant_transfer' ? current : 'internal_transfer';
    default:
      return current;
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const WEEKDAYS = ['Neděle', 'Pondělí', 'Úterý', 'Středa', 'Čtvrtek', 'Pátek', 'Sobota'];

/** Den v týdnu k datu YYYY-MM-DD (kalendářní datum, bez časové zóny). */
function formatWeekday(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? '' : (WEEKDAYS[d.getUTCDay()] ?? '');
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const lastDayOf = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** Celé měsíce `[y, m]` až `[y, m + len - 1]` jako období ve dnech. */
function monthsRange(y: number, m: number, len: number) {
  const end = y * 12 + (m - 1) + len - 1;
  const ey = Math.floor(end / 12),
    em = (end % 12) + 1;
  return { od: `${y}-${pad2(m)}-01`, do: `${ey}-${pad2(em)}-${pad2(lastDayOf(ey, em))}` };
}
type PeriodUnit = 'month' | 'quarter' | 'year';
const UNIT_MONTHS: Record<PeriodUnit, number> = { month: 1, quarter: 3, year: 12 };
function unitRange(unit: PeriodUnit, y: number, m: number) {
  const start = unit === 'month' ? m : unit === 'quarter' ? m - ((m - 1) % 3) : 1;
  return monthsRange(y, start, UNIT_MONTHS[unit]);
}

/**
 * Přepínač období v hlavičce Pohybů: celý měsíc, čtvrtletí nebo rok s šipkami, jinak vlastní nebo celá doba.
 * Jen předvyplní `od`/`do` v adrese.
 */
export function txPeriod(od: string, to: string, today: string) {
  const anchor = od || today;
  const y = Number(anchor.slice(0, 4)),
    m = Number(anchor.slice(5, 7));
  const unit = (['month', 'quarter', 'year'] as PeriodUnit[]).find((u) => {
    const r = unitRange(u, y, m);
    return r.od === od && r.do === to;
  });
  const ranges = Object.fromEntries(
    (['month', 'quarter', 'year'] as PeriodUnit[]).map((u) => [u, unitRange(u, y, m)]),
  ) as Record<PeriodUnit, { od: string; do: string }>;
  if (!unit) return { unit: od || to ? ('custom' as const) : ('all' as const), ranges };
  const shift = (delta: number) => {
    const i = y * 12 + (m - 1) + delta * UNIT_MONTHS[unit];
    return unitRange(unit, Math.floor(i / 12), (i % 12) + 1);
  };
  const month = MONTHS[m - 1] ?? '';
  const label =
    unit === 'month'
      ? `${month.charAt(0).toUpperCase()}${month.slice(1)} ${y}`
      : unit === 'quarter'
        ? `${Math.ceil(m / 3)}. čtvrtletí ${y}`
        : String(y);
  return { unit, ranges, label, prev: shift(-1), next: shift(1) };
}

type TxFilter = {
  id: string;
  kontrola: string;
  ucet: string;
  kategorie: string;
  podkategorie: string;
  osoba: string;
  smer: string;
  typ: string;
  rozdeleni: string;
  od: string;
  do: string;
  hledat: string;
};

const EMPTY_FILTER: TxFilter = {
  id: '',
  kontrola: '',
  ucet: '',
  kategorie: '',
  podkategorie: '',
  osoba: '',
  smer: '',
  typ: '',
  rozdeleni: '',
  od: '',
  do: '',
  hledat: '',
};

const TYPES = [
  'income',
  'expense',
  'investment',
  'extraordinary',
  'internal_transfer',
  'tenant_transfer',
];

function parseFilter(c: Context<AppEnv>) {
  const q = (name: string) => (c.req.query(name) ?? '').trim();
  const search = searchText(c.req.query('hledat'), 'Hledat');
  const filter: TxFilter = {
    id: q('id'),
    kontrola: q('kontrola'),
    ucet: q('ucet'),
    kategorie: q('kategorie'),
    podkategorie: q('podkategorie') === '1' ? '1' : '',
    osoba: q('osoba'),
    smer: q('smer'),
    typ: q('typ'),
    rozdeleni: ['ano', 'nesedi'].includes(q('rozdeleni')) ? q('rozdeleni') : '',
    od: DATE.test(q('od')) ? q('od') : '',
    do: DATE.test(q('do')) ? q('do') : '',
    hledat: search.value,
  };
  const tagFilter = [...new Set(c.req.queries('tag') ?? [])]
    .map((v) => v.trim())
    .filter((v) => identifier(v));
  const tagError =
    tagFilter.length > MAX_FILTER_TAGS
      ? `Filtr může obsahovat nejvýš ${MAX_FILTER_TAGS} tagů (vybráno ${tagFilter.length}).`
      : null;
  return { filter, tagFilter, tagError, search };
}

/**
 * Podmínky filtru Pohybů. Bankovní pohyby (alias t) a hotovost (alias ce, RFIN-65) sdílí číslované
 * parametry jednoho dotazu; `blocked` (chybný vstup) nevrátí nic.
 */
function filterWhere(filter: TxFilter, tagFilter: string[], blocked: boolean) {
  // Bankovní pohyby (alias t) a hotovost (alias ce, RFIN-65) sdílí číslované parametry jednoho dotazu.
  const where = new Where();
  const cash: string[] = [];
  const both = (value: unknown, bank: (p: string) => string, own: (p: string) => string) =>
    cash.push(own(where.add(bank, value)));
  if (filter.id)
    both(
      filter.id,
      (p) => `t.id = ${p}`,
      (p) => `ce.id = ${p}`,
    );
  if (Object.hasOwn(RECONCILIATION_LABELS, filter.kontrola)) {
    where.add((p) => `(${RECONCILIATION_SQL}) = ${p}`, filter.kontrola);
    cash.push('0');
  }
  if (filter.ucet === CASH) where.raw('0');
  else if (filter.ucet) {
    where.add((p) => `t.account_id = ${p}`, filter.ucet);
    cash.push('0');
  }
  // Rozdělený pohyb (RFIN-62) vyhovuje filtru kategorie, má-li vyhovující část; v součtech se pak
  // započtou jen vyhovující části (`partFilter`), v seznamu je pohyb jednou.
  let partFilter: ((column: string) => string) | undefined;
  if (filter.kategorie === NONE) {
    partFilter = (col) => `${col} IS NULL`;
    where.raw(categoryMatchSql('t', partFilter));
    cash.push('ce.category_id IS NULL');
  } else if (filter.kategorie === MISMATCH) {
    partFilter = mismatchOf;
    where.raw(MISMATCH_SQL);
    cash.push(CASH_MISMATCH_SQL);
  } else if (filter.kategorie) {
    const p = where.param(filter.kategorie);
    const cond = (col: string) =>
      filter.podkategorie ? `${col} IN ${subtreeSql(p)}` : `${col} = ${p}`;
    partFilter = cond;
    where.raw(categoryMatchSql('t', cond));
    cash.push(cond('ce.category_id'));
  }
  if (filter.osoba === NONE) {
    where.raw(`${PERSON_SQL} IS NULL`);
    cash.push('ce.person_id IS NULL');
  } else if (filter.osoba)
    both(
      filter.osoba,
      (p) => `${PERSON_SQL} = ${p}`,
      (p) => `ce.person_id = ${p}`,
    );
  if (filter.typ === 'bez') {
    where.raw('t.type IS NULL');
    cash.push('0');
  } else if (TYPES.includes(filter.typ))
    both(
      filter.typ,
      (p) => `t.type = ${p}`,
      (p) => `${CASH_TYPE_SQL} = ${p}`,
    );
  // Rozdělení (RFIN-62) má jen bankovní pohyb; hotovost se s filtrem nezobrazuje.
  if (filter.rozdeleni) {
    where.raw(filter.rozdeleni === 'ano' ? splitPresentSql('t') : splitInvalidSql('t'));
    cash.push('0');
  }
  if (filter.smer === 'prijem') {
    where.raw('t.amount > 0');
    cash.push('ce.amount > 0');
  }
  if (filter.smer === 'vydaj') {
    where.raw('t.amount < 0');
    cash.push('ce.amount < 0');
  }
  if (filter.od)
    both(
      filter.od,
      (p) => `t.booked_at >= ${p}`,
      (p) => `ce.occurred_at >= ${p}`,
    );
  if (filter.do)
    both(
      filter.do,
      (p) => `substr(t.booked_at, 1, 10) <= ${p}`,
      (p) => `ce.occurred_at <= ${p}`,
    );
  if (blocked) {
    where.raw('0');
    cash.push('0');
  } else if (filter.hledat) {
    both(
      filter.hledat,
      (p) => containsSql(['t.counterparty_name', 't.counterparty_account', 't.message', 't.vs'], p),
      (p) => containsSql(['ce.note'], p),
    );
  }
  // Tagy (RFIN-53): pohyb musí mít všechny vybrané (AND). EXISTS drží jeden řádek na pohyb pro počet,
  // součty i stránky. Hotovost tagy nemá, s filtrem tagů se proto nezobrazuje.
  if (!blocked)
    for (const tag of tagFilter)
      where.add(
        (p) =>
          `EXISTS (SELECT 1 FROM transaction_tags tt WHERE tt.tenant_id = ?1 AND tt.transaction_id = t.id AND tt.tag_id = ${p})`,
        tag,
      );
  if (tagFilter.length) cash.push('0');
  return { where, cashWhere: cash.map((clause) => ` AND (${clause})`).join(''), partFilter };
}

const EXPORT_LIMIT = 20000;

/** Buňka CSV; text začínající znakem vzorce dostane apostrof, aby ho tabulkový procesor nespustil. */
function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) && !/^-\d+(,\d+)?$/.test(value) ? `'${value}` : value;
  return /[";\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Bankovní a hotovostní pohyby výběru od nejnovějších; stránkování připojí volající. */
const listSql = (bankWhere: string, cashWhere: string) =>
  `SELECT t.id, t.booked_at, t.amount, t.currency, t.amount_czk, t.counterparty_name, t.counterparty_account,
             t.message, t.vs, t.kind, t.category_id, t.classified_by, t.person_id, t.type, t.rule_id, t.recurrence,
             (SELECT name FROM categories WHERE tenant_id=?1 AND id=t.category_id) AS current_category_name,
             a.owner_person_id, (SELECT name FROM persons WHERE tenant_id=?1 AND id=a.owner_person_id) AS owner_name, a.name AS account_name, t.account_id, t.statement_id,
             ${COVERING_STATEMENT_SQL} AS covering_statement_id, (${RECONCILIATION_SQL}) AS reconciliation_state,
             'bank' AS source, ${splitStateSql('t')} AS split_state, NULL AS recipient_person_id, NULL AS recipient_name
           FROM transactions t JOIN accounts a ON a.tenant_id = t.tenant_id AND a.id = t.account_id
           WHERE t.tenant_id = ?1${bankWhere}
           UNION ALL
           SELECT ce.id, ce.occurred_at, ce.amount, ce.currency, NULL, NULL, NULL, ce.note, NULL, NULL, ce.category_id,
             NULL, ce.person_id, ${CASH_TYPE_SQL}, NULL, NULL,
             (SELECT name FROM categories WHERE tenant_id=?1 AND id=ce.category_id),
             ce.person_id, (SELECT name FROM persons WHERE tenant_id=?1 AND id=ce.person_id), 'Hotovost', NULL, NULL,
             NULL, '', 'cash', NULL, ce.recipient_person_id,
             (SELECT name FROM persons WHERE tenant_id=?1 AND id=ce.recipient_person_id)
           FROM cash_entries ce WHERE ce.tenant_id = ?1${cashWhere}
           ORDER BY booked_at DESC, source, id`;

export function transactionRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/pohyby`;
    const { filter, tagFilter, tagError, search } = parseFilter(c);
    const pageNo = pageNumber(c.req.query('strana'));
    const detailId = (c.req.query('detail') ?? '').trim();
    const { where, cashWhere, partFilter } = filterWhere(
      filter,
      tagFilter,
      !!(search.error || tagError),
    );
    const bankCzk = partFilter
      ? `(CASE WHEN s.id IS NULL THEN ${BANK_CZK} ELSE coalesce(${partCzkSql('t')}, CASE WHEN t.currency = 'CZK' THEN s.amount END) END)`
      : BANK_CZK;
    // Počet pohybů bez kategorie ve zvoleném období pro rychlý pohled.
    const none = filterWhere(
      { ...EMPTY_FILTER, od: filter.od, do: filter.do, kategorie: NONE },
      [],
      false,
    );
    const [rows, totals, accounts, categories, persons, tags, unclassified] = await Promise.all([
      tenant
        .prepare(
          `${listSql(where.sql(), cashWhere)}
           LIMIT ${PAGE_SIZE} OFFSET ${(pageNo - 1) * PAGE_SIZE}`,
          ...where.params,
        )
        .all<TxRow>(),
      tenant
        .prepare(
          `SELECT sum(n) AS n, sum(income) AS income, sum(expense) AS expense FROM (
           SELECT count(DISTINCT t.id) AS n,
             coalesce(sum(CASE WHEN t.amount > 0 THEN ${bankCzk} END), 0) AS income,
             coalesce(sum(CASE WHEN t.amount < 0 THEN ${bankCzk} END), 0) AS expense
           FROM transactions t ${LINKED_CASH_JOIN} ${partFilter ? splitJoinSql('t', partFilter) : ''}
           WHERE t.tenant_id = ?1${where.sql()}
           UNION ALL
           SELECT count(*),
             coalesce(sum(CASE WHEN ce.amount > 0 THEN ${cashCzkSql('ce', 'cw')} END), 0),
             coalesce(sum(CASE WHEN ce.amount < 0 AND ce.recipient_person_id IS NULL THEN ${cashCzkSql('ce', 'cw')} END), 0)
           FROM cash_entries ce LEFT JOIN transactions cw ON cw.tenant_id = ?1 AND cw.id = ce.withdrawal_transaction_id
           WHERE ce.tenant_id = ?1${cashWhere})`,
          ...where.params,
        )
        .first<{ n: number; income: number; expense: number }>(),
      tenant
        .prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1 ORDER BY name')
        .all<{ id: string; name: string }>(),
      categoryOptions(tenant, true),
      personOptions(tenant),
      listTags(tenant),
      tenant
        .prepare(
          `SELECT (SELECT count(*) FROM transactions t WHERE t.tenant_id = ?1${none.where.sql()})
             + (SELECT count(*) FROM cash_entries ce WHERE ce.tenant_id = ?1${none.cashWhere}) AS n`,
          ...none.where.params,
        )
        .first<{ n: number }>(),
    ]);
    const [rowTags, rowParts] = await Promise.all([
      tagsOf(
        tenant,
        rows.results.filter((t) => t.source === 'bank').map((t) => t.id),
      ),
      partsOf(
        tenant,
        rows.results.filter((t) => t.split_state).map((t) => t.id),
      ),
    ]);
    const canEdit = tenant.can('transactions', 'write');
    const label = new Map(categories.map((k) => [k.id, k.label]));
    const back = new URLSearchParams([
      ...Object.entries({ ...filter, strana: pageNo > 1 ? String(pageNo) : '' }).filter(
        ([, v]) => v,
      ),
      ...tagFilter.map((t) => ['tag', t]),
    ]).toString();

    const cashCategoryCell = (t: TxRow) => {
      const current = t.category_id ? categories.find((k) => k.id === t.category_id) : undefined;
      const mismatch =
        current && !categoryFitsAmount(current.direction, t.amount)
          ? `<div class="error-text" data-direction-mismatch>Kategorie ${MISMATCH_LABEL} pohybu</div>`
          : '';
      const edit = canEdit
        ? `<div><a href="${escape(`${cashBase(tenant)}/${encodeURIComponent(t.id)}`)}">Upravit</a></div>`
        : '';
      return `${escape(t.category_id ? (label.get(t.category_id) ?? '?') : '–')}${mismatch}${edit}`;
    };

    const splitCell = (t: TxRow, parts: Part[]) => {
      const invalid =
        t.split_state === 'invalid'
          ? `<div class="error-text" data-split-invalid>Rozdělení nesedí na částku pohybu, v součtech se pohyb počítá celý v kategorii ${escape(t.category_id ? (label.get(t.category_id) ?? '?') : '–')}.</div>`
          : '';
      const list = parts
        .map(
          (p) =>
            `<li>${escape(label.get(p.category_id) ?? '?')} <span class="num">${escape(formatAmount(p.amount, t.currency))}</span>${p.note ? ` <span class="muted">${escape(p.note)}</span>` : ''}</li>`,
        )
        .join('');
      return `<details class="tx-split" data-split="${escape(t.split_state ?? '')}"><summary><span class="chip chip-app">Rozděleno</span> ${parts.length} ${parts.length >= 2 && parts.length <= 4 ? 'části' : 'částí'}</summary><ul>${list}</ul><div class="muted">Kategorie pohybu: ${escape(t.category_id ? (label.get(t.category_id) ?? '?') : '–')}${t.split_state === 'valid' ? ' (v součtech se nepoužívá)' : ''}</div></details>${invalid}${canEdit ? `<div><a href="${escape(`${base}/${encodeURIComponent(t.id)}/rozdeleni`)}">Upravit rozdělení</a></div>` : ''}`;
    };

    const categoryCell = (t: TxRow) => {
      if (t.source === 'cash') return cashCategoryCell(t);
      if (t.split_state) return splitCell(t, rowParts.get(t.id) ?? []);
      const by = t.classified_by ? CLASSIFIED[t.classified_by] : null;
      const byNote = by ? `<div class="muted">${escape(by)}</div>` : '';
      const current = t.category_id ? categories.find((k) => k.id === t.category_id) : undefined;
      const mismatch =
        current && !categoryFitsAmount(current.direction, t.amount)
          ? `<div class="error-text" data-direction-mismatch>Kategorie ${MISMATCH_LABEL} pohybu</div>`
          : '';
      if (!canEdit) {
        return `${escape(t.category_id ? (label.get(t.category_id) ?? '?') : '–')}${mismatch}${byNote}`;
      }
      const rowCategories = [...categories];
      if (t.category_id && !rowCategories.some((k) => k.id === t.category_id))
        rowCategories.push({
          id: t.category_id,
          label: `${t.current_category_name ?? 'Historická kategorie'} (archivovaná)`,
          direction: 'both',
        });
      const options =
        `<option value="">– bez kategorie –</option>` +
        rowCategories
          .filter((k) =>
            k.id === t.category_id
              ? true
              : !k.archived && categoryFitsAmount(k.direction, t.amount),
          )
          .map(
            (k) =>
              `<option value="${escape(k.id)}"${k.id === t.category_id ? ' selected' : ''}>${escape(k.label + (categoryFitsAmount(k.direction, t.amount) ? '' : ` (${MISMATCH_LABEL})`))}</option>`,
          )
          .join('');
      const snapshot = Object.fromEntries(SAVE_FIELDS.map((k) => [k, t[k]]));
      return `<form class="tx-edit" data-save-row data-snapshot="${escape(JSON.stringify(snapshot))}" autocomplete="off" method="post" action="${base}/${encodeURIComponent(t.id)}/ulozit">
          <select disabled name="category_id" aria-label="Kategorie">${options}</select>
          <span data-save-status class="save-state" data-state="idle" hidden></span>
          <button hidden data-save-retry class="secondary" type="button">${withIcon('Zkusit znovu', 'refresh')}</button>
          <a hidden data-save-refresh href="${escape(`${base}?${back}#${encodeURIComponent(t.id)}`)}">Obnovit a porovnat</a>
          <noscript>Pro automatické ukládání zapněte JavaScript.</noscript></form>${mismatch}<div class="muted" data-classified-note>${escape(by ?? '')}</div>${t.type ? `<div><a class="muted" href="${escape(`${base}/${encodeURIComponent(t.id)}/rozdeleni`)}">Rozdělit</a></div>` : ''}`;
    };

    const chip = (tag: Tag, remove: boolean) =>
      `<span class="chip chip-tag${tag.archived ? ' archived' : ''}" data-tag-id="${escape(tag.id)}"${tag.archived ? ' title="Archivovaný tag"' : ''}>${escape(tag.name)}${remove ? `<button type="button" disabled data-tag-remove aria-label="${escape(`Odebrat tag ${tag.name}`)}">×</button>` : ''}</span>`;
    const activeTags = tags.filter((g) => !g.archived);
    const tagCell = (t: TxRow) => {
      if (t.source !== 'bank') return '';
      const own = rowTags.get(t.id) ?? [];
      if (!canEdit)
        return own.length
          ? `<div class="tx-tags">${own.map((g) => chip(g, false)).join('')}</div>`
          : '';
      if (!own.length && !activeTags.length) return '';
      const ids = own.map((g) => g.id).sort();
      const options = activeTags
        .filter((g) => !ids.includes(g.id))
        .map((g) => `<option value="${escape(g.id)}">${escape(g.name)}</option>`)
        .join('');
      return (
        `<div class="tx-tags" data-tag-row data-action="${escape(`${base}/${encodeURIComponent(t.id)}/tagy`)}" data-snapshot="${escape(JSON.stringify({ tag_ids: ids }))}"><span data-tag-chips>${own.map((g) => chip(g, true)).join('')}</span>` +
        `<select disabled data-tag-add aria-label="Přidat tag"><option value="">+ tag</option>${options}</select>` +
        `<span data-save-status class="save-state" data-state="idle" hidden></span>` +
        `<button hidden data-save-retry class="secondary" type="button">${withIcon('Zkusit znovu', 'refresh')}</button>` +
        `<a hidden data-save-refresh href="${escape(`${base}?${back}#${encodeURIComponent(t.id)}`)}">Obnovit a porovnat</a></div>`
      );
    };

    const personCell = (t: TxRow) => {
      if (t.source === 'bank') return t.owner_person_id ? (t.owner_name ?? '?') : UNKNOWN_OWNER;
      if (cashKind(t) === 'handover') return `${t.owner_name ?? '?'} → ${t.recipient_name ?? '?'}`;
      return t.owner_person_id ? (t.owner_name ?? '?') : 'neuvedena';
    };

    const reconciliation = (t: TxRow) => {
      const label = RECONCILIATION_LABELS[t.reconciliation_state];
      if (!label) return '';
      const statementId = t.statement_id ?? t.covering_statement_id;
      const link = statementId
        ? `<div><a href="/t/${encodeURIComponent(tenant.tenantId)}/vypisy?id=${encodeURIComponent(statementId)}">Zobrazit výpis</a></div>`
        : '';
      return `<div class="${t.reconciliation_state === 'missing' ? 'error-text' : 'muted'}">${escape(label)}</div>${link}`;
    };

    // Pohyby po dnech: hlavička dne s počtem a součtem pohybů dne na této stránce (v Kč; cizí měna bez kurzu
    // se nesčítá a je přiznaná). Součty celého výběru nahoře počítá dotaz `totals` podle pravidel ledgeru.
    const days = new Map<string, { n: number; czk: number; unknown: number; more: boolean }>();
    for (const t of rows.results) {
      const day = t.booked_at.slice(0, 10);
      const d = days.get(day) ?? { n: 0, czk: 0, unknown: 0, more: false };
      d.n++;
      const czk = t.currency === 'CZK' ? t.amount : t.amount_czk;
      if (czk === null) d.unknown++;
      else d.czk += czk;
      days.set(day, d);
    }
    const lastDay = rows.results.at(-1)?.booked_at.slice(0, 10);
    const firstDay = rows.results[0]?.booked_at.slice(0, 10);
    if (lastDay && rows.results.length === PAGE_SIZE) days.get(lastDay)!.more = true;
    if (firstDay && pageNo > 1) days.get(firstDay)!.more = true;
    const dayRow = (day: string) => {
      const d = days.get(day)!;
      const note = [
        d.unknown ? `+ ${d.unknown} v cizí měně bez kurzu` : '',
        d.more ? 'den může pokračovat na vedlejší stránce' : '',
      ]
        .filter(Boolean)
        .join(', ');
      return `<tr class="tx-day"><th colspan="2" scope="rowgroup">${escape(formatWeekday(day))} ${escape(formatDate(day))} <span class="muted">· ${d.n} ${d.n === 1 ? 'pohyb' : d.n < 5 ? 'pohyby' : 'pohybů'}</span></th><td class="col-tags"></td><td class="col-person"></td><td class="col-account"></td><td class="num">${escape(formatAmount(d.czk))}${note ? `<div class="muted">${escape(note)}</div>` : ''}</td></tr>`;
    };
    // Boční detail pohybu (?detail=id): jen pohyb z aktuální stránky, nic nového se nenačítá kromě dokladů.
    const listHref = (params: Record<string, string>) => {
      const query = new URLSearchParams(back);
      query.delete('detail');
      for (const [k, v] of Object.entries(params))
        if (v) query.set(k, v);
        else query.delete(k);
      const text = query.toString();
      return text ? `${base}?${text}` : base;
    };
    const detailHref = (id: string) => `${listHref({ detail: id })}#detail`;
    const detail = detailId ? rows.results.find((t) => t.id === detailId) : undefined;
    const detailDocs =
      detail?.source === 'bank' && tenant.can('documents', 'read')
        ? (
            await tenant
              .prepare(
                `SELECT d.id, d.name FROM document_links l JOIN documents d ON d.tenant_id = l.tenant_id AND d.id = l.document_id
                 WHERE l.tenant_id = ?1 AND l.transaction_id = ?2 AND l.active = 1 ORDER BY d.name LIMIT 20`,
                detail.id,
              )
              .all<{ id: string; name: string }>()
          ).results
        : [];
    const drawer = (t: TxRow) => {
      const tenantPath = `/t/${encodeURIComponent(tenant.tenantId)}`;
      const kv = (rows: [string, string][]) =>
        `<dl class="tx-kv">${rows
          .filter(([, v]) => v)
          .map(([k, v]) => `<dt>${escape(k)}</dt><dd>${v}</dd>`)
          .join('')}</dl>`;
      const statementId = t.statement_id ?? t.covering_statement_id;
      const ownTags = rowTags.get(t.id) ?? [];
      const parts = rowParts.get(t.id) ?? [];
      const actions = [
        canEdit && t.source === 'bank' && t.type
          ? linkButton(
              t.split_state ? 'Upravit rozdělení' : 'Rozdělit',
              `${base}/${encodeURIComponent(t.id)}/rozdeleni`,
              { variant: 'secondary', icon: 'sliders' },
            )
          : '',
        canEdit &&
        t.source === 'bank' &&
        tenant.membership.role === 'owner' &&
        (t.counterparty_account || t.counterparty_name)
          ? linkButton(
              'Pravidlo z pohybu',
              `${tenantPath}/pravidla/nove?${new URLSearchParams(
                Object.entries({
                  name: t.counterparty_name ?? '',
                  direction: t.amount < 0 ? 'out' : 'in',
                  accountId: t.account_id ?? '',
                  categoryId: t.category_id ?? '',
                  ...(t.counterparty_account
                    ? { counterpartyAccount: t.counterparty_account }
                    : { counterpartyExact: t.counterparty_name ?? '' }),
                }).filter(([, v]) => v),
              )}`,
              { variant: 'secondary', icon: 'rules' },
            )
          : '',
        canEdit && t.source === 'cash'
          ? linkButton('Upravit', `${cashBase(tenant)}/${encodeURIComponent(t.id)}`, {
              variant: 'secondary',
              icon: 'edit',
            })
          : '',
        statementId
          ? linkButton('Výpis', `${tenantPath}/vypisy?id=${encodeURIComponent(statementId)}`, {
              variant: 'secondary',
              icon: 'statements',
            })
          : '',
      ].filter(Boolean);
      return (
        `<aside class="tx-drawer card" id="detail" aria-label="Detail pohybu"><div class="tx-drawer-head"><span class="muted">${escape(formatWeekday(t.booked_at.slice(0, 10)))} ${escape(formatDate(t.booked_at))}</span><a class="icon-btn" href="${escape(listHref({}))}#${encodeURIComponent(t.id)}" aria-label="Zavřít detail" title="Zavřít detail">×</a></div>` +
        `<h2>${escape(t.counterparty_name || (t.source === 'cash' ? 'Hotovost' : 'Pohyb'))}</h2>` +
        `<div class="tx-drawer-amount ${t.amount < 0 ? 'neg' : 'pos'}">${escape(formatAmount(t.amount, t.currency))}${t.currency !== 'CZK' && t.amount_czk !== null ? ` <span class="muted">≈ ${escape(formatAmount(t.amount_czk))}</span>` : ''}</div>` +
        `<h3>Zařazení</h3>` +
        kv([
          [
            'Kategorie',
            escape(t.category_id ? (label.get(t.category_id) ?? '?') : 'bez kategorie'),
          ],
          ['Zařadil', escape(t.classified_by ? (CLASSIFIED[t.classified_by] ?? '') : '')],
          [
            'Tagy',
            ownTags.map((g) => `<span class="chip chip-tag">${escape(g.name)}</span>`).join(' '),
          ],
          [
            'Rozdělení',
            parts.length
              ? `<ul class="tx-parts">${parts.map((x) => `<li>${escape(label.get(x.category_id) ?? '?')} <span class="num">${escape(formatAmount(x.amount, t.currency))}</span></li>`).join('')}</ul>${t.split_state === 'invalid' ? '<div class="error-text">Rozdělení nesedí na částku pohybu.</div>' : ''}`
              : '',
          ],
          ['Osoba', escape(personCell(t))],
        ]) +
        `<h3>${t.source === 'cash' ? 'Hotovost' : 'Banka'}</h3>` +
        kv([
          ['Účet', escape(t.source === 'cash' ? 'Hotovost' : t.account_name)],
          ['Protiúčet', escape(t.counterparty_account ?? '')],
          ['VS', escape(t.vs ?? '')],
          [t.source === 'cash' ? 'Poznámka' : 'Zpráva', escape(t.message ?? '')],
          ['Druh', escape(t.kind ?? '')],
          ['Kontrola výpisu', escape(RECONCILIATION_LABELS[t.reconciliation_state] ?? '')],
        ]) +
        (detailDocs.length
          ? `<h3>Doklady</h3><ul class="tx-docs">${detailDocs.map((d) => `<li><a href="${escape(`${tenantPath}/doklady/polozky/${encodeURIComponent(d.id)}`)}">${escape(d.name)}</a></li>`).join('')}</ul>`
          : '') +
        (actions.length ? `<div class="actions">${actions.join(' ')}</div>` : '') +
        '</aside>'
      );
    };
    let currentDay = '';
    const subLine = (t: TxRow) =>
      [t.message, t.vs ? `VS ${t.vs}` : '', t.kind].filter(Boolean).join(' · ');
    const table = rows.results.length
      ? `<div class="table-wrap"><table class="tx-table"><thead><tr><th>Pohyb</th><th>Kategorie</th><th class="col-tags">Tagy</th><th class="col-person">Osoba</th><th class="col-account">Účet</th><th class="num">Částka</th></tr></thead><tbody>${rows.results
          .map(
            (t) =>
              (t.booked_at.slice(0, 10) !== currentDay
                ? dayRow((currentDay = t.booked_at.slice(0, 10)))
                : '') +
              `<tr id="${escape(t.id)}"${t.source === 'cash' ? ' data-cash' : ''}${t.id === detail?.id ? ' class="tx-selected" aria-current="true"' : ''}>` +
              `<td class="tx-main"><a class="tx-open" href="${escape(detailHref(t.id))}">${escape(t.counterparty_name || (t.source === 'cash' ? 'Hotovost' : 'Detail'))}</a>${subLine(t) ? `<div class="muted tx-sub">${escape(subLine(t))}</div>` : ''}${reconciliation(t)}</td>` +
              `<td class="tx-cat">${categoryCell(t)}</td><td class="col-tags">${tagCell(t)}</td><td class="col-person" data-owner>${escape(personCell(t))}</td>` +
              `<td class="col-account muted">${t.source === 'cash' ? '<span class="chip chip-app">Hotovost</span>' : escape(t.account_name)}</td>` +
              `<td class="num tx-amount${t.amount < 0 ? '' : ' pos'}">${escape(formatAmount(t.amount, t.currency))}${t.currency !== 'CZK' && t.amount_czk !== null ? `<div class="muted">≈ ${escape(formatAmount(t.amount_czk))}</div>` : ''}</td></tr>`,
          )
          .join('')}</tbody></table></div>`
      : '<p class="muted tx-empty">Žádné pohyby.</p>';

    const SMER: [string, string][] = [
      ['prijem', 'příjmy'],
      ['vydaj', 'výdaje'],
    ];
    const TYP: [string, string][] = [
      ['bez', 'Bez typu'],
      ['income', 'Příjem'],
      ['expense', 'Výdaj'],
      ['investment', 'Investice'],
      ['extraordinary', 'Mimořádný'],
      ['internal_transfer', 'Vlastní převod'],
      ['tenant_transfer', 'Převod mezi rodinami'],
    ];
    const ROZDELENI: [string, string][] = [
      ['ano', 'Rozdělené pohyby'],
      ['nesedi', 'Rozdělení nesedí'],
    ];
    const presets = periodPresets(pragueDate(), 'day', { allTime: true });
    const pick = (options: [string, string][], value: string) =>
      options.find(([v]) => v === value)?.[1] ?? 'neznámá hodnota';
    const categoryName =
      filter.kategorie === NONE
        ? 'bez kategorie'
        : filter.kategorie === MISMATCH
          ? `kategorie ${MISMATCH_LABEL}`
          : (label.get(filter.kategorie) ?? 'neznámá kategorie');
    const summaryText = filterSummary([
      (filter.od || filter.do) && periodLabel(filter.od, filter.do, presets),
      filter.id && 'Vybraný pohyb',
      Object.hasOwn(RECONCILIATION_LABELS, filter.kontrola) &&
        `Kontrola výpisu: ${RECONCILIATION_LABELS[filter.kontrola]}`,
      filter.ucet &&
        `Účet: ${filter.ucet === CASH ? 'Hotovost' : (accounts.results.find((a) => a.id === filter.ucet)?.name ?? 'neznámý účet')}`,
      filter.kategorie &&
        `Kategorie: ${categoryName}${filter.podkategorie ? ' (včetně podkategorií)' : ''}`,
      filter.osoba &&
        `Osoba: ${filter.osoba === NONE ? UNKNOWN_OWNER : (persons.find((x) => x.id === filter.osoba)?.name ?? 'neznámá osoba')}`,
      filter.smer && `Směr: ${pick(SMER, filter.smer)}`,
      filter.typ && `Typ: ${pick(TYP, filter.typ)}`,
      filter.rozdeleni && `Rozdělení: ${pick(ROZDELENI, filter.rozdeleni)}`,
      filter.hledat && `Hledat: „${filter.hledat}“`,
      tagFilter.length > 0 &&
        `Tagy: ${tagFilter.map((id) => tags.find((g) => g.id === id)?.name ?? 'neznámý tag').join(', ')}`,
    ]);
    const hidden = (pairs: [string, string][]) =>
      pairs
        .filter(([, v]) => v)
        .map(([k, v]) => `<input type="hidden" name="${escape(k)}" value="${escape(v)}">`)
        .join('');
    const tagHidden = tagFilter.map((t): [string, string] => ['tag', t]);
    const compactSelect = (name: string, all: string, options: [string, string][], value: string) =>
      `<select name="${name}" aria-label="${escape(all.split(':')[0]!)}"><option value="">${escape(all)}</option>${options
        .map(
          ([v, text]) =>
            `<option value="${escape(v)}"${v === value ? ' selected' : ''}>${escape(text)}</option>`,
        )
        .join('')}</select>`;
    // Hlavní filtry v jedné řadě; ostatní (vlastní období, směr, typ, rozdělení, kontrola, tagy) v Dalších filtrech.
    const filterBar =
      `<form class="tx-filterbar" method="get" action="${escape(base)}" data-autosubmit role="search" aria-label="Filtr pohybů">` +
      `<label class="tx-search">${icon('search', 16)}<input type="search" name="hledat" value="${escape(filter.hledat)}" placeholder="Protistrana, zpráva, VS…" aria-label="Hledat v pohybech"></label>` +
      compactSelect(
        'ucet',
        'Účet: všechny',
        [...accounts.results.map((a): [string, string] => [a.id, a.name]), [CASH, 'Hotovost']],
        filter.ucet,
      ) +
      compactSelect(
        'kategorie',
        'Kategorie: vše',
        [
          [NONE, 'Bez kategorie'],
          [MISMATCH, `Kategorie ${MISMATCH_LABEL}`],
          ...categories.map((k): [string, string] => [k.id, k.label]),
        ],
        filter.kategorie,
      ) +
      compactSelect(
        'osoba',
        'Osoba: všichni',
        [[NONE, UNKNOWN_OWNER], ...persons.map((p): [string, string] => [p.id, p.name])],
        filter.osoba,
      ) +
      hidden([
        ['od', filter.od],
        ['do', filter.do],
        ['podkategorie', filter.podkategorie],
        ['smer', filter.smer],
        ['typ', filter.typ],
        ['rozdeleni', filter.rozdeleni],
        ['kontrola', filter.kontrola],
        ['id', filter.id],
        ...tagHidden,
      ]) +
      `<button type="submit" class="secondary">Použít</button></form>`;
    const filters = filterPanel({
      action: base,
      title: 'Další filtry',
      summary: summaryText,
      active: Object.values(filter).some((v) => v !== '') || tagFilter.length > 0,
      fields: [
        periodField({ mode: 'day', from: filter.od, to: filter.do, presets }),
        `<div class="field-group"><span class="field-label">Kategorie</span><label class="check"><input type="checkbox" name="podkategorie" value="1"${filter.podkategorie ? ' checked' : ''}> včetně podkategorií</label></div>`,
        selectField('smer', 'Směr', SMER, filter.smer),
        selectField('typ', 'Typ', TYP, filter.typ),
        selectField('rozdeleni', 'Rozdělení', ROZDELENI, filter.rozdeleni),
        selectField(
          'kontrola',
          'Kontrola výpisu',
          Object.entries(RECONCILIATION_LABELS),
          filter.kontrola,
        ),
        ...(tags.length
          ? [
              `<fieldset class="tag-filter"><legend>Tagy (pohyb má všechny vybrané)</legend>${tags
                .map(
                  (g) =>
                    `<label class="check"><input type="checkbox" name="tag" value="${escape(g.id)}"${tagFilter.includes(g.id) ? ' checked' : ''}> ${escape(g.name)}${g.archived ? ' (archivovaný)' : ''}</label>`,
                )
                .join('')}</fieldset>`,
            ]
          : []),
        `<input type="hidden" name="hledat" value="${escape(filter.hledat)}">`,
        hidden([
          ['ucet', filter.ucet],
          ['kategorie', filter.kategorie],
          ['osoba', filter.osoba],
          ['id', filter.id],
        ]),
      ],
    });
    const signed = (cents: number) => `${cents > 0 ? '+' : ''}${formatAmount(cents)}`;
    const summary = totals
      ? `<p class="tx-summary" aria-hidden="true">${(totals.n ?? 0).toLocaleString('cs-CZ')} ${totals.n === 1 ? 'pohyb' : totals.n >= 2 && totals.n <= 4 ? 'pohyby' : 'pohybů'} · příjmy <b class="pos">${escape(signed(totals.income))}</b> · výdaje <b>${escape(formatAmount(totals.expense))}</b> · bilance <b class="${totals.income + totals.expense > 0 ? 'pos' : ''}">${escape(signed(totals.income + totals.expense))}</b></p>` +
        `<p class="sr-only">Příjmy ${escape(formatAmount(totals.income))}, výdaje ${escape(formatAmount(totals.expense))}, rozdíl ${escape(formatAmount(totals.income + totals.expense))} (v CZK).</p>`
      : '';

    // Přepínač období v hlavičce a rychlé pohledy: jen předvyplněné filtry v adrese, nic se neukládá.
    const period = txPeriod(filter.od, filter.do, pragueDate());
    const withPeriod = (range?: { od: string; do: string } | null) =>
      listHref({ od: range?.od ?? '', do: range?.do ?? '', strana: '' });
    const units: [string, 'month' | 'quarter' | 'year' | 'all'][] = [
      ['Měsíc', 'month'],
      ['Čtvrtletí', 'quarter'],
      ['Rok', 'year'],
      ['Vše', 'all'],
    ];
    const periodSwitch =
      `<nav class="seg-tabs" aria-label="Období">${units
        .map(
          ([name, unit]) =>
            `<a href="${escape(withPeriod(unit === 'all' ? null : period.ranges[unit]))}"${period.unit === unit ? ' aria-current="true"' : ''}>${name}</a>`,
        )
        .join('')}</nav>` +
      ('label' in period
        ? `<div class="period-nav"><a class="icon-btn" href="${escape(withPeriod(period.prev))}" aria-label="Předchozí období" title="Předchozí období">‹</a><span>${escape(period.label)}</span><a class="icon-btn" href="${escape(withPeriod(period.next))}" aria-label="Další období" title="Další období">›</a></div>`
        : period.unit === 'custom'
          ? `<span class="period-nav"><span>${escape(periodLabel(filter.od, filter.do, presets))}</span></span>`
          : '');
    const views: [string, Record<string, string>, number | null][] = [
      ['Vše', {}, null],
      ['Bez kategorie', { kategorie: NONE }, unclassified?.n ?? null],
      ['Jen výdaje', { smer: 'vydaj' }, null],
      ['Jen příjmy', { smer: 'prijem' }, null],
      ['Hotovost', { ucet: CASH }, null],
    ];
    const activeFilter = Object.entries(filter).filter(([k, v]) => v && k !== 'od' && k !== 'do');
    const quickViews = `<nav class="chip-filter tx-views" aria-label="Rychlé pohledy">${views
      .map(([name, params, n]) => {
        const current =
          !tagFilter.length &&
          activeFilter.length === Object.keys(params).length &&
          activeFilter.every(([k, v]) => params[k] === v);
        const query = new URLSearchParams(
          Object.entries({ ...params, od: filter.od, do: filter.do }).filter(([, v]) => v),
        ).toString();
        return `<a href="${escape(query ? `${base}?${query}` : base)}"${current ? ' aria-current="page"' : ''}>${escape(name)}${n ? ` <span class="chip-count">${n.toLocaleString('cs-CZ')}</span>` : ''}</a>`;
      })
      .join('')}</nav>`;
    const exportQuery = new URLSearchParams(back);
    exportQuery.delete('strana');
    exportQuery.delete('detail');
    const exportHref = `${base}/export.csv${exportQuery.size ? `?${exportQuery}` : ''}`;

    const searchError = [search.error, tagError]
      .filter((e): e is string => !!e)
      .map((e) => callout('error', `<p>${escape(e)}</p>`, true))
      .join('');
    const list = `<div class="tx-list card">${table}<div class="tx-foot">${pager(base, { ...filter, tag: tagFilter }, pageNo, totals?.n ?? 0)}<span class="muted">seskupeno podle dne, součet dne vpravo</span></div></div>`;

    return c.html(
      await tenantPage(
        c,
        'Pohyby',
        `<section class="tx-page" data-autosave data-user="${escape(c.get('user').id)}" data-tags="${escape(JSON.stringify(tags))}" data-server-time="${Date.now()}">` +
          `<div class="page-header"><h1>Pohyby ${infoTip('pohyby', 'Pohyby čekající na výpis jsou předběžné a jsou zahrnuté do součtů. Nespárované pohyby už pokrývá výpis se zkontrolovanými zůstatky, včetně třídenní tolerance data. U bankovního pohybu jde upravit jen kategorie; nabízejí se jen kategorie použitelné pro příjem, nebo výdaj podle znaménka částky. Osoba bankovního pohybu je vždy vlastník účtu a mění se jen u účtu. Výběr z bankomatu i vklad hotovosti jsou běžné bankovní pohyby. Hotovost, která účtem neprošla (např. dárek), zapíše vlastník jako hotovostní pohyb: má štítek Hotovost a započítává se do součtů, Přehledů i Rozpočtu; cizí měna hotovosti se do součtů v CZK nepřepočítává. Tagy jsou volitelné doplňkové označení bankovního pohybu vedle jedné kategorie; filtr tagů ukáže pohyby se všemi vybranými tagy (hotovost tagy nemá).', 'Nápověda k pohybům')}</h1>` +
          `<div class="header-controls">${periodSwitch}${canEdit ? linkButton('Hotovostní pohyb', `${base}/hotovost/novy`, { icon: 'cash', variant: 'secondary' }) : ''}${linkButton('Export CSV', exportHref, { icon: 'download', variant: 'secondary' })}</div></div>` +
          `${quickViews}<div class="tx-toolbar">${filterBar}${summary}</div>${filters}${searchError}${detail ? `<div class="tx-layout">${list}${drawer(detail)}</div>` : list}` +
          `<p class="muted">Výběr kategorie i tagů se ukládá automaticky; upravený řádek zůstane do obnovení i při změně filtru.${canEdit ? ` Tagy spravujete na stránce <a href="/t/${encodeURIComponent(tenant.tenantId)}/tagy">Tagy</a>, opakované rozdělení plateb v <a href="${base}/sablony-rozdeleni">Šablonách rozdělení</a>.` : ''}</p></section>`,
        {
          head: canEdit ? `<script defer src="${TRANSACTION_JS_URL}"></script>` : '',
          toasts: cashToasts(c),
        },
      ),
      search.error || tagError ? 400 : 200,
    );
  });

  // Export výběru do CSV pro tabulkový procesor (středník, desetinná čárka); stejné filtry jako seznam.
  app.get('/export.csv', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const { filter, tagFilter, tagError, search } = parseFilter(c);
    if (search.error || tagError) return c.text(search.error ?? tagError ?? '', 400);
    const { where, cashWhere } = filterWhere(filter, tagFilter, false);
    const [rows, categories] = await Promise.all([
      tenant
        .prepare(`${listSql(where.sql(), cashWhere)} LIMIT ${EXPORT_LIMIT + 1}`, ...where.params)
        .all<TxRow>(),
      categoryOptions(tenant, true),
    ]);
    if (rows.results.length > EXPORT_LIMIT)
      return c.text(
        `Výběr má víc než ${EXPORT_LIMIT.toLocaleString('cs-CZ')} pohybů. Zužte ho filtrem, třeba obdobím.`,
        400,
      );
    const label = new Map(categories.map((k) => [k.id, k.label]));
    const tags = await tagsOf(
      tenant,
      rows.results.filter((t) => t.source === 'bank').map((t) => t.id),
    );
    const decimal = (cents: number | null) =>
      cents === null ? '' : (cents / 100).toFixed(2).replace('.', ',');
    const lines = [
      [
        'Datum',
        'Účet',
        'Protistrana',
        'Protiúčet',
        'VS',
        'Zpráva',
        'Částka',
        'Měna',
        'Částka v Kč',
        'Kategorie',
        'Tagy',
        'Osoba',
      ],
      ...rows.results.map((t) => [
        t.booked_at.slice(0, 10),
        t.source === 'cash' ? 'Hotovost' : t.account_name,
        t.counterparty_name ?? '',
        t.counterparty_account ?? '',
        t.vs ?? '',
        t.message ?? '',
        decimal(t.amount),
        t.currency,
        decimal(t.currency === 'CZK' ? t.amount : t.amount_czk),
        t.category_id ? (label.get(t.category_id) ?? '') : '',
        (tags.get(t.id) ?? []).map((g) => g.name).join(', '),
        t.source === 'bank'
          ? t.owner_person_id
            ? (t.owner_name ?? '')
            : ''
          : (t.owner_name ?? ''),
      ]),
    ];
    const csv = '\uFEFF' + lines.map((row) => row.map(csvCell).join(';')).join('\r\n') + '\r\n';
    return new Response(csv, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="pohyby-${pragueDate()}.csv"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  });

  app.post('/:id/ulozit', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    if (c.req.header('origin') !== new URL(c.req.url).origin)
      return c.json({ error: 'Neplatný původ požadavku.' }, 403);
    if (!c.req.header('content-type')?.startsWith('application/json'))
      return c.json({ error: 'Očekáván JSON požadavek.' }, 400);
    try {
      const bytes = await boundedBody(c.req.raw, 8192);
      const input = parseSave(JSON.parse(new TextDecoder().decode(bytes)));
      const result = await saveTransaction(tenant, c.get('user').id, c.req.param('id'), input);
      return c.json({ ok: true, requestId: input.requestId, ...result });
    } catch (error) {
      if (error instanceof SaveError)
        return c.json(
          { error: error.message, ...(error.current ? { current: error.current } : {}) },
          error.status,
        );
      if (error instanceof SyntaxError) return c.json({ error: 'Neplatný JSON.' }, 400);
      return c.json({ error: 'Uložení se nepodařilo potvrdit. Zkuste znovu.' }, 500);
    }
  });

  app.post('/:id/tagy', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    if (c.req.header('origin') !== new URL(c.req.url).origin)
      return c.json({ error: 'Neplatný původ požadavku.' }, 403);
    if (!c.req.header('content-type')?.startsWith('application/json'))
      return c.json({ error: 'Očekáván JSON požadavek.' }, 400);
    try {
      const bytes = await boundedBody(c.req.raw, 8192);
      const input = parseTagSave(JSON.parse(new TextDecoder().decode(bytes)));
      const result = await saveTags(tenant, c.get('user').id, c.req.param('id'), input);
      return c.json({ ok: true, requestId: input.requestId, ...result });
    } catch (error) {
      if (error instanceof SaveError)
        return c.json(
          { error: error.message, ...(error.current ? { current: error.current } : {}) },
          error.status,
        );
      if (error instanceof SyntaxError) return c.json({ error: 'Neplatný JSON.' }, 400);
      return c.json({ error: 'Uložení se nepodařilo potvrdit. Zkuste znovu.' }, 500);
    }
  });

  app.post('/:id/kategorie', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/pohyby`;
    const tx = await tenant
      .prepare(
        'SELECT id, category_id, type, amount FROM transactions WHERE tenant_id = ?1 AND id = ?2',
        c.req.param('id'),
      )
      .first<{ id: string; category_id: string | null; type: string | null; amount: number }>();
    if (!tx) return c.notFound();
    const body = await c.req.parseBody();
    if (body.person_id !== undefined) return c.text(PERSON_DERIVED, 400);
    const categoryId =
      body.category_id === undefined
        ? tx.category_id
        : typeof body.category_id === 'string' && body.category_id
          ? body.category_id
          : null;
    const category = categoryId
      ? await tenant
          .prepare(
            'SELECT kind, direction FROM categories WHERE tenant_id = ?1 AND id = ?2 AND archived = 0',
            categoryId,
          )
          .first<{ kind: string; direction: string }>()
      : null;
    if (categoryId && !category && categoryId !== tx.category_id)
      return c.text('Neznámá nebo archivovaná kategorie', 400);
    if (
      categoryId !== tx.category_id &&
      (await tenant
        .prepare(
          'SELECT 1 AS x FROM transaction_splits WHERE tenant_id = ?1 AND transaction_id = ?2 LIMIT 1',
          tx.id,
        )
        .first())
    )
      return c.text(SPLIT_LOCKED, 409);
    if (
      category &&
      categoryId !== tx.category_id &&
      !categoryFitsAmount(category.direction, tx.amount)
    )
      return c.text(DIRECTION_MISMATCH, 400);
    const values: Record<string, unknown> = {};
    if (categoryId !== tx.category_id) {
      Object.assign(values, {
        category_id: categoryId,
        classified_by: categoryId ? 'user' : null,
        rule_id: null,
        ...(category ? { type: typeForCategory(category.kind, tx.type) } : {}),
      });
    }
    if (Object.keys(values).length > 0) {
      await applyChanges(
        tenant,
        {
          source: 'ui',
          userId: c.get('user').id,
          description: 'Ruční změna kategorie pohybu',
        },
        [{ action: 'update', entity: 'transactions', id: tx.id, values }],
      );
    }
    const back = new URLSearchParams(typeof body.zpet === 'string' ? body.zpet : '');
    back.delete('ulozeno');
    const query = back.toString();
    setFlash(c, 'category_saved');
    return c.redirect(`${base}${query ? `?${query}` : ''}#${encodeURIComponent(tx.id)}`, 303);
  });

  return app;
}
