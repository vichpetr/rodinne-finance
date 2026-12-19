import { Hono, type Context } from 'hono';
import { ChangeError, revertChangeSet } from '../changes';
import { claimFlash, formResult, toastOf, type Toast } from '../flash';
import { escape, formatDate, page, tenantPage } from '../layout';
import { filterPanel, filterSummary, periodField } from '../filter-panel';
import { selectField } from '../listing';
import { periodLabel, periodPresets } from '../period';
import { money } from '../recurrence/routes';
import { propertyLinks } from '../networth/read';
import { pragueDate } from '../recurrence/run';
import { addMonths, lastDay, monthsBetween, safeMinor } from '../reports';
import {
  loadPrices,
  loadSubscriptions,
  termsOf,
  type SubscriptionRow,
} from '../subscriptions/read';
import type { Frequency } from '../subscriptions/schedule';
import type { TenantScope } from '../tenancy';
import { categoryOptions, type CategoryOption } from '../transactions';
import type { AppEnv } from '../types';
import { button, callout, confirmAction, confirmed, infoTip, linkButton } from '../ui';
import {
  addMoney,
  LOAN_ROLES,
  OPERATING_ROLES,
  RENTAL_ROLES,
  rentalResult,
  subscriptionBudget,
  type ExclusionReason,
  type Mapping,
  type MoneyMap,
  type RentalResult,
  type RentalRole,
  type SubscriptionBudget,
} from './compute';
import {
  BUDGET_DESCRIPTIONS,
  BudgetError,
  budgetFailure,
  createMapping,
  createProperty,
  deleteMapping,
  editMapping,
  editProperty,
  mappingState,
  MAX_EVIDENCE,
  MAX_NAME,
  MAX_NOTE,
  propertyState,
  requestSaved,
  shownMapping,
  shownProperty,
  STALE,
  type MappingInput,
} from './domain';
import { loanBudget, type CzkTotal, type LoanMonth, type LoanMonthLine } from './loans';
import {
  bucketStatement,
  loanBudgetData,
  mappingsStatement,
  paidStatement,
  propertiesStatement,
  rentalRows,
  RENTAL_ROW_LIMIT,
  type Basis,
  type BudgetFilter,
  type Bucket,
  type BucketRow,
  type Property,
  type RentalSourceRow,
  type SubscriptionPaid,
} from './read';

const LIST_LIMIT = 500;
const UNDOABLE = new Set(['budget_saved', 'budget_deleted']);

export const ROLE_LABELS: Record<RentalRole, string> = {
  rent: 'Nájemné (skutečně přijaté)',
  association: 'SVJ a správa domu',
  energy: 'Energie a služby',
  repairs: 'Opravy a údržba',
  other_cost: 'Ostatní náklady',
  loan_interest: 'Úvěr – úrok',
  loan_principal: 'Úvěr – jistina',
  loan_payment: 'Úvěr – splátka bez rozdělení na jistinu a úrok',
};

export const REASON_LABELS: Record<ExclusionReason, string> = {
  transfer: 'Převod mezi vlastními účty nebo rodinami – není nájemní příjem ani náklad',
  validity: 'Mimo platnost mapování',
  account: 'Z jiného účtu, než určuje mapování',
  ambiguous: 'Odpovídá více mapováním této nemovitosti – upřesněte účet nebo platnost',
  unset: 'Podíl nenastaven – vlastník musí zadat ověřený podíl',
  overflow: 'Podíly všech nemovitostí na pohybu přesahují celek',
};

const FREQUENCY_SECTIONS: [Frequency, string][] = [
  ['monthly', 'Měsíční platby'],
  ['quarterly', 'Čtvrtletní platby'],
  ['yearly', 'Roční platby'],
];
const BASIS_LABELS: Record<Exclude<Basis, null>, string> = {
  subscription: 'spárovaná úhrada předplatného',
  confirmed: 'potvrzená pravidelnost',
  detected: 'odhad detekce (nepotvrzeno)',
};
const STATUS_LABELS = { active: 'probíhá', paused: 'přerušeno', ended: 'ukončeno' } as const;

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const base = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}/rozpocet`;

/** Částky po měnách; prázdná mapa je „žádné“, nikdy součet různých měn. */
function kpi(label: string, value: string, sub: string): string {
  return `<div class="kpi-card"><div class="kpi-title">${escape(label)}</div><div class="kpi-value">${escape(value)}</div><div class="kpi-foot">${escape(sub)}</div></div>`;
}

function moneyMap(map: MoneyMap, sign = 1n, empty = '–'): string {
  const parts = [...map.entries()]
    .filter(([, v]) => v !== 0n)
    .sort(([a], [b]) => (a === 'CZK' ? -1 : b === 'CZK' ? 1 : a.localeCompare(b)))
    .map(([currency, value]) => money(safeMinor(Number(value * sign)), currency));
  return parts.length ? parts.join('; ') : empty;
}

const czkText = (known: bigint, missing: number, sign = 1n) =>
  `${money(safeMinor(Number(known * sign)), 'CZK')}${missing ? ` (známý mezisoučet, chybí přepočet u ${missing})` : ''}`;

function shareText(m: Pick<Mapping, 'share_numerator' | 'share_denominator'>): string {
  if (m.share_numerator === null || m.share_denominator === null) return 'nenastaveno';
  const pct = ((m.share_numerator / m.share_denominator) * 100).toLocaleString('cs-CZ', {
    maximumFractionDigits: 2,
  });
  return `${m.share_numerator}/${m.share_denominator} (${pct} %)`;
}

function toasts(c: Context<AppEnv>): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  const scope = c.get('tenant');
  if (UNDOABLE.has(flash.k) && flash.id && scope.can('transactions', 'write'))
    toast.action = `<form method="post" action="${base(scope)}/sady/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  return [toast];
}

type Period = { od: string; do: string; filter: BudgetFilter; months: number };

function parsePeriod(c: Context<AppEnv>, today: string): Period {
  const q = (name: string) => (c.req.query(name) ?? '').trim();
  const year = today.slice(0, 4);
  const od = q('od') || `${year}-01`;
  const to = q('do') || `${year}-12`;
  const months = monthsBetween(od, to).length;
  return {
    od,
    do: to,
    months,
    filter: { from: `${od}-01`, to: lastDay(to), account: q('ucet'), person: q('osoba') },
  };
}

function query(p: Period, extra: Record<string, string> = {}): string {
  return new URLSearchParams({
    od: p.od,
    do: p.do,
    ...(p.filter.account ? { ucet: p.filter.account } : {}),
    ...(p.filter.person ? { osoba: p.filter.person } : {}),
    ...extra,
  }).toString();
}

const invalid = (c: Context<AppEnv>, message: string) =>
  c.html(
    page(
      'Neplatné období',
      `<h1>Neplatné období</h1><p>${escape(message)}</p><a href="${base(c.get('tenant'))}">Zvolit období znovu</a>`,
    ),
    400,
  );
const unsafe = (c: Context<AppEnv>) =>
  c.html(
    page(
      'Rozpočet nelze bezpečně vyčíslit',
      '<h1>Rozpočet nelze bezpečně vyčíslit</h1><p>Dostupné částky nebo jejich součty nelze bezpečně zobrazit v celých haléřích. Zužte období či účet a ověřte zdrojová data.</p>',
    ),
    422,
  );

async function filterLists(scope: TenantScope) {
  const [accounts, persons] = await scope.batch([
    scope.prepare('SELECT id, name FROM accounts WHERE tenant_id = ?1 ORDER BY name, id'),
    scope.prepare('SELECT id, name, active FROM persons WHERE tenant_id = ?1 ORDER BY name, id'),
  ]);
  return {
    accounts: accounts!.results as { id: string; name: string }[],
    persons: persons!.results as { id: string; name: string; active: number }[],
  };
}

function filters(
  action: string,
  p: Period,
  lists: Awaited<ReturnType<typeof filterLists>>,
  active: boolean,
  today: string,
): string {
  const presets = periodPresets(today, 'month');
  const person = p.filter.person;
  return filterPanel({
    action,
    summary: filterSummary([
      periodLabel(p.od, p.do, presets),
      p.filter.account &&
        `Účet: ${lists.accounts.find((a) => a.id === p.filter.account)?.name ?? 'neznámý účet'}`,
      person &&
        `Osoba: ${person === 'bez' ? 'vlastník účtu neznámý' : (lists.persons.find((x) => x.id === person)?.name ?? 'neznámá osoba')}`,
    ]),
    active,
    fields: [
      periodField({
        mode: 'month',
        from: p.od,
        to: p.do,
        presets,
        inputAttrs: 'min="0001-01" max="9999-12"',
      }),
      selectField(
        'ucet',
        'Účet',
        lists.accounts.map((a) => [a.id, a.name]),
        p.filter.account,
      ),
      selectField(
        'osoba',
        'Osoba',
        [
          ['bez', 'Vlastník účtu neznámý'],
          ...lists.persons.map(
            (x) => [x.id, `${x.name}${x.active ? '' : ' (neaktivní)'}`] as [string, string],
          ),
        ],
        p.filter.person,
      ),
    ],
  });
}

type SubscriptionLine = { row: SubscriptionRow; budget: SubscriptionBudget; paid: MoneyMap };

function subscriptionTable(lines: SubscriptionLine[]): string {
  if (!lines.length)
    return '<p class="muted">Žádná evidovaná pravidelná platba (předplatné) této frekvence pro tento výběr.</p>';
  return `<div class="table-wrap"><table><thead><tr><th>Platba</th><th>Stav</th><th class="num">Cena za období</th><th class="num">Očekáváno v období</th><th class="num">Z toho splatné do dneška</th><th class="num">Roční očekávaný náklad</th><th class="num">Zaplaceno v období</th></tr></thead><tbody>${lines
    .map(({ row, budget, paid }) => {
      const unpriced = (n: number) => (n ? ` (bez ceny: ${n})` : '');
      return `<tr><td>${escape(row.name)}</td><td>${STATUS_LABELS[row.status]}${row.valid_to ? ` do ${escape(formatDate(row.valid_to))}` : ''}</td><td class="num">${escape(budget.price ? money(budget.price.amount, budget.price.currency) : 'bez ceny')}</td><td class="num">${escape(`${moneyMap(budget.expected, 1n, budget.periods ? '–' : 'nic')}${unpriced(budget.unpriced)}`)}<br><span class="muted">${budget.periods}× splatnost</span></td><td class="num">${escape(`${moneyMap(budget.due, 1n, budget.duePeriods ? '–' : 'nic')}${unpriced(budget.dueUnpriced)}`)}</td><td class="num">${escape(`${moneyMap(budget.annual, 1n, budget.annualPeriods ? '–' : 'nic')}${unpriced(budget.annualUnpriced)}`)}</td><td class="num">${escape(moneyMap(paid, 1n, 'nic potvrzeno'))}</td></tr>`;
    })
    .join('')}</tbody></table></div>`;
}

type Totals = { amount: MoneyMap; czk: bigint; missing: number; n: number };
const emptyTotals = (): Totals => ({ amount: new Map(), czk: 0n, missing: 0, n: 0 });
function addRow(t: Totals, r: BucketRow, amount = r.amount) {
  addMoney(t.amount, r.currency, amount);
  t.czk += BigInt(safeMinor(r.czk));
  t.missing += r.czk_missing;
  t.n += r.n;
}

function categoryLabel(labels: Map<string, string>, id: string | null): string {
  return id ? (labels.get(id) ?? 'Neznámá kategorie') : 'Bez kategorie';
}

/** Skutečné pohyby části rozpočtu po kategorii a původu pravidelnosti; výdaje kladně (vratka sníží). */
function actualTable(rows: BucketRow[], labels: Map<string, string>, withBasis: boolean): string {
  if (!rows.length) return '<p class="muted">Žádné skutečné pohyby za zvolené období.</p>';
  const groups = new Map<string, { category: string | null; basis: Basis; t: Totals }>();
  for (const r of rows) {
    const key = JSON.stringify([r.category_id, withBasis ? r.basis : null]);
    const g = groups.get(key) ?? {
      category: r.category_id,
      basis: withBasis ? r.basis : null,
      t: emptyTotals(),
    };
    addRow(g.t, r);
    groups.set(key, g);
  }
  return `<div class="table-wrap"><table><thead><tr><th class="report-label">Kategorie</th>${withBasis ? '<th>Původ pravidelnosti</th>' : ''}<th class="num">Pohyby</th><th class="num">Zaplaceno (po vratkách)</th><th class="num">V Kč</th></tr></thead><tbody>${[
    ...groups.values(),
  ]
    .sort((a, b) =>
      categoryLabel(labels, a.category).localeCompare(categoryLabel(labels, b.category), 'cs'),
    )
    .map(
      (g) =>
        `<tr><td class="report-label">${escape(categoryLabel(labels, g.category))}</td>${withBasis ? `<td>${escape(g.basis ? BASIS_LABELS[g.basis] : '')}</td>` : ''}<td class="num">${g.t.n}</td><td class="num">${escape(moneyMap(g.t.amount, -1n, '0'))}</td><td class="num">${escape(czkText(g.t.czk, g.t.missing, -1n))}</td></tr>`,
    )
    .join('')}</tbody></table></div>`;
}

function totalsLine(rows: BucketRow[]): { all: Totals; detected: Totals } {
  const all = emptyTotals(),
    detected = emptyTotals();
  for (const r of rows) {
    addRow(all, r);
    if (r.basis === 'detected') addRow(detected, r);
  }
  return { all, detected };
}

function rentalSummaryTable(
  properties: Property[],
  results: Map<string, RentalResult<RentalSourceRow>>,
  link: (id: string) => string,
): string {
  if (!properties.length)
    return '<p class="muted">Žádná pronajímaná nemovitost není nastavená.</p>';
  return `<div class="table-wrap"><table><thead><tr><th>Nemovitost</th><th class="num">Provozní výsledek</th><th class="num">Peněžní tok po splátce úvěru</th><th>Upozornění</th></tr></thead><tbody>${properties
    .map((p) => {
      const r = results.get(p.id)!;
      return `<tr><td><a href="${escape(link(p.id))}">${escape(p.name)}</a>${p.archived ? ' <span class="muted">(archivovaná)</span>' : ''}</td><td class="num">${escape(moneyMap(r.operating, 1n, '0'))}</td><td class="num">${escape(moneyMap(r.cashflow, 1n, '0'))}</td><td>${escape(rentalWarnings(r).join(' '))}</td></tr>`;
    })
    .join('')}</tbody></table></div>`;
}

function rentalWarnings(r: RentalResult): string[] {
  const out: string[] = [];
  const unset = RENTAL_ROLES.filter((role) => r.roles[role].status === 'unset');
  if (unset.length)
    out.push(
      `Podíl nenastaven: ${unset.map((x) => ROLE_LABELS[x]).join(', ')}. Vlastník musí zadat ověřený podíl.`,
    );
  if (r.roles.rent.status === 'none') out.push('Nájemné není namapované.');
  if (LOAN_ROLES.every((role) => r.roles[role].status === 'none'))
    out.push('Úvěrová platba není namapovaná.');
  if (r.unsplitLoan)
    out.push(`Rozdělení na jistinu a úrok chybí u ${r.unsplitLoan} splátek; úrok nelze vyčíslit.`);
  if (r.excluded.length) out.push(`Vyloučené pohyby: ${r.excluded.length}.`);
  if (r.cashflowCzk.missing) out.push(`Chybí přepočet do Kč: ${r.cashflowCzk.missing}.`);
  return out;
}

const HELP = `<p>Rozpočet vychází jen z potvrzených údajů. Očekávání (kolik a kdy se má platit) se počítá z evidovaných pravidelných plateb na stránce Předplatná: každá splatnost s cenou platnou k jejímu datu, s respektem k ukončení a přerušení. Roční platba je jednou ročně celou částkou, nic se nepřepočítává na měsíce. Roční očekávaný náklad je součet splatností za 12 měsíců od začátku zvoleného období.</p><p>Skutečně zaplaceno jsou jen skutečné pohyby (typ výdaj, včetně hotovosti; vratka v kategorii výdaj částku sníží). Frekvenci pohybu určuje spárovaná úhrada předplatného, jinak pravidelnost pohybu nastavená pravidlem, opravou nebo dříve; odhad automatické detekce je uveden zvlášť a výslovnou hodnotu nikdy nepřepisuje. Pohyb bez pravidelnosti je v části Neurčená pravidelnost, nikoli nula. Předpoklad ani plán nejsou zaplacené pohyby.</p><p>Částky jsou v haléřích a po měnách; cizí měny se do Kč přepočítávají jen uloženým kurzem pohybu, očekávání v cizí měně se nepřepočítává.</p>`;

const RENTAL_HELP = `<p>Pronajímaná nemovitost je evidence v aplikaci: vlastník přiřadí kategorie pohybů (volitelně jen z jednoho účtu a na dobu platnosti) k roli – nájemné, SVJ, energie, opravy, ostatní náklady, úvěr (úrok, jistina nebo nerozdělená splátka) – s výslovným podílem doloženým smlouvou, rozpisem úvěru nebo vyúčtováním. Bez podílu je role „nenastaveno“ a pohyby se jen vypíšou jako vyloučené; nic se neodhaduje z popisu pohybu.</p><p>Provozní výsledek = nájemné − SVJ, energie, opravy a ostatní náklady. Peněžní tok po splátce úvěru odečte i úrok, jistinu a nerozdělené splátky. Nejde o účetní ani daňový zisk: vychází jen z doložených plateb ve zvoleném období. Podíl se zaokrouhluje na haléře (polovina od nuly) a zbytek zůstává domácnosti, takže součet podílu a zbytku je vždy původní částka. Převody mezi vlastními účty nejsou nájemní příjem ani náklad.</p>`;

async function rentalData(scope: TenantScope, filter: BudgetFilter) {
  const [props, maps] = await scope.batch([propertiesStatement(scope), mappingsStatement(scope)]);
  const properties = props!.results as Property[];
  const mappings = maps!.results as Mapping[];
  const { rows, truncated } = await rentalRows(scope, filter, [
    ...new Set(mappings.map((m) => m.category_id)),
  ]);
  const results = new Map(
    properties.map((p) => [p.id, rentalResult(p.id, mappings, rows)] as const),
  );
  return { properties, mappings, rows, truncated, results };
}

/** Úvěry s výslovným podílem a majetek z Čistého jmění navázané na nemovitost; jen čtení. */
async function propertyNetWorth(scope: TenantScope, propertyId: string, today: string) {
  const links = await propertyLinks(scope, propertyId, today);
  if (!links.loans.length && !links.assets.length) return '';
  const jmeni = `/t/${encodeURIComponent(scope.tenantId)}/jmeni`;
  const loans = links.loans
    .map(
      (l) =>
        `<li><a href="${jmeni}/uvery/${encodeURIComponent(l.id)}">${escape(l.name)}</a>: podíl ${l.n}/${l.d} (${escape(l.evidence)})${l.part === null ? ' – jistina nedoložena' : ` – z doložené jistiny k ${escape(formatDate(l.as_of))} připadá ${escape(money(l.part, l.currency))}`}</li>`,
    )
    .join('');
  const assets = links.assets
    .map(
      (a) =>
        `<li><a href="${jmeni}/aktiva/${encodeURIComponent(a.id)}">${escape(a.name)}</a>: ${a.value === null ? 'bez ocenění' : `${escape(money(a.value, a.currency))} k ${escape(formatDate(a.as_of))}`}</li>`,
    )
    .join('');
  return `<h2>V čistém jmění</h2><ul class="plain">${loans}${assets}</ul><p class="muted">Podíl úvěru je výslovně zadaný s dokladem; výsledek nemovitosti výše z něj nic nepřepočítává.</p>`;
}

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
const monthName = (month: string) =>
  `${MONTH_NAMES[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;

const LOAN_HELP = `<p>Kolik peněz bude potřeba na splátky úvěrů v tomto a příštím kalendářním měsíci, nezávisle na zvoleném období a filtrech. Zahrnují se jen úvěry (závazky) z Čistého jmění, které v daném měsíci nejsou uzavřené, nejsou po splatnosti a už byly založené; pohledávky se nezahrnují.</p><p>Očekávaná splátka je evidovaná pravidelná splátka úvěru (den po konci měsíce se zkrátí na poslední den). Bez ní je to odhad z poslední pravidelné platby; bez obojího je splátka neznámá a počítá se zvlášť, nikdy jako nula. Zaplaceno = v měsíci je evidovaná pravidelná splátka; mimořádné úhrady se uvádějí jen pro informaci. Částky jsou po měnách, Kč jen kurzem ČNB k dnešku.</p>`;

function loanStatus(l: LoanMonthLine): string {
  const cur = l.loan.currency;
  if (l.status === 'paid')
    return `zaplaceno ${money(safeMinor(Number(l.paid!)), cur)}${l.paidCount > 1 ? ` (${l.paidCount} platby)` : ''}`;
  return l.status === 'overdue' ? '<span class="error-text">po splatnosti</span>' : 'čeká';
}

function loanExpected(l: LoanMonthLine): string {
  if (l.expected === null) return 'neznámá';
  const amount = escape(money(safeMinor(Number(l.expected)), l.loan.currency));
  return l.basis === 'last_payment'
    ? `${amount} <span class="muted">(odhad z poslední platby ${escape(formatDate(l.basisDate))})</span>`
    : amount;
}

function czkLine(t: CzkTotal): string {
  const rates = t.rates.length
    ? ` <span class="muted">(kurz ČNB: ${t.rates.map((r) => `${escape(r.currency)} ${escape(String(r.czkPerUnit).replace('.', ','))} k ${escape(formatDate(r.rateDate))}`).join(', ')})</span>`
    : '';
  const missing = t.missingRates.length
    ? ` <span class="muted">(známý mezisoučet, bez kurzu: ${escape(t.missingRates.join(', '))})</span>`
    : '';
  return `${escape(money(safeMinor(Number(t.known)), 'CZK'))}${missing}${rates}`;
}

function loanMonthHtml(scope: TenantScope, m: LoanMonth): string {
  const jmeni = `/t/${encodeURIComponent(scope.tenantId)}/jmeni/uvery`;
  const title = `${m.current ? 'Tento měsíc' : 'Příští měsíc'} (${monthName(m.month)})`;
  if (!m.lines.length) return `<h3>${escape(title)}</h3><p class="muted">Žádný otevřený úvěr.</p>`;
  const rows = m.lines
    .map(
      (l) =>
        `<tr><td><a href="${jmeni}/${encodeURIComponent(l.loan.id)}">${escape(l.loan.name)}</a> <span class="muted">(${escape(l.loan.counterparty)})</span></td><td>${l.due ? escape(formatDate(l.due)) : '<span class="muted">neurčeno</span>'}</td><td class="num">${loanExpected(l)}</td><td>${loanStatus(l)}</td><td class="num">${l.extraCount ? `${escape(money(safeMinor(Number(l.extra)), l.loan.currency))} <span class="muted">(${l.extraCount}×)</span>` : '–'}</td></tr>`,
    )
    .join('');
  const totals = m.currencies
    .map((t) => {
      const amount = (v: bigint) => escape(money(safeMinor(Number(v)), t.currency));
      const unknown = (n: number) => (n ? ` + neznámá splátka: ${n}` : '');
      return `<tr><td>${escape(t.currency)}</td><td class="num">${amount(t.expected)}${unknown(t.unknown)}${t.estimated ? ` <span class="muted">(z toho odhad: ${t.estimated})</span>` : ''}</td><td class="num">${amount(t.paid)}</td><td class="num"><strong>${amount(t.remaining)}${unknown(t.unknownRemaining)}</strong></td></tr>`;
    })
    .join('');
  return (
    `<h3>${escape(title)}</h3>` +
    `<div class="table-wrap"><table><thead><tr><th>Úvěr</th><th>Splatnost</th><th class="num">Očekávaná splátka</th><th>Stav</th><th class="num">Mimořádné úhrady (jen informace)</th></tr></thead><tbody>${rows}</tbody></table></div>` +
    `<div class="table-wrap"><table><thead><tr><th>Měna</th><th class="num">Očekáváno celkem</th><th class="num">Zaplaceno</th><th class="num">Zbývá zaplatit</th></tr></thead><tbody>${totals}</tbody></table></div>` +
    `<dl class="budget-summary"><dt>Očekáváno celkem v Kč</dt><dd>${czkLine(m.czkExpected)}</dd><dt>Zbývá zaplatit v Kč</dt><dd>${czkLine(m.czkRemaining)}</dd></dl>` +
    (m.unknown
      ? `<p class="muted">Neznámá splátka u ${m.unknown} úvěrů: chybí evidovaná splátka i pravidelná platba. V součtech není (není to nula); doplňte splátku v detailu úvěru.</p>`
      : '')
  );
}

/** Splátky úvěrů tohoto a příštího měsíce; jen s modulem čisté jmění, jinak se sekce nezobrazí vůbec. */
async function loanSection(scope: TenantScope, today: string): Promise<string> {
  if (!scope.can('networth', 'read')) return '';
  const data = await loanBudgetData(scope, today);
  const months = loanBudget(data.loans, data.payments, data.rates, today);
  return `<section aria-labelledby="sekce-uvery"><h2 id="sekce-uvery">Splátky úvěrů ${infoTip('uvery', LOAN_HELP, 'Jak se počítají splátky úvěrů')}</h2>${months.map((m) => loanMonthHtml(scope, m)).join('')}</section>`;
}

export function budgetRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'read');
    const owner = scope.can('transactions', 'write');
    const today = pragueDate();
    let p: Period;
    try {
      p = parsePeriod(c, today);
    } catch (e) {
      return invalid(c, (e as Error).message);
    }
    const annual = { from: p.filter.from, to: lastDay(addMonths(p.od, 11)) };
    const subscriptionsVisible =
      scope.can('subscriptions', 'read') && scope.membership.role !== 'guest';
    let body: string;
    try {
      const [buckets, paid] = await scope.batch([
        bucketStatement(scope, p.filter),
        paidStatement(scope, p.filter),
      ]);
      const bucketRows = buckets!.results as BucketRow[];
      for (const r of bucketRows) for (const k of ['amount', 'czk'] as const) safeMinor(r[k]);
      const labels = new Map(
        (await categoryOptions(scope, true)).map((o: CategoryOption) => [o.id, o.label]),
      );
      const lists = await filterLists(scope);
      const byBucket = (b: Bucket) => bucketRows.filter((r) => r.bucket === b);

      let subs: SubscriptionRow[] = [];
      const lines = new Map<string, SubscriptionLine>();
      if (subscriptionsVisible) {
        subs = (await loadSubscriptions(scope, null, null)).filter(
          (s) =>
            (!p.filter.account || s.account_id === p.filter.account) &&
            (!p.filter.person ||
              (p.filter.person === 'bez'
                ? s.payer_person_id === null
                : s.payer_person_id === p.filter.person)),
        );
        const prices = await loadPrices(
          scope,
          subs.map((s) => s.id),
        );
        const priceDate =
          today < p.filter.from ? p.filter.from : today > p.filter.to ? p.filter.to : today;
        for (const s of subs) {
          const paidMap: MoneyMap = new Map();
          for (const r of paid!.results as SubscriptionPaid[])
            if (r.subscription_id === s.id) addMoney(paidMap, r.currency, safeMinor(r.paid));
          lines.set(s.id, {
            row: s,
            budget: subscriptionBudget(
              termsOf(s, prices.get(s.id) ?? []),
              p.filter,
              annual,
              today,
              priceDate,
            ),
            paid: paidMap,
          });
        }
      }

      const notices: string[] = [];
      if (p.filter.to > today)
        notices.push(
          callout(
            'info',
            `<p>Období ještě neskončilo (do ${escape(formatDate(p.filter.to))}). Zaplaceno zahrnuje jen dosavadní pohyby; porovnávejte se sloupcem „Z toho splatné do dneška“.</p>`,
          ),
        );
      if (!subscriptionsVisible)
        notices.push(
          callout(
            'info',
            '<p>Evidenci pravidelných plateb (předplatná) s očekávanými částkami nevidíte; zobrazují se jen skutečné pohyby.</p>',
          ),
        );
      const all = totalsLine(bucketRows);
      if (all.all.missing)
        notices.push(
          callout(
            'warning',
            `<p>Chybí přepočet cizí měny do Kč u ${all.all.missing} pohybů. Součty v Kč jsou známé mezisoučty; částky v původní měně jsou úplné.</p>`,
          ),
        );
      if (all.detected.n)
        notices.push(
          callout(
            'info',
            `<p>Pravidelnost ${all.detected.n} pohybů je jen odhad automatické detekce (nepotvrzeno). V tabulkách je uvedena zvlášť; potvrdit ji lze pravidlem nebo opravou pohybu.</p>`,
          ),
        );
      const conflicts = bucketRows.reduce((s, r) => s + r.conflicts, 0);
      if (conflicts)
        notices.push(
          callout(
            'warning',
            `<p>U ${conflicts} pohybů spárovaných s předplatným se pravidelnost pohybu liší od frekvence předplatného. Rozpočet použije frekvenci předplatného.</p>`,
          ),
        );

      const regularPaid: MoneyMap = new Map();
      const regularExpected: MoneyMap = new Map();
      const sections = FREQUENCY_SECTIONS.map(([freq, title]) => {
        const subLines = subs.filter((s) => s.frequency === freq).map((s) => lines.get(s.id)!);
        const expectedAnnual: MoneyMap = new Map(),
          expectedPeriod: MoneyMap = new Map(),
          paidConfirmed: MoneyMap = new Map();
        let unpriced = 0;
        for (const l of subLines) {
          for (const [cur, v] of l.budget.annual) addMoney(expectedAnnual, cur, v);
          for (const [cur, v] of l.budget.expected) addMoney(expectedPeriod, cur, v);
          for (const [cur, v] of l.paid) addMoney(paidConfirmed, cur, v);
          unpriced += l.budget.annualUnpriced;
        }
        const rows = byBucket(freq);
        const t = totalsLine(rows);
        for (const [cur, v] of t.all.amount) addMoney(regularPaid, cur, v);
        for (const [cur, v] of expectedPeriod) addMoney(regularExpected, cur, v);
        const summary = `<dl class="budget-summary"><dt>Roční očekávaný náklad (evidované platby)</dt><dd>${escape(moneyMap(expectedAnnual, 1n, subscriptionsVisible ? 'nic' : 'nedostupné'))}${unpriced ? ` <span class="muted">(bez ceny: ${unpriced} splatností – neznámé, ne nula)</span>` : ''}</dd><dt>Očekáváno ve zvoleném období</dt><dd>${escape(moneyMap(expectedPeriod, 1n, subscriptionsVisible ? 'nic' : 'nedostupné'))}</dd><dt>Skutečně zaplaceno v období (pohyby této frekvence)</dt><dd>${escape(moneyMap(t.all.amount, -1n, '0'))} <span class="muted">· ${escape(czkText(t.all.czk, t.all.missing, -1n))} · pohybů ${t.all.n}${t.detected.n ? `, z toho odhad detekce ${escape(moneyMap(t.detected.amount, -1n, '0'))}` : ''}</span></dd></dl>`;
        return `<section aria-labelledby="sekce-${freq}"><h2 id="sekce-${freq}">${title}</h2>${summary}${subscriptionsVisible ? `<h3>Evidované platby</h3>${subscriptionTable(subLines)}` : ''}<h3>Skutečné pohyby</h3>${actualTable(rows, labels, true)}</section>`;
      }).join('');

      const incidental = byBucket('incidental');
      const extraordinary = byBucket('extraordinary');
      const unknown = byBucket('unknown');
      const extraOut = emptyTotals(),
        extraIn = emptyTotals();
      for (const r of extraordinary) {
        addMoney(extraOut.amount, r.currency, r.outflow);
        addMoney(extraIn.amount, r.currency, r.inflow);
      }
      const ti = totalsLine(incidental).all,
        tu = totalsLine(unknown).all;
      const rental = await rentalData(scope, p.filter);
      const shown = rental.properties.filter(
        (x) => !x.archived || rental.results.get(x.id)!.included.length,
      );
      const propertyForm = owner
        ? `<details class="card"><summary>Přidat pronajímanou nemovitost</summary><form method="post" action="${base(scope)}/nemovitosti" class="stack"><input type="hidden" name="pozadavek" value="${crypto.randomUUID()}"><label>Název <input name="nazev" maxlength="${MAX_NAME}" required placeholder="Pronajímaná nemovitost"></label><label>Poznámka <input name="poznamka" maxlength="${MAX_NOTE}"></label><div class="actions">${button('Přidat', { icon: 'plus' })}</div></form></details>`
        : '';
      body =
        `<div class="budget reports"><div class="page-header"><div><h1>Rozpočet ${infoTip('rozpocet', HELP, 'Jak rozpočet počítá')}</h1><div class="page-sub">Očekávané platby z evidence proti skutečným výdajům za zvolené období, podle pravidelnosti.</div></div>` +
        `<div class="header-controls">${linkButton('Přehledy', `/t/${encodeURIComponent(scope.tenantId)}/prehledy?${query(p)}`, { variant: 'secondary', icon: 'finance' })}</div></div>` +
        filters(
          base(scope),
          p,
          lists,
          Boolean(c.req.query('od') || c.req.query('do') || p.filter.account || p.filter.person),
          today,
        ) +
        `<div class="kpi-row bd-kpis">` +
        kpi(
          'Pravidelné platby',
          moneyMap(regularPaid, -1n, '0'),
          subscriptionsVisible
            ? `očekáváno z evidence: ${moneyMap(regularExpected, 1n, 'nic')}`
            : 'měsíční, čtvrtletní a roční',
        ) +
        kpi('Nahodilé výdaje', moneyMap(ti.amount, -1n, '0'), `pohybů ${ti.n}`) +
        kpi('Mimořádné výdaje', moneyMap(extraOut.amount, -1n, '0'), 'mimo běžné výdaje') +
        kpi(
          'Neurčená pravidelnost',
          moneyMap(tu.amount, -1n, '0'),
          `pohybů ${tu.n} · frekvence neznámá`,
        ) +
        `</div>` +
        notices.join('') +
        (await loanSection(scope, today)) +
        sections +
        `<section aria-labelledby="sekce-nahodile"><h2 id="sekce-nahodile">Nahodilé a jednorázové výdaje</h2><p>Zaplaceno: ${escape(moneyMap(ti.amount, -1n, '0'))} <span class="muted">· ${escape(czkText(ti.czk, ti.missing, -1n))} · pohybů ${ti.n}</span></p>${actualTable(incidental, labels, true)}</section>` +
        `<section aria-labelledby="sekce-mimoradne"><h2 id="sekce-mimoradne">Mimořádné pohyby</h2><p>Mimořádné výdaje: ${escape(moneyMap(extraOut.amount, -1n, '0'))}; mimořádné příjmy a vratky: ${escape(moneyMap(extraIn.amount, 1n, '0'))}. Vedou se mimo běžné výdaje (typ pohybu Mimořádné).</p>${actualTable(extraordinary, labels, false)}</section>` +
        `<section aria-labelledby="sekce-neurceno"><h2 id="sekce-neurceno">Neurčená pravidelnost</h2><p>Výdaje bez určené pravidelnosti (včetně hotovosti): ${escape(moneyMap(tu.amount, -1n, '0'))} <span class="muted">· pohybů ${tu.n}</span>. Frekvence je neznámá, nepočítá se jako nula ani jako nahodilá.</p>${actualTable(unknown, labels, false)}</section>` +
        `<section aria-labelledby="sekce-nemovitosti"><h2 id="sekce-nemovitosti">Pronajímané nemovitosti ${infoTip('nemovitost', RENTAL_HELP, 'Jak se počítá výsledek nemovitosti')}</h2>${rental.truncated ? callout('warning', `<p>Zdrojových pohybů je víc než ${RENTAL_ROW_LIMIT}; výsledek nemovitostí je neúplný. Zužte období.</p>`) : ''}${rentalSummaryTable(shown, rental.results, (id) => `${base(scope)}/nemovitosti/${encodeURIComponent(id)}?${query(p)}`)}${propertyForm}</section>` +
        (owner ? await historySection(scope) : '') +
        '</div>';
    } catch (error) {
      if (error instanceof RangeError || /overflow/i.test(String(error))) return unsafe(c);
      throw error;
    }
    return c.html(await tenantPage(c, 'Rozpočet', body, { toasts: toasts(c) }));
  });

  app.get('/nemovitosti/:id', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'read');
    const owner = scope.can('transactions', 'write');
    const today = pragueDate();
    let p: Period;
    try {
      p = parsePeriod(c, today);
    } catch (e) {
      return invalid(c, (e as Error).message);
    }
    let body: string;
    try {
      const rental = await rentalData(scope, p.filter);
      const property = rental.properties.find((x) => x.id === c.req.param('id'));
      if (!property) return c.notFound();
      const result = rental.results.get(property.id)!;
      const options = await categoryOptions(scope, true);
      const labels = new Map(options.map((o) => [o.id, o.label]));
      const lists = await filterLists(scope);
      const accountNames = new Map(lists.accounts.map((a) => [a.id, a.name]));
      const mappings = rental.mappings.filter((m) => m.property_id === property.id);
      const self = `${base(scope)}/nemovitosti/${encodeURIComponent(property.id)}`;
      const roleRow = (role: RentalRole) => {
        const r = result.roles[role];
        const status =
          r.status === 'none' ? 'bez mapování' : r.status === 'unset' ? 'nenastaveno' : '';
        return `<tr><td>${escape(ROLE_LABELS[role])}${status ? ` <span class="muted">(${status})</span>` : ''}</td><td class="num">${r.count}</td><td class="num">${escape(moneyMap(r.amount, 1n, '0'))}</td><td class="num">${escape(czkText(r.czk, r.czkMissing))}</td></tr>`;
      };
      const totalRow = (label: string, map: MoneyMap, czk: { known: bigint; missing: number }) =>
        `<tr class="total"><th scope="row">${escape(label)}</th><td></td><td class="num"><strong>${escape(moneyMap(map, 1n, '0'))}</strong></td><td class="num">${escape(czkText(czk.known, czk.missing))}</td></tr>`;
      const loanNote = LOAN_ROLES.every((role) => result.roles[role].status === 'none')
        ? 'Úvěrová platba není namapovaná. Pokud nemovitost úvěr nemá, je peněžní tok po splátce stejný jako provozní výsledek.'
        : result.unsplitLoan
          ? `Rozdělení na jistinu a úrok není k dispozici u ${result.unsplitLoan} splátek; úrok proto nelze vyčíslit a splátka je odečtena celá.`
          : result.splitAvailable
            ? 'Splátky úvěru jsou doložené rozdělené na jistinu a úrok.'
            : 'Ve zvoleném období není žádná zahrnutá splátka úvěru.';
      const table = `<div class="table-wrap"><table><thead><tr><th>Položka</th><th class="num">Pohyby</th><th class="num">Částka</th><th class="num">V Kč</th></tr></thead><tbody>${OPERATING_ROLES.map(roleRow).join('')}${totalRow('Provozní výsledek', result.operating, result.operatingCzk)}${LOAN_ROLES.map(roleRow).join('')}${totalRow('Peněžní tok po splátce úvěru', result.cashflow, result.cashflowCzk)}</tbody></table></div><p>${escape(loanNote)}</p><p class="muted">Výsledek z doložených plateb ve zvoleném období (${escape(formatDate(p.filter.from))} – ${escape(formatDate(p.filter.to))}); není to účetní ani daňový zisk. Příjmy kladně, náklady a splátky záporně.</p>`;
      const rowLink = (r: RentalSourceRow) =>
        `/t/${encodeURIComponent(scope.tenantId)}/pohyby?id=${encodeURIComponent(r.id)}`;
      const rowCells = (r: RentalSourceRow) =>
        `<td>${escape(formatDate(r.booked_at))}</td><td><a href="${escape(rowLink(r))}">${escape(r.description ?? (r.cash ? 'Hotovost' : 'Pohyb'))}</a></td><td>${escape(r.account_id ? (accountNames.get(r.account_id) ?? '') : r.cash ? 'hotovost' : '')}</td><td>${escape(categoryLabel(labels, r.category_id))}</td><td class="num">${escape(money(r.amount, r.currency))}</td>`;
      const included = result.included.length
        ? `<div class="table-wrap"><table><thead><tr><th>Datum</th><th>Pohyb</th><th>Účet</th><th>Kategorie</th><th class="num">Částka</th><th>Role</th><th>Podíl</th><th class="num">Část nemovitosti</th><th class="num">Zbytek domácnosti</th></tr></thead><tbody>${result.included
            .slice(0, LIST_LIMIT)
            .map(
              (i) =>
                `<tr>${rowCells(i.row)}<td>${escape(ROLE_LABELS[i.mapping.role])}</td><td>${escape(shareText(i.mapping))}</td><td class="num">${escape(money(i.part, i.row.currency))}</td><td class="num">${escape(money(i.rest, i.row.currency))}</td></tr>`,
            )
            .join(
              '',
            )}</tbody></table></div>${result.included.length > LIST_LIMIT ? `<p class="muted">Zobrazeno prvních ${LIST_LIMIT} z ${result.included.length}; zužte období.</p>` : ''}`
        : '<p class="muted">Žádný zahrnutý pohyb ve zvoleném období.</p>';
      const excluded = result.excluded.length
        ? `<div class="table-wrap"><table><thead><tr><th>Datum</th><th>Pohyb</th><th>Účet</th><th>Kategorie</th><th class="num">Částka</th><th>Důvod vyloučení</th></tr></thead><tbody>${result.excluded
            .slice(0, LIST_LIMIT)
            .map((e) => `<tr>${rowCells(e.row)}<td>${escape(REASON_LABELS[e.reason])}</td></tr>`)
            .join(
              '',
            )}</tbody></table></div>${result.excluded.length > LIST_LIMIT ? `<p class="muted">Zobrazeno prvních ${LIST_LIMIT} z ${result.excluded.length}; zužte období.</p>` : ''}`
        : '<p class="muted">Žádný vyloučený pohyb v mapovaných kategoriích.</p>';
      const archivedCategory = mappings.filter((m) =>
        options.some((o) => o.id === m.category_id && o.archived),
      ).length;
      const warnings = rentalWarnings(result);
      body =
        `<div class="budget reports"><p><a href="${base(scope)}?${escape(query(p))}">← Rozpočet</a></p>` +
        `<h1>${escape(property.name)}${property.archived ? ' <span class="muted">(archivovaná)</span>' : ''} ${infoTip('nemovitost', RENTAL_HELP, 'Jak se počítá výsledek nemovitosti')}</h1>` +
        (property.note ? `<p>${escape(property.note)}</p>` : '') +
        filters(self, p, lists, true, today) +
        (rental.truncated
          ? callout(
              'warning',
              `<p>Zdrojových pohybů je víc než ${RENTAL_ROW_LIMIT}; výsledek je neúplný. Zužte období.</p>`,
            )
          : '') +
        (warnings.length ? callout('warning', `<p>${warnings.map(escape).join('<br>')}</p>`) : '') +
        (archivedCategory
          ? callout(
              'warning',
              `<p>${archivedCategory} mapování míří na archivovanou kategorii; nové pohyby v nástupnické kategorii se nezapočtou. Upravte mapování.</p>`,
            )
          : '') +
        `<h2>Výsledek za období</h2>${table}` +
        (scope.can('networth', 'read') ? await propertyNetWorth(scope, property.id, today) : '') +
        `<h2>Mapování</h2>${mappingTable(scope, mappings, options, lists.accounts, owner)}` +
        (owner ? mappingForm(scope, property, options, lists.accounts) : '') +
        (owner ? propertyEditForm(scope, property) : '') +
        `<h2>Zahrnuté pohyby</h2>${included}<h2>Vyloučené pohyby v mapovaných kategoriích</h2>${excluded}` +
        '</div>';
    } catch (error) {
      if (error instanceof RangeError || /overflow/i.test(String(error))) return unsafe(c);
      throw error;
    }
    return c.html(await tenantPage(c, 'Pronajímaná nemovitost', body, { toasts: toasts(c) }));
  });

  app.post('/nemovitosti', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const requestId = str(form.pozadavek);
    if (!/^[A-Za-z0-9-]{16,64}$/.test(requestId)) return c.text('Neplatný formulář', 400);
    if (await requestSaved(scope, requestId)) return formResult(c, 'budget_duplicate', base(scope));
    try {
      const saved = await createProperty(scope, c.get('user').id, {
        name: str(form.nazev),
        note: str(form.poznamka),
        requestId,
      });
      return formResult(
        c,
        'budget_saved',
        `${base(scope)}/nemovitosti/${encodeURIComponent(saved.id)}`,
        { id: saved.changeSetId },
      );
    } catch (error) {
      return failure(c, error, base(scope), () => requestSaved(scope, requestId));
    }
  });

  app.post('/nemovitosti/:id', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const id = c.req.param('id');
    const back = `${base(scope)}/nemovitosti/${encodeURIComponent(id)}`;
    const shown = await shownProperty(scope, id, str(form.stav));
    if (shown === null) return c.notFound();
    if (typeof shown === 'string') return formResult(c, 'budget_failed', back, { s: shown });
    try {
      const changeSetId = await editProperty(scope, c.get('user').id, shown, {
        name: str(form.nazev),
        note: str(form.poznamka),
        archived: str(form.archivovana) === '1',
      });
      return changeSetId
        ? formResult(c, 'budget_saved', back, { id: changeSetId })
        : formResult(c, 'budget_unchanged', back);
    } catch (error) {
      return failure(c, error, back);
    }
  });

  app.post('/nemovitosti/:id/mapovani', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const id = c.req.param('id');
    const back = `${base(scope)}/nemovitosti/${encodeURIComponent(id)}`;
    const requestId = str(form.pozadavek);
    if (!/^[A-Za-z0-9-]{16,64}$/.test(requestId)) return c.text('Neplatný formulář', 400);
    if (await requestSaved(scope, requestId)) return formResult(c, 'budget_duplicate', back);
    try {
      const saved = await createMapping(scope, c.get('user').id, id, mappingInput(form), requestId);
      return formResult(c, 'budget_saved', back, { id: saved.changeSetId });
    } catch (error) {
      return failure(c, error, back, () => requestSaved(scope, requestId));
    }
  });

  app.post('/mapovani/:id', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    const shown = await shownMapping(scope, c.req.param('id'), str(form.stav));
    if (shown === null) return c.notFound();
    if (typeof shown === 'string') return formResult(c, 'budget_failed', base(scope), { s: shown });
    const back = `${base(scope)}/nemovitosti/${encodeURIComponent(shown.property_id)}`;
    try {
      const saved = await editMapping(scope, c.get('user').id, shown, mappingInput(form));
      return saved
        ? formResult(c, 'budget_saved', back, { id: saved.changeSetId })
        : formResult(c, 'budget_unchanged', back);
    } catch (error) {
      return failure(c, error, back);
    }
  });

  app.post('/mapovani/:id/smazat', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const form = await c.req.parseBody();
    if (!confirmed(form)) return formResult(c, 'confirm_required', base(scope));
    const shown = await shownMapping(scope, c.req.param('id'), str(form.stav));
    if (shown === null) return c.notFound();
    if (typeof shown === 'string') return formResult(c, 'budget_failed', base(scope), { s: shown });
    const back = `${base(scope)}/nemovitosti/${encodeURIComponent(shown.property_id)}`;
    try {
      const id = await deleteMapping(scope, c.get('user').id, shown);
      return formResult(c, 'budget_deleted', back, { id });
    } catch (error) {
      return failure(c, error, back);
    }
  });

  app.post('/sady/:id/vratit', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const id = c.req.param('id');
    const set = await scope
      .prepare(
        "SELECT description FROM change_sets WHERE tenant_id = ?1 AND id = ?2 AND source = 'ui'",
        id,
      )
      .first<{ description: string | null }>();
    if (!set || !(Object.values(BUDGET_DESCRIPTIONS) as string[]).includes(set.description ?? ''))
      return c.notFound();
    try {
      await revertChangeSet(scope, id, c.get('user').id);
    } catch (error) {
      if (error instanceof ChangeError || budgetFailure(error))
        return formResult(c, 'budget_failed', base(scope), {
          s: 'Změnu nejde vrátit: nastavení se mezitím změnilo, už je vrácená, nebo na nemovitost míří mapování.',
        });
      throw error;
    }
    return formResult(c, 'budget_reverted', base(scope));
  });

  return app;
}

function mappingInput(form: Record<string, unknown>): MappingInput {
  return {
    role: str(form.role),
    categoryId: str(form.kategorie),
    accountId: str(form.ucet) || null,
    validFrom: str(form.od).trim(),
    validTo: str(form.do).trim() || null,
    share: str(form.podil),
    evidence: str(form.doklad),
  };
}

function mappingFields(
  options: CategoryOption[],
  accounts: { id: string; name: string }[],
  m: Mapping | null,
): string {
  const share =
    m && m.share_numerator !== null ? `${m.share_numerator}/${m.share_denominator}` : '';
  return (
    `<label>Role <select name="role" required>${RENTAL_ROLES.map((r) => `<option value="${r}"${m?.role === r ? ' selected' : ''}>${escape(ROLE_LABELS[r])}</option>`).join('')}</select></label>` +
    `<label>Kategorie <select name="kategorie" required><option value="">– vyberte –</option>${options
      .filter((o) => !o.archived || o.id === m?.category_id)
      .map(
        (o) =>
          `<option value="${escape(o.id)}"${o.id === m?.category_id ? ' selected' : ''}>${escape(o.label)}</option>`,
      )
      .join('')}</select></label>` +
    `<label>Účet <select name="ucet"><option value="">jakýkoli účet</option>${accounts
      .map(
        (a) =>
          `<option value="${escape(a.id)}"${a.id === m?.account_id ? ' selected' : ''}>${escape(a.name)}</option>`,
      )
      .join('')}</select></label>` +
    `<label>Platnost od <input type="date" name="od" value="${escape(m?.valid_from ?? '')}" required></label>` +
    `<label>Platnost do <input type="date" name="do" value="${escape(m?.valid_to ?? '')}"></label>` +
    `<label>Podíl nemovitosti <input name="podil" value="${escape(share)}" placeholder="1/2 nebo 50 %; prázdné = nenastaveno" inputmode="decimal"></label>` +
    `<label>Doklad podílu <input name="doklad" maxlength="${MAX_EVIDENCE}" value="${escape(m?.share_evidence ?? '')}" placeholder="smlouva, rozpis úvěru, vyúčtování"></label>`
  );
}

function mappingTable(
  scope: TenantScope,
  mappings: Mapping[],
  options: CategoryOption[],
  accounts: { id: string; name: string }[],
  owner: boolean,
): string {
  if (!mappings.length)
    return '<p class="muted">Žádné mapování. Všechny role jsou nenastavené.</p>';
  const labels = new Map(options.map((o) => [o.id, o.label]));
  const accountNames = new Map(accounts.map((a) => [a.id, a.name]));
  return `<div class="table-wrap"><table><thead><tr><th>Role</th><th>Kategorie</th><th>Účet</th><th>Platnost</th><th>Podíl</th><th>Doklad podílu</th>${owner ? '<th>Akce</th>' : ''}</tr></thead><tbody>${mappings
    .map((m) => {
      const state = `<input type="hidden" name="stav" value="${escape(mappingState(m))}">`;
      const action = `${base(scope)}/mapovani/${encodeURIComponent(m.id)}`;
      const actions = owner
        ? `<td><details><summary>Upravit</summary><form class="stack" method="post" action="${action}">${state}${mappingFields(options, accounts, m)}<div class="actions">${button('Uložit', { icon: 'save' })}</div></form>${confirmAction(
            {
              action: `${action}/smazat`,
              hiddenHtml: state,
              text: 'Odebrat mapování',
              question:
                'Odebrat toto mapování? Pohyby zůstanou beze změny; odebrání půjde vrátit v hlášce nebo v historii změn.',
              confirm: 'Odebrat',
              trigger: 'reject',
            },
          )}</details></td>`
        : '';
      return `<tr><td>${escape(ROLE_LABELS[m.role])}</td><td>${escape(categoryLabel(labels, m.category_id))}</td><td>${escape(m.account_id ? (accountNames.get(m.account_id) ?? '') : 'jakýkoli')}</td><td>${escape(formatDate(m.valid_from))} – ${escape(m.valid_to ? formatDate(m.valid_to) : 'dosud')}</td><td>${escape(shareText(m))}</td><td>${escape(m.share_evidence ?? '')}</td>${actions}</tr>`;
    })
    .join('')}</tbody></table></div>`;
}

function mappingForm(
  scope: TenantScope,
  property: Property,
  options: CategoryOption[],
  accounts: { id: string; name: string }[],
): string {
  if (property.archived) return '';
  return `<details class="card"><summary>Přidat mapování</summary><form method="post" action="${base(scope)}/nemovitosti/${encodeURIComponent(property.id)}/mapovani" class="stack"><input type="hidden" name="pozadavek" value="${crypto.randomUUID()}">${mappingFields(options, accounts, null)}<p class="muted">Podíl zadejte, jen když je ověřený (např. podle smlouvy nebo rozpisu úvěru). Bez podílu je role „nenastaveno“ a pohyby se nezapočtou.</p><div class="actions">${button('Přidat mapování', { icon: 'plus' })}</div></form></details>`;
}

function propertyEditForm(scope: TenantScope, property: Property): string {
  return `<details class="card"><summary>Upravit nemovitost</summary><form method="post" action="${base(scope)}/nemovitosti/${encodeURIComponent(property.id)}" class="stack"><input type="hidden" name="stav" value="${escape(propertyState(property))}"><label>Název <input name="nazev" maxlength="${MAX_NAME}" value="${escape(property.name)}" required></label><label>Poznámka <input name="poznamka" maxlength="${MAX_NOTE}" value="${escape(property.note ?? '')}"></label><label class="check"><input type="checkbox" name="archivovana" value="1"${property.archived ? ' checked' : ''}> Archivovaná (nové mapování nejde přidat)</label><div class="actions">${button('Uložit', { icon: 'save' })}</div></form></details>`;
}

async function failure(
  c: Context<AppEnv>,
  error: unknown,
  back: string,
  duplicate?: () => Promise<boolean>,
): Promise<Response> {
  if (error instanceof BudgetError)
    return formResult(c, 'budget_failed', back, { s: error.message });
  if (duplicate && /budget_form_requests/.test(String(error)) && (await duplicate()))
    return formResult(c, 'budget_duplicate', back);
  if (error instanceof ChangeError) return formResult(c, 'budget_failed', back, { s: STALE });
  const message = budgetFailure(error);
  if (message) return formResult(c, 'budget_failed', back, { s: message });
  throw error;
}

async function historySection(scope: TenantScope): Promise<string> {
  const sets = await scope
    .prepare(
      `SELECT id, description, status, applied_at FROM change_sets WHERE tenant_id = ?1 AND source = 'ui'
       AND description IN (SELECT value FROM json_each(?2)) ORDER BY applied_at DESC, id LIMIT 10`,
      JSON.stringify(Object.values(BUDGET_DESCRIPTIONS)),
    )
    .all<{ id: string; description: string; status: string; applied_at: string | null }>();
  if (!sets.results.length) return '';
  return `<h2>Poslední změny nastavení</h2><ul class="plain">${sets.results
    .map(
      (s) =>
        `<li>${escape(formatDate(s.applied_at))} – ${escape(s.description.replace('Rozpočet: ', ''))} – ${s.status === 'reverted' ? 'vráceno' : 'provedeno'}${s.status === 'applied' ? `<form method="post" action="${base(scope)}/sady/${encodeURIComponent(s.id)}/vratit" class="inline">${button('Vrátit', { variant: 'secondary', icon: 'undo' })}</form>` : ''}</li>`,
    )
    .join('')}</ul>`;
}
