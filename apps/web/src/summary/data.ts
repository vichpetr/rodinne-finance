import { bucketStatement, type Bucket } from '../budget/read';
import { addDays as addDay, ATTENTION, STATE_TEXT } from '../contracts/compute';
import {
  BASIS_LABELS,
  deadlinesOverview,
  EVENT_LABELS,
  loadContractData,
  reconcileAll,
} from '../contracts/read';
import { loadOverview } from '../envelopes/read';
import { amount, planText } from '../envelopes/text';
import { CZK } from '../financial-summary';
import { investmentMoney } from '../investments/money';
import { formatDate } from '../layout';
import { maskText } from '../mcp/mask';
import { MIN_PAYMENTS, similarAmount } from '../recurrence/detect';
import { INTERVAL_LABELS } from '../recurrence/routes';
import { addMonths, czk, lastDay, LEDGER_SQL, monthComparison, sumMinor } from '../reports';
import { addDays, periodOf, gaps, type Frequency, type Interval } from '../review/coverage';
import { Context, GROUPS, type ReviewFilter } from '../review/read';
import type { TenantScope } from '../tenancy';

/** Verze obsahu souhrnu; ukládá se k odeslání, aby šlo poznat, jakou podobu příjemce dostal. */
export const SUMMARY_VERSION = 1;

const MONTH_NAMES = [
  'leden',
  'únor',
  'březen',
  'duben',
  'květen',
  'červen',
  'červenec',
  'srpen',
  'září',
  'říjen',
  'listopad',
  'prosinec',
];

export function monthName(month: string): string {
  addMonths(month, 0);
  return `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
}

/** Poslední ukončený kalendářní měsíc vzhledem k pražskému dni `today` (YYYY-MM-DD). */
export function finishedMonth(today: string): string {
  return addMonths(today.slice(0, 7), -1);
}

export type SummaryLink = { label: string; path: string };
export type SectionStatus = 'ok' | 'incomplete' | 'unavailable';
export type SummarySection = {
  key: string;
  title: string;
  status: SectionStatus;
  paragraphs: string[];
  items: string[];
  links: SummaryLink[];
};
export type MonthlySummary = {
  version: number;
  tenantId: string;
  month: string;
  subject: string;
  heading: string;
  /** Jen když nic z podkladů nechybí; jinak je celý souhrn mezisoučet. */
  complete: boolean;
  sections: SummarySection[];
};

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]+/g;

/** Volný text z dat rodiny do souhrnu: bez čísel účtů a karet, bez řídicích znaků, zkrácený. */
export function safeText(value: string | null | undefined, max = 80): string {
  const masked = maskText(String(value ?? '').replace(CONTROL, ' ')).trim();
  return masked.length > max ? `${masked.slice(0, max - 1)}…` : masked;
}

// --- Dostupnost očekávaných výpisů ----------------------------------------------------------------

export type Readiness = {
  /** ready = vše očekávané je nahrané; waiting = chybí a lhůta běží; overdue = chybí a lhůta uplynula. */
  state: 'ready' | 'waiting' | 'overdue';
  deadline: string;
  expected: number;
  missing: { account: string; gaps: Interval[] }[];
};

/**
 * Očekávané výpisy (RFIN-28), jejichž kalendářní období končí v souhrnném měsíci (měsíční vždy, čtvrtletní
 * a roční jen na konci období). Pokrytí je sjednocení nahraných výpisů jako na stránce Ke kontrole.
 */
export async function statementReadiness(
  scope: TenantScope,
  month: string,
  today: string,
  waitDays: number,
): Promise<Readiness> {
  const start = `${month}-01`;
  const end = lastDay(month);
  const yearStart = `${month.slice(0, 4)}-01-01`;
  const [expectations, statements] = await scope.batch([
    scope.prepare(
      `SELECT e.account_id, e.frequency, e.tracking_from, a.name AS account_name, a.closed_at
       FROM statement_expectations e JOIN accounts a ON a.tenant_id = e.tenant_id AND a.id = e.account_id
       WHERE e.tenant_id = ?1 ORDER BY a.name, e.account_id`,
    ),
    scope.prepare(
      `SELECT account_id, substr(period_from, 1, 10) AS "from", substr(period_to, 1, 10) AS "to"
       FROM statements WHERE tenant_id = ?1 AND status = 'imported' AND account_id IS NOT NULL
         AND period_from IS NOT NULL AND period_to IS NOT NULL
         AND substr(period_to, 1, 10) >= ?2 AND substr(period_from, 1, 10) <= ?3`,
      yearStart,
      end,
    ),
  ]);
  const byAccount = new Map<string, Interval[]>();
  for (const s of statements!.results as (Interval & { account_id: string })[]) {
    const list = byAccount.get(s.account_id) ?? [];
    list.push({ from: s.from, to: s.to });
    byAccount.set(s.account_id, list);
  }
  let expected = 0;
  const missing: Readiness['missing'] = [];
  for (const e of expectations!.results as {
    account_id: string;
    frequency: Frequency;
    tracking_from: string;
    account_name: string;
    closed_at: string | null;
  }[]) {
    const period = periodOf(end, e.frequency);
    if (period.to !== end || e.tracking_from > end) continue;
    const closed = e.closed_at ? e.closed_at.slice(0, 10) : null;
    if (closed && closed < period.from) continue;
    const required = {
      from: period.from < e.tracking_from ? e.tracking_from : period.from,
      to: closed && closed < period.to ? closed : period.to,
    };
    if (required.from > required.to || required.to < start) continue;
    expected++;
    const g = gaps(required, byAccount.get(e.account_id) ?? []);
    if (g.length) missing.push({ account: safeText(e.account_name, 60), gaps: g });
  }
  const deadline = addDays(end, waitDays);
  return {
    state: !missing.length ? 'ready' : today <= deadline ? 'waiting' : 'overdue',
    deadline,
    expected,
    missing,
  };
}

// --- Sekce ----------------------------------------------------------------------------------------

const section = (
  key: string,
  title: string,
  status: SectionStatus,
  paragraphs: string[],
  items: string[] = [],
  links: SummaryLink[] = [],
): SummarySection => ({ key, title, status, paragraphs, items, links });

const range = (i: Interval) =>
  i.from === i.to ? formatDate(i.from) : `${formatDate(i.from)} – ${formatDate(i.to)}`;

function readinessSection(r: Readiness, base: string): SummarySection {
  const links = [{ label: 'Očekávané výpisy', path: `${base}/ke-kontrole/ocekavane-vypisy` }];
  if (!r.expected)
    return section(
      'podklady',
      'Stav podkladů',
      'incomplete',
      [
        'Úplnost výpisů za tento měsíc se neověřuje: žádný účet nemá nastavené očekávané výpisy. Souhrn proto nelze označit za úplný.',
      ],
      [],
      links,
    );
  if (!r.missing.length)
    return section(
      'podklady',
      'Stav podkladů',
      'ok',
      [`Všechny očekávané výpisy za měsíc jsou nahrané (${r.expected}).`],
      [],
      links,
    );
  return section(
    'podklady',
    'Stav podkladů',
    'incomplete',
    [
      `Chybí očekávané výpisy (${r.missing.length} z ${r.expected}). Na výpisy se čekalo do ${formatDate(r.deadline)}; částky níže jsou jen známý mezisoučet dostupných pohybů.`,
    ],
    r.missing.map((m) => `${m.account}: chybí ${m.gaps.map(range).join(', ')}`),
    links,
  );
}

async function balanceSection(scope: TenantScope, month: string, base: string) {
  const report = await monthComparison(scope, month);
  const links = [{ label: 'Přehledy za měsíc', path: `${base}/prehledy?od=${month}&do=${month}` }];
  if (!report)
    return {
      clean: false,
      section: section(
        'bilance',
        'Bilance',
        'unavailable',
        [
          'Částky za měsíc nejde bezpečně vyčíslit v celých haléřích. Ověřte zdrojová data v Přehledech.',
        ],
        [],
        links,
      ),
    };
  const { current: c, previous: p } = report;
  const notes: string[] = [];
  if (!c.count)
    notes.push(
      'Za měsíc nejsou žádné dostupné pohyby. Nulový součet není důkazem nulové aktivity.',
    );
  if (c.missingFx)
    notes.push(
      `Chybí přepočet do Kč u ${c.missingFx} pohybů v cizí měně; součty jsou jen známý mezisoučet.`,
    );
  if (c.untyped) notes.push(`Pohyby bez určeného typu: ${c.untyped}. V součtech podle typu chybí.`);
  if (c.sourceWaiting + c.sourceMissing)
    notes.push(
      `Zahrnuje ${c.sourceWaiting + c.sourceMissing} předběžných plateb z oznámení banky, které zatím nejsou potvrzené výpisem.`,
    );
  if (c.cashCount) notes.push(`Zahrnuje hotovost (záznamů: ${c.cashCount}).`);
  const clean =
    Boolean(c.count) && !c.missingFx && !c.untyped && !(c.sourceWaiting + c.sourceMissing);
  return {
    clean,
    section: section(
      'bilance',
      'Bilance',
      clean ? 'ok' : 'incomplete',
      [
        `Příjmy ${c.income}, výdaje ${c.expense}, bilance ${c.balance}. Míra úspor ${c.savingRate}.`,
        `Vloženo do investic ${c.investment}; mimořádné pohyby ${c.extraordinary} (mimo příjmy a výdaje). Vlastní převody se nepočítají.`,
        ...notes,
        `Stejný měsíc předchozího roku (${monthName(addMonths(month, -12))}): příjmy ${p.income}, výdaje ${p.expense}, bilance ${p.balance}.${p.count ? '' : ' Za tento měsíc nejsou dostupné pohyby.'}`,
      ],
      report.differences,
      links,
    ),
  };
}

type ExpenseRow = {
  id: string;
  booked_at: string;
  amount: number;
  currency: string;
  czk_value: number;
  reconciliation_state: string | null;
  category: string | null;
  counterparty: string | null;
};

async function expenseSection(scope: TenantScope, month: string, base: string) {
  const from = `${month}-01`;
  const to = lastDay(month);
  const [top, unknown] = await scope.batch([
    scope.prepare(
      `WITH ledger AS (${LEDGER_SQL}) SELECT t.id, t.booked_at, t.amount, t.currency, ${CZK} AS czk_value,
         t.reconciliation_state, cat.name AS category, tx.counterparty_name AS counterparty
       FROM ledger t LEFT JOIN categories cat ON cat.tenant_id = ?1 AND cat.id = t.category_id
       LEFT JOIN transactions tx ON tx.tenant_id = ?1 AND tx.id = t.id AND t.reconciliation_state IS NOT 'cash'
       WHERE t.type = 'expense' AND t.booked_at >= ?2 AND substr(t.booked_at, 1, 10) <= ?3
         AND ${CZK} IS NOT NULL AND ${CZK} < 0
       ORDER BY ${CZK} ASC, t.booked_at, t.id LIMIT 5`,
      from,
      to,
    ),
    scope.prepare(
      `WITH ledger AS (${LEDGER_SQL}) SELECT count(DISTINCT t.id) AS n FROM ledger t
       WHERE t.type = 'expense' AND t.booked_at >= ?2 AND substr(t.booked_at, 1, 10) <= ?3 AND ${CZK} IS NULL`,
      from,
      to,
    ),
  ]);
  const rows = top!.results as ExpenseRow[];
  const withoutFx = (unknown!.results[0] as { n: number } | undefined)?.n ?? 0;
  const items = rows.map((r) => {
    const who =
      r.reconciliation_state === 'cash'
        ? 'hotovost'
        : safeText(r.counterparty, 60) || 'protistrana neuvedena';
    const native =
      r.currency === 'CZK' ? '' : ` (původně ${investmentMoney(Math.abs(r.amount), r.currency)})`;
    const preliminary =
      r.reconciliation_state === 'waiting' || r.reconciliation_state === 'missing'
        ? ' – předběžné, z oznámení banky'
        : '';
    return `${formatDate(r.booked_at)} · ${safeText(r.category, 60) || 'bez kategorie'} · ${who}: ${czk(-r.czk_value)}${native}${preliminary}`;
  });
  const paragraphs = [
    'Jednotlivé výdaje měsíce seřazené podle částky v Kč (u cizí měny přepočet kurzem ČNB uloženým u pohybu, v závorce původní částka a měna). Hotovostní útraty propojené s výběrem z bankomatu se od výběru odečítají.',
  ];
  if (!rows.length) paragraphs.push('Za měsíc není žádný výdaj se známou částkou v Kč.');
  if (withoutFx)
    paragraphs.push(
      `${withoutFx} výdajů v cizí měně zatím nemá přepočet do Kč, proto v pořadí chybí.`,
    );
  return section('vydaje', 'Největší výdaje', withoutFx ? 'incomplete' : 'ok', paragraphs, items, [
    {
      label: 'Výdaje za měsíc',
      path: `${base}/pohyby?od=${from}&do=${to}&typ=expense`,
    },
  ]);
}

const BUCKET_LABELS: Record<Bucket, string> = {
  monthly: 'Pravidelné měsíční',
  quarterly: 'Pravidelné čtvrtletní',
  yearly: 'Pravidelné roční',
  incidental: 'Nahodilé',
  extraordinary: 'Mimořádné',
  unknown: 'Pravidelnost neurčena',
};

async function budgetSection(scope: TenantScope, month: string, base: string) {
  const rows = (
    await bucketStatement(scope, {
      from: `${month}-01`,
      to: lastDay(month),
      account: '',
      person: '',
    }).all<{ bucket: Bucket; basis: string | null; czk: number; czk_missing: number }>()
  ).results;
  const totals = new Map<Bucket, { czk: number[]; missing: number; detected: boolean }>();
  for (const r of rows) {
    const t = totals.get(r.bucket) ?? { czk: [], missing: 0, detected: false };
    t.czk.push(r.czk);
    t.missing += r.czk_missing;
    t.detected ||= r.basis === 'detected';
    totals.set(r.bucket, t);
  }
  const items: string[] = [];
  let incomplete = false;
  for (const bucket of Object.keys(BUCKET_LABELS) as Bucket[]) {
    const t = totals.get(bucket);
    if (!t) continue;
    incomplete ||= t.missing > 0;
    items.push(
      `${BUCKET_LABELS[bucket]}: ${czk(-sumMinor(t.czk))}${t.missing ? ' (známý mezisoučet, chybí přepočet)' : ''}${t.detected ? '; zčásti odhad detekce' : ''}`,
    );
  }
  return section(
    'rozpocet',
    'Výdaje podle pravidelnosti',
    incomplete ? 'incomplete' : 'ok',
    [
      items.length
        ? 'Skutečné výdaje a mimořádné pohyby měsíce rozdělené podle pravidelnosti stejně jako na stránce Rozpočet; vratky je snižují. Nejde o očekávané platby.'
        : 'Za měsíc nejsou žádné výdaje.',
    ],
    items,
    [{ label: 'Rozpočet', path: `${base}/rozpocet?od=${month}&do=${month}` }],
  );
}

type SeriesRow = {
  id: string;
  counterparty_name: string | null;
  recurrence: string;
  direction: string;
  currency: string;
};

/** Nejvýš tolik řad s platbou v měsíci se v souhrnu vyhodnotí. */
const SERIES_LIMIT = 500;

const LIST_MAX = 10;
const capped = (list: string[]) =>
  list.length > LIST_MAX
    ? [...list.slice(0, LIST_MAX), `… a další (${list.length - LIST_MAX})`]
    : list;

async function recurringSection(scope: TenantScope, month: string, base: string) {
  const from = `${month}-01`;
  const to = lastDay(month);
  const full = scope.membership.role !== 'guest' && scope.can('subscriptions', 'read');
  const [series, payments, subs, prices] = await scope.batch([
    scope.prepare(
      `SELECT s.id, s.counterparty_name, s.recurrence, s.direction, s.currency
       FROM recurring_series s WHERE s.tenant_id = ?1 AND EXISTS (
         SELECT 1 FROM json_each(s.transaction_ids) j CROSS JOIN transactions t ON t.tenant_id = ?1 AND t.id = j.value
         WHERE substr(t.booked_at, 1, 10) BETWEEN ?2 AND ?3)
       ORDER BY s.counterparty_key, s.id LIMIT ?4`,
      from,
      to,
      SERIES_LIMIT,
    ),
    scope.prepare(
      `WITH picked AS (SELECT s.id, s.transaction_ids FROM recurring_series s WHERE s.tenant_id = ?1 AND EXISTS (
         SELECT 1 FROM json_each(s.transaction_ids) j CROSS JOIN transactions t ON t.tenant_id = ?1 AND t.id = j.value
         WHERE substr(t.booked_at, 1, 10) BETWEEN ?2 AND ?3)
       ORDER BY s.counterparty_key, s.id LIMIT ?4)
       SELECT p.id AS series_id, substr(t.booked_at, 1, 10) AS booked_at, t.amount
       FROM picked p CROSS JOIN json_each(p.transaction_ids) j CROSS JOIN transactions t ON t.tenant_id = ?1 AND t.id = j.value
       WHERE substr(t.booked_at, 1, 10) <= ?3 ORDER BY p.id, t.booked_at, t.id`,
      from,
      to,
      SERIES_LIMIT,
    ),
    scope.prepare(
      `SELECT name, frequency FROM subscriptions WHERE tenant_id = ?1 AND ?4 = 1 AND valid_from BETWEEN ?2 AND ?3
       ORDER BY name, id LIMIT 200`,
      from,
      to,
      full ? 1 : 0,
    ),
    scope.prepare(
      `SELECT s.name, p.valid_from, p.amount, p.currency,
         (SELECT q.amount || ' ' || q.currency FROM subscription_prices q WHERE q.tenant_id = ?1
           AND q.subscription_id = p.subscription_id AND q.valid_from < p.valid_from ORDER BY q.valid_from DESC LIMIT 1) AS before
       FROM subscription_prices p JOIN subscriptions s ON s.tenant_id = ?1 AND s.id = p.subscription_id
       WHERE p.tenant_id = ?1 AND ?4 = 1 AND p.valid_from BETWEEN ?2 AND ?3 ORDER BY s.name, p.valid_from LIMIT 200`,
      from,
      to,
      full ? 1 : 0,
    ),
  ]);
  const party = (s: SeriesRow) => safeText(s.counterparty_name, 60) || 'neznámá protistrana';
  const money = (amount: number, currency: string) => investmentMoney(Math.abs(amount), currency);
  const byId = new Map<string, { booked_at: string; amount: number }[]>();
  for (const p of payments!.results as { series_id: string; booked_at: string; amount: number }[]) {
    const list = byId.get(p.series_id) ?? [];
    list.push(p);
    byId.set(p.series_id, list);
  }
  const fresh: string[] = [];
  const changed: string[] = [];
  for (const s of series!.results as SeriesRow[]) {
    const list = byId.get(s.id) ?? [];
    const reached = list[(MIN_PAYMENTS[s.recurrence as keyof typeof MIN_PAYMENTS] ?? 3) - 1];
    if (reached && reached.booked_at >= from)
      fresh.push(
        `Nově rozpoznaná řada: ${party(s)} – ${(INTERVAL_LABELS[s.recurrence] ?? s.recurrence).toLowerCase()} ${s.direction === 'in' ? 'příjem' : 'platba'}, v měsíci ${money(reached.amount, s.currency)}`,
      );
    const i = list.findIndex(
      (p, k) => k > 0 && p.booked_at >= from && !similarAmount(list[k - 1]!.amount, p.amount),
    );
    if (i > 0)
      changed.push(
        `Změna částky: ${party(s)} – ${money(list[i - 1]!.amount, s.currency)} → ${money(list[i]!.amount, s.currency)} od ${formatDate(list[i]!.booked_at)}`,
      );
  }
  const items = [...capped(fresh), ...capped(changed)];
  if (full) {
    const newSubs = (subs!.results as { name: string; frequency: string }[]).map(
      (s) =>
        `Nové předplatné: ${safeText(s.name, 60)} (${(INTERVAL_LABELS[s.frequency] ?? s.frequency).toLowerCase()})`,
    );
    const priceChanges = (
      prices!.results as {
        name: string;
        valid_from: string;
        amount: number;
        currency: string;
        before: string | null;
      }[]
    )
      .filter((p) => p.before)
      .map((p) => {
        const [amount, currency] = p.before!.split(' ');
        return `Nová cena předplatného: ${safeText(p.name, 60)} – ${investmentMoney(Number(amount), currency!)} → ${investmentMoney(p.amount, p.currency)} od ${formatDate(p.valid_from)}`;
      });
    items.push(...capped(newSubs), ...capped(priceChanges));
  }
  const links = [{ label: 'Pravidelné platby', path: `${base}/pravidelne-platby` }];
  if (full) links.push({ label: 'Předplatná', path: `${base}/predplatna` });
  return section(
    'pravidelne',
    'Nové pravidelné platby a změny cen',
    'ok',
    [
      items.length
        ? `Řady pravidelných plateb rozpoznané noční detekcí, posouzené k měsíci podle jejich plateb (nově rozpoznaná = v měsíci přišla platba, se kterou řada poprvé dosáhla potřebného počtu plateb; změna částky = platba v měsíci se liší od předchozí platby řady nad toleranci detekce)${full ? ' a změny v evidenci předplatných podle data platnosti' : ''}.`
        : `Žádná nově rozpoznaná pravidelná platba ani změna částky${full ? ' či ceny předplatného' : ''} v tomto měsíci.`,
    ],
    items,
    links,
  );
}

async function reviewSection(scope: TenantScope, month: string, today: string, base: string) {
  const filter: ReviewFilter = {
    from: `${month}-01`,
    to: lastDay(month),
    account: '',
    person: '',
  };
  const ctx = new Context(today);
  const groups = GROUPS.filter((g) => g.visible(scope));
  const counts = await Promise.all(groups.map((g) => g.count(scope, filter, ctx)));
  const items = groups.flatMap((g, i) => {
    const n = counts[i]!;
    if (!n.total) return [];
    return [
      `${g.label}: ${n.total}${n.truncated ? '+' : ''}${g.filters.period ? '' : ' (za celé období, ne jen tento měsíc)'}`,
    ];
  });
  return section(
    'kontrola',
    'Ke kontrole',
    items.length ? 'incomplete' : 'ok',
    [items.length ? 'Co v datech měsíce chybí nebo nesedí:' : 'Za měsíc nic nečeká na kontrolu.'],
    items,
    [{ label: 'Ke kontrole', path: `${base}/ke-kontrole?od=${month}&do=${month}` }],
  );
}

/**
 * Stav obálek ke dni sestavení souhrnu (ne k minulému měsíci): nedostatečné či neověřitelné krytí a potřebné
 * příspěvky. Obálky jsou virtuální vyčlenění, žádné částky z nich nevstupují do bilance měsíce.
 */
async function envelopeSection(scope: TenantScope, today: string, base: string) {
  const links = [{ label: 'Obálky', path: `${base}/obalky` }];
  let overview;
  try {
    overview = await loadOverview(scope, today, false);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return unavailable('obalky', 'Obálky', 'Částky obálek nejde bezpečně vyčíslit.', links);
  }
  const views = overview.envelopes;
  if (!views.length)
    return section('obalky', 'Obálky', 'ok', ['Žádná obálka není založená.'], [], links);
  const items = views.map((v) => {
    const e = v.envelope;
    const cover =
      v.coverage.state === 'short'
        ? ' Nedostatečné krytí: přidělení přesahuje doložený zůstatek účtu.'
        : v.coverage.state === 'unknown'
          ? ' Krytí nejde ověřit: chybí zůstatek z výpisu.'
          : '';
    const notes = [
      v.coverage.stale ? ' Zůstatek účtu je starý.' : '',
      v.coverage.unverified && v.coverage.state !== 'unknown'
        ? ' Zůstatek účtu není ověřený výpisem s úplnými zůstatky.'
        : '',
    ].join('');
    return `${safeText(e.name)} (vyčleněno ${amount(v.allocated, e.currency)}): ${planText(v.plan, e.currency)}${cover}${notes}`;
  });
  const problem = views.some(
    (v) =>
      v.coverage.state === 'short' ||
      v.coverage.state === 'unknown' ||
      v.coverage.stale ||
      v.coverage.unverified,
  );
  return section(
    'obalky',
    'Obálky',
    problem ? 'incomplete' : 'ok',
    [
      `Stav ke dni ${formatDate(today)}. Obálky jsou jen vyčlenění peněz na účtech, nejde o převody ani výdaje.`,
    ],
    items,
    links,
  );
}

/** Dní dopředu, na které souhrn upozorňuje na termíny smluv. */
export const CONTRACT_HORIZON_DAYS = 60;

/**
 * Výročí a lhůty smluv ke dni sestavení souhrnu (na CONTRACT_HORIZON_DAYS dní dopředu) a úhrady se splatností
 * v souhrnném měsíci, které vyžadují kontrolu. Jen podklad pro upozornění: nic se neodesílá poskytovatelům.
 */
async function contractSection(scope: TenantScope, month: string, today: string, base: string) {
  const key = 'lhuty',
    title = 'Výročí a lhůty';
  if (!scope.can('contracts', 'read'))
    return unavailable(
      key,
      title,
      'Smlouvy a pojistky nemáte zpřístupněné; žádná lhůta tím není potvrzená ani vyřízená.',
    );
  const links = [{ label: 'Smlouvy a pojistky', path: `${base}/smlouvy` }];
  let data;
  try {
    data = await loadContractData(scope, { from: `${month}-01`, to: lastDay(month) });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return unavailable(key, title, 'Částky smluv nejde bezpečně vyčíslit.', links);
  }
  if (!data.contracts.length)
    return section(key, title, 'ok', ['Žádná smlouva ani pojistka není evidovaná.'], [], links);
  const to = addDay(today, CONTRACT_HORIZON_DAYS);
  const overview = deadlinesOverview(data, today, to);
  const items = overview.events.map(
    (e) =>
      `${formatDate(e.date)} – ${safeText(e.contractName)}: ${EVENT_LABELS[e.kind]} (${BASIS_LABELS[e.basis]})`,
  );
  const payments = data.bank
    ? reconcileAll(data, `${month}-01`, lastDay(month), today).flatMap((r) =>
        r.periods
          .filter((p) => ATTENTION.includes(p.state))
          .map(
            (p) =>
              `Úhrada ${safeText(data.contracts.find((c) => c.id === r.contractId)!.name)} se splatností ${formatDate(p.dueOn)}: ${STATE_TEXT[p.state]}.`,
          ),
      )
    : [];
  const paragraphs = [
    `Termíny od ${formatDate(today)} do ${formatDate(to)}. Potvrzené termíny mají přednost před dopočtenými a odhady; o platnosti výpovědi rozhoduje smlouva. Aplikace nic neodesílá.`,
  ];
  if (!overview.complete)
    paragraphs.push(
      `Neúplné podklady pro termíny: ${overview.incomplete.map((i) => safeText(i.name)).join(', ')}.`,
    );
  if (!data.bank) paragraphs.push('Stav úhrad vyžaduje přístup k pohybům.');
  if (!items.length && !payments.length)
    paragraphs.push('V období žádný termín ani úhrada ke kontrole.');
  return section(
    key,
    title,
    overview.complete ? 'ok' : 'incomplete',
    paragraphs,
    [...items, ...payments],
    links,
  );
}

const unavailable = (key: string, title: string, text: string, links: SummaryLink[] = []) =>
  section(key, title, 'unavailable', [text], [], links);

/**
 * Data souhrnu za kalendářní měsíc pro konkrétního čtenáře (jeho role a moduly). Sdílí ho náhled v aplikaci
 * i e-mail; nic nezapisuje. Vyžaduje čtení pohybů.
 */
export async function buildMonthlySummary(
  scope: TenantScope,
  month: string,
  opts: { today: string; waitDays: number; readiness?: Readiness },
): Promise<MonthlySummary> {
  scope.require('transactions', 'read');
  addMonths(month, 0);
  const base = `/t/${encodeURIComponent(scope.tenantId)}`;
  const readiness =
    opts.readiness ?? (await statementReadiness(scope, month, opts.today, opts.waitDays));
  const [balance, expenses, budget, recurring, review, envelopes, contracts] = await Promise.all([
    balanceSection(scope, month, base),
    expenseSection(scope, month, base),
    budgetSection(scope, month, base),
    recurringSection(scope, month, base),
    reviewSection(scope, month, opts.today, base),
    envelopeSection(scope, opts.today, base),
    contractSection(scope, month, opts.today, base),
  ]);
  const sections = [
    readinessSection(readiness, base),
    balance.section,
    expenses,
    budget,
    recurring,
    unavailable(
      'vyuctovani',
      'Vyúčtování',
      'Vyúčtování (zůstatky účastníků předplatných a jiná vyúčtování) souhrn zatím neobsahuje; není to nulový stav.',
      scope.can('subscriptions', 'read')
        ? [{ label: 'Předplatná', path: `${base}/predplatna` }]
        : [],
    ),
    envelopes,
    contracts,
    review,
  ];
  const complete =
    readiness.expected > 0 &&
    readiness.state === 'ready' &&
    balance.clean &&
    expenses.status === 'ok' &&
    budget.status === 'ok';
  const name = monthName(month);
  return {
    version: SUMMARY_VERSION,
    tenantId: scope.tenantId,
    month,
    subject: `Měsíční souhrn – ${name}${complete ? '' : ' (neúplný)'} – ${safeText(scope.membership.tenantName, 60)}`,
    heading: `Měsíční souhrn za ${name}`,
    complete,
    sections,
  };
}
