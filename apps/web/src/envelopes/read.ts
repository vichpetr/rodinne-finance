import { CZK } from '../financial-summary';
import { lastDay, LEDGER_SQL, safeMinor } from '../reports';
import type { TenantScope } from '../tenancy';
import {
  accountCoverage,
  envelopeCoverage,
  goalPlan,
  reserveBasis,
  reserveTarget,
  reserveWindow,
  type AccountCoverage,
  type BalanceEvidence,
  type EnvelopeKind,
  type ExpenseMonth,
  type GoalPlan,
  type ReserveBasis,
  type Verification,
} from './compute';

export type Envelope = {
  id: string;
  kind: EnvelopeKind;
  name: string;
  currency: string;
  target_amount: number | null;
  target_date: string | null;
  reserve_months: number | null;
  target_basis: 'manual' | 'computed' | null;
  target_basis_note: string | null;
  note: string | null;
  archived: number;
};

export const ENVELOPE_COLUMNS =
  'id, kind, name, currency, target_amount, target_date, reserve_months, target_basis, target_basis_note, note, archived';

export type Allocation = { id: string; envelope_id: string; account_id: string; amount: number };

export type AccountRow = {
  id: string;
  name: string;
  kind: string;
  currency: string;
  closed_at: string | null;
};

export async function loadEnvelope(scope: TenantScope, id: string): Promise<Envelope | null> {
  return scope
    .prepare(`SELECT ${ENVELOPE_COLUMNS} FROM envelopes WHERE tenant_id = ?1 AND id = ?2`, id)
    .first<Envelope>();
}

/**
 * Doložený zůstatek účtu = konečný zůstatek posledního výpisu (podle konce období), který zůstatek obsahuje.
 * Ověřený je jen výpis importovaný s počátečním i konečným zůstatkem a nulovou bilanční odchylkou.
 */
export const EVIDENCE_SQL = `SELECT a.id, a.name, a.kind, a.currency, a.closed_at,
    s.closing_balance AS balance, substr(s.period_to, 1, 10) AS as_of,
    CASE WHEN s.id IS NULL THEN 'missing'
      WHEN s.status = 'imported' AND s.opening_balance IS NOT NULL AND s.balance_difference = 0 THEN 'verified'
      ELSE 'unverified' END AS verification,
    CASE WHEN s.id IS NULL THEN 0 ELSE (SELECT count(*) FROM transactions t WHERE t.tenant_id = ?1
      AND t.account_id = a.id AND substr(t.booked_at, 1, 10) > substr(s.period_to, 1, 10)) END AS later
  FROM accounts a LEFT JOIN statements s ON s.tenant_id = ?1 AND s.id = (
    SELECT s2.id FROM statements s2 WHERE s2.tenant_id = ?1 AND s2.account_id = a.id
      AND s2.closing_balance IS NOT NULL AND s2.period_to IS NOT NULL AND s2.status IN ('imported', 'needs_review')
    ORDER BY s2.period_to DESC, s2.processed_at DESC, s2.id LIMIT 1)
  WHERE a.tenant_id = ?1 ORDER BY a.name, a.id`;

/** Skutečné výdaje po měsících stejně jako Přehledy (`LEDGER_SQL`, typ výdaj, Kč z uloženého přepočtu). */
function expenseMonthsStatement(scope: TenantScope, from: string, to: string): D1PreparedStatement {
  return scope.prepare(
    `WITH ledger AS (${LEDGER_SQL}) SELECT substr(t.booked_at, 1, 7) AS month, count(DISTINCT t.id) AS movements,
       sum(CASE WHEN t.type IS NULL THEN 1 ELSE 0 END) AS untyped,
       coalesce(sum(CASE WHEN t.type = 'expense' THEN ${CZK} END), 0) AS expenseCzk,
       count(DISTINCT CASE WHEN t.type = 'expense' AND ${CZK} IS NULL THEN t.id END) AS missingFx
     FROM ledger t WHERE t.booked_at >= ?2 AND substr(t.booked_at, 1, 10) <= ?3
     GROUP BY 1 ORDER BY 1`,
    `${from}-01`,
    lastDay(to),
  );
}

export type AccountView = AccountRow & { coverage: AccountCoverage };

export type EnvelopeView = {
  envelope: Envelope;
  allocations: (Allocation & { account: AccountRow | null })[];
  allocated: bigint;
  plan: GoalPlan;
  coverage: ReturnType<typeof envelopeCoverage>;
  accounts: AccountCoverage[];
  /** Jen rezerva v Kč: aktuální výpočet z výdajů (null = z neúplných dat se nevyčísluje). */
  computed: bigint | null;
};

export type EnvelopesOverview = {
  today: string;
  envelopes: EnvelopeView[];
  accounts: AccountView[];
  basis: ReserveBasis;
};

/** Obálky, přidělení, doložené zůstatky a podklad rezervy v jedné readonly dávce. */
export async function loadOverview(
  scope: TenantScope,
  today: string,
  includeArchived = true,
): Promise<EnvelopesOverview> {
  scope.require('transactions', 'read');
  const window = reserveWindow(today);
  const [envelopes, allocations, evidence, expenses] = await scope.batch([
    scope.prepare(
      `SELECT ${ENVELOPE_COLUMNS} FROM envelopes WHERE tenant_id = ?1${includeArchived ? '' : ' AND archived = 0'}
       ORDER BY archived, CASE kind WHEN 'reserve' THEN 0 ELSE 1 END, target_date IS NULL, target_date, name, id`,
    ),
    scope.prepare(
      'SELECT id, envelope_id, account_id, amount FROM envelope_allocations WHERE tenant_id = ?1 ORDER BY envelope_id, account_id',
    ),
    scope.prepare(EVIDENCE_SQL),
    expenseMonthsStatement(scope, window.from, window.to),
  ]);
  const allocationRows = allocations!.results as Allocation[];
  for (const a of allocationRows) safeMinor(a.amount);
  type EvidenceRow = AccountRow & {
    balance: number | null;
    as_of: string | null;
    verification: Verification;
    later: number;
  };
  const accounts: AccountView[] = (evidence!.results as EvidenceRow[]).map((r) => {
    const ev: BalanceEvidence = {
      accountId: r.id,
      currency: r.currency,
      balance: r.balance === null ? null : safeMinor(r.balance),
      asOf: r.as_of,
      verification: r.verification,
      later: r.later,
    };
    return {
      id: r.id,
      name: r.name,
      kind: r.kind,
      currency: r.currency,
      closed_at: r.closed_at,
      coverage: accountCoverage(
        ev,
        allocationRows.filter((a) => a.account_id === r.id).map((a) => a.amount),
        today,
      ),
    };
  });
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const basis = reserveBasis(
    window,
    (expenses!.results as ExpenseMonth[]).map((r) => ({
      ...r,
      expenseCzk: safeMinor(r.expenseCzk),
    })),
  );
  const views = (envelopes!.results as Envelope[]).map((e): EnvelopeView => {
    const own = allocationRows.filter((a) => a.envelope_id === e.id);
    const allocated = own.reduce((s, a) => s + BigInt(a.amount), 0n);
    const covering = [...new Set(own.map((a) => a.account_id))]
      .map((id) => accountById.get(id)?.coverage)
      .filter((c): c is AccountCoverage => Boolean(c));
    return {
      envelope: e,
      allocations: own.map((a) => {
        const acc = accountById.get(a.account_id);
        return {
          ...a,
          account: acc
            ? {
                id: acc.id,
                name: acc.name,
                kind: acc.kind,
                currency: acc.currency,
                closed_at: acc.closed_at,
              }
            : null,
        };
      }),
      allocated,
      plan: goalPlan(e.target_amount, allocated, e.target_date, today),
      coverage: envelopeCoverage(covering),
      accounts: covering,
      computed:
        e.kind === 'reserve' && e.currency === 'CZK' && e.reserve_months !== null
          ? reserveTarget(basis, e.reserve_months)
          : null,
    };
  });
  return { today, envelopes: views, accounts, basis };
}

/** Přidělení na účtu, jak je formulář ukázal: součet všech obálek a částka této obálky. */
export async function accountAllocationState(
  scope: TenantScope,
  envelopeId: string,
  accountId: string,
): Promise<{ total: number; own: number | null; ownId: string | null }> {
  const rows = await scope
    .prepare(
      'SELECT id, envelope_id, amount FROM envelope_allocations WHERE tenant_id = ?1 AND account_id = ?2',
      accountId,
    )
    .all<{ id: string; envelope_id: string; amount: number }>();
  const own = rows.results.find((r) => r.envelope_id === envelopeId) ?? null;
  return {
    total: rows.results.reduce((s, r) => s + r.amount, 0),
    own: own?.amount ?? null,
    ownId: own?.id ?? null,
  };
}
