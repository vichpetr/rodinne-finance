import { addDays } from '../contracts/compute';
import { LEDGER_SQL } from '../reports';
import { TenantAccessError, type TenantScope } from '../tenancy';
import {
  computeReport,
  type Account,
  type Allocation,
  type BankTx,
  type Cost,
  type ExternalPayment,
  type GuardianshipReport,
  type LedgerRow,
  type Line,
  type Mapping,
  type Settlement,
  type Statement,
} from './compute';

export type Settings = {
  id: string;
  enabled: number;
  ward_label: string | null;
  case_ref: string | null;
  note: string | null;
};
export type Category = { id: string; name: string; kind: string; archived: number };
export type Narrative = { id: string; year: number; title: string; body: string; sort: number };

export const COST_COLUMNS =
  'id, incurred_on, purpose, kind, amount, currency, payer, payer_person_id, source_ref, document_id, line_id, note';
export const SETTLEMENT_COLUMNS = 'id, transaction_id, account_id, paid_on, amount, currency, note';
export const ALLOCATION_COLUMNS = 'id, settlement_id, cost_id, amount, currency';

/** Podklad opatrovnictví vidí i mění jen aktuální vlastník rodiny (role se ověřuje u každého požadavku). */
export function requireGuardianshipOwner(scope: TenantScope): void {
  if (scope.membership.role !== 'owner') throw new TenantAccessError('owner required');
}

export async function loadSettings(scope: TenantScope): Promise<Settings | null> {
  requireGuardianshipOwner(scope);
  return scope
    .prepare(
      'SELECT id, enabled, ward_label, case_ref, note FROM guardianship_settings WHERE tenant_id = ?1',
    )
    .first<Settings>();
}

export type Config = {
  settings: Settings | null;
  lines: Line[];
  mappings: Mapping[];
  categories: Category[];
};

export async function loadConfig(scope: TenantScope): Promise<Config> {
  requireGuardianshipOwner(scope);
  const [settings, lines, mappings, categories] = await scope.batch([
    scope.prepare(
      'SELECT id, enabled, ward_label, case_ref, note FROM guardianship_settings WHERE tenant_id = ?1',
    ),
    scope.prepare(
      'SELECT id, kind, name, sort, archived FROM guardianship_lines WHERE tenant_id = ?1 ORDER BY kind, sort, name, id',
    ),
    scope.prepare(
      'SELECT id, line_id, category_id FROM guardianship_line_mappings WHERE tenant_id = ?1 ORDER BY id',
    ),
    scope.prepare(
      "SELECT id, name, kind, archived FROM categories WHERE tenant_id = ?1 AND kind IN ('income', 'expense') ORDER BY kind, name, id",
    ),
  ]);
  return {
    settings: (settings!.results[0] as Settings | undefined) ?? null,
    lines: lines!.results as Line[],
    mappings: mappings!.results as Mapping[],
    categories: categories!.results as Category[],
  };
}

export type SourceRow = {
  id: string;
  date: string;
  account: string | null;
  counterparty: string | null;
  category: string | null;
  amount: number;
  currency: string;
  cash: boolean;
};

export type ReportData = Config & {
  today: string;
  report: GuardianshipReport;
  costs: Cost[];
  settlements: Settlement[];
  narratives: Narrative[];
  sources: Map<string, SourceRow>;
  persons: Map<string, string>;
  documents: Map<string, string>;
  accounts: Map<string, string>;
  claimed: Set<string>;
};

/** Datum stavu: požadovaný den, nejvýš dnešek a konec roku; null pro rok, který ještě nezačal. */
export function resolveAsOf(year: number, today: string, requested?: string | null): string | null {
  const end = `${year}-12-31`;
  let asOf = requested && requested < end ? requested : end;
  if (asOf > today) asOf = today;
  return asOf < `${year}-01-01` ? null : asOf;
}

export async function loadReport(
  scope: TenantScope,
  year: number,
  asOf: string,
  today: string,
): Promise<ReportData> {
  requireGuardianshipOwner(scope);
  const from = `${year}-01-01`;
  const config = await loadConfig(scope);
  const [
    accounts,
    statements,
    bankTx,
    ledger,
    costs,
    settlements,
    allocations,
    external,
    narratives,
    persons,
    documents,
    categories,
    claimed,
  ] = await scope.batch([
    scope.prepare(
      'SELECT id, name, currency, tracked, opened_at, closed_at FROM accounts WHERE tenant_id = ?1 ORDER BY name, id',
    ),
    // Okno o den širší na obě strany: zůstatek k 31. 12. předchozího roku i počáteční zůstatek následujícího výpisu.
    scope.prepare(
      `SELECT id, account_id, period_from, period_to, opening_balance, closing_balance,
         CASE WHEN status = 'imported' AND opening_balance IS NOT NULL AND closing_balance IS NOT NULL
           AND balance_difference = 0 THEN 1 ELSE 0 END AS verified,
         CASE WHEN status = 'imported' THEN 1 ELSE 0 END AS imported
       FROM statements WHERE tenant_id = ?1 AND account_id IS NOT NULL AND status IN ('imported', 'needs_review')
         AND period_from IS NOT NULL AND period_to IS NOT NULL
         AND substr(period_to, 1, 10) >= ?2 AND substr(period_from, 1, 10) <= ?3
       ORDER BY period_from, id`,
      addDays(from, -1),
      addDays(asOf, 1),
    ),
    scope.prepare(
      `SELECT t.id, t.account_id, substr(t.booked_at, 1, 10) AS date, t.amount, t.currency,
         t.counterparty_name, a.name AS account_name
       FROM transactions t JOIN accounts a ON a.tenant_id = t.tenant_id AND a.id = t.account_id
       WHERE t.tenant_id = ?1 AND t.booked_at >= ?2 AND substr(t.booked_at, 1, 10) <= ?3`,
      from,
      asOf,
    ),
    scope.prepare(
      `WITH ledger AS (${LEDGER_SQL}) SELECT t.id, t.account_id, substr(t.booked_at, 1, 10) AS date, t.currency,
         t.category_id, t.type, t.amount, t.amount_czk,
         CASE WHEN t.reconciliation_state = 'cash' THEN 1 ELSE 0 END AS cash
       FROM ledger t WHERE t.booked_at >= ?2 AND substr(t.booked_at, 1, 10) <= ?3 ORDER BY t.booked_at, t.id`,
      from,
      asOf,
    ),
    scope.prepare(`SELECT ${COST_COLUMNS} FROM guardianship_costs WHERE tenant_id = ?1`),
    scope.prepare(
      `SELECT ${SETTLEMENT_COLUMNS} FROM guardianship_settlements WHERE tenant_id = ?1`,
    ),
    scope.prepare(
      `SELECT ${ALLOCATION_COLUMNS} FROM guardianship_allocations WHERE tenant_id = ?1`,
    ),
    // Jen zmrazené údaje úhrady; ID pohybu a účtu jiné rodiny se nečtou.
    scope.prepare(
      `SELECT p.id, s.name AS subscription, substr(p.booked_at, 1, 10) AS date, -p.amount AS amount, p.currency
       FROM subscription_payments p JOIN subscriptions s ON s.tenant_id = p.tenant_id AND s.id = p.subscription_id
       WHERE p.tenant_id = ?1 AND p.transaction_tenant_id <> ?1 AND p.booked_at >= ?2
         AND substr(p.booked_at, 1, 10) <= ?3 ORDER BY p.booked_at, p.id`,
      from,
      asOf,
    ),
    scope.prepare(
      'SELECT id, year, title, body, sort FROM guardianship_narratives WHERE tenant_id = ?1 AND year = ?2 ORDER BY sort, title, id',
      year,
    ),
    scope.prepare('SELECT id, name FROM persons WHERE tenant_id = ?1'),
    scope.prepare('SELECT id, name FROM documents WHERE tenant_id = ?1'),
    scope.prepare('SELECT id, name FROM categories WHERE tenant_id = ?1'),
    scope.prepare(
      `SELECT t.id FROM transactions t WHERE t.tenant_id = ?1 AND t.booked_at >= ?2
         AND substr(t.booked_at, 1, 10) <= ?3 AND (
         EXISTS (SELECT 1 FROM contract_payments WHERE tenant_id = ?1 AND transaction_id = t.id)
         OR EXISTS (SELECT 1 FROM loan_payments WHERE tenant_id = ?1 AND transaction_id = t.id)
         OR EXISTS (SELECT 1 FROM subscription_payments WHERE transaction_tenant_id = ?1 AND transaction_id = t.id)
         OR EXISTS (SELECT 1 FROM subscription_participant_payments WHERE tenant_id = ?1 AND transaction_id = t.id)
         OR EXISTS (SELECT 1 FROM investment_flows WHERE tenant_id = ?1 AND (transaction_id = t.id OR pair_transaction_id = t.id))
         OR EXISTS (SELECT 1 FROM guardianship_settlements WHERE tenant_id = ?1 AND transaction_id = t.id))`,
      from,
      asOf,
    ),
  ]);
  const accountRows = accounts!.results as Account[];
  const accountNames = new Map(accountRows.map((a) => [a.id, a.name]));
  const categoryNames = new Map(
    (categories!.results as { id: string; name: string }[]).map((c) => [c.id, c.name]),
  );
  const raw = bankTx!.results as (BankTx & {
    counterparty_name: string | null;
    account_name: string;
  })[];
  const ledgerRows = ledger!.results as LedgerRow[];
  const costRows = costs!.results as Cost[];
  const settlementRows = settlements!.results as Settlement[];
  const sources = new Map<string, SourceRow>();
  const counterparty = new Map(raw.map((t) => [t.id, t.counterparty_name]));
  for (const r of ledgerRows)
    sources.set(r.id, {
      id: r.id,
      date: r.date,
      account: r.account_id ? (accountNames.get(r.account_id) ?? null) : null,
      counterparty: counterparty.get(r.id) ?? null,
      category: r.category_id ? (categoryNames.get(r.category_id) ?? null) : null,
      amount: r.amount,
      currency: r.currency,
      cash: r.cash === 1,
    });
  for (const t of raw)
    if (!sources.has(t.id))
      sources.set(t.id, {
        id: t.id,
        date: t.date,
        account: t.account_name,
        counterparty: t.counterparty_name,
        category: null,
        amount: t.amount,
        currency: t.currency,
        cash: false,
      });
  const report = computeReport({
    year,
    asOf,
    accounts: accountRows,
    statements: statements!.results as Statement[],
    bankTx: raw,
    ledger: ledgerRows,
    lines: config.lines,
    mappings: config.mappings,
    costs: costRows,
    settlements: settlementRows,
    allocations: allocations!.results as Allocation[],
    external: external!.results as ExternalPayment[],
  });
  const names = (rows: D1Result) =>
    new Map((rows.results as { id: string; name: string }[]).map((r) => [r.id, r.name]));
  return {
    ...config,
    today,
    report,
    costs: costRows,
    settlements: settlementRows,
    narratives: narratives!.results as Narrative[],
    sources,
    persons: names(persons!),
    documents: names(documents!),
    accounts: accountNames,
    claimed: new Set((claimed!.results as { id: string }[]).map((r) => r.id)),
  };
}
