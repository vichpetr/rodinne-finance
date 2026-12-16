import { CZK } from '../financial-summary';
import { Where } from '../listing';
import { addDays, MAX_RATE_AGE_DAYS, type FxRate } from '../networth/compute';
import { addMonths, lastDay, LEDGER_SQL } from '../reports';
import type { TenantScope } from '../tenancy';
import type { Mapping, SourceRow } from './compute';
import type { BudgetLoan, BudgetLoanPayment } from './loans';

export type BudgetFilter = {
  /** První a poslední den období (YYYY-MM-DD), včetně. */
  from: string;
  to: string;
  account: string;
  person: string;
};

/** Část rozpočtu: frekvence z potvrzené pravidelnosti, nahodilé, mimořádné, neurčené. */
export type Bucket =
  'monthly' | 'quarterly' | 'yearly' | 'incidental' | 'extraordinary' | 'unknown';
/** Původ pravidelnosti: předplatné (spárovaná úhrada), výslovná/starší hodnota, nebo odhad detekce. */
export type Basis = 'subscription' | 'confirmed' | 'detected' | null;

export type BucketRow = {
  bucket: Bucket;
  basis: Basis;
  category_id: string | null;
  currency: string;
  n: number;
  amount: number;
  outflow: number;
  inflow: number;
  czk: number;
  czk_missing: number;
  conflicts: number;
};

/** Filtr nad sjednoceným `LEDGER_SQL` (stejné účty, osoby a období jako Přehledy). */
function ledgerWhere(filter: BudgetFilter): Where {
  const w = new Where();
  w.add((p) => `t.booked_at >= ${p}`, filter.from);
  w.add((p) => `substr(t.booked_at, 1, 10) <= ${p}`, filter.to);
  if (filter.account) w.add((p) => `t.account_id = ${p}`, filter.account);
  if (filter.person === 'bez') w.raw('t.effective_person_id IS NULL');
  else if (filter.person) w.add((p) => `t.effective_person_id = ${p}`, filter.person);
  return w;
}

/** Pravidelnost pohybu: spárovaná úhrada předplatného rodiny má přednost, jinak `transactions.recurrence`. */
const CLASSIFIED = `SELECT t.*, sp.frequency AS sub_frequency, tx.recurrence, tx.recurrence_source,
    ${CZK} AS czk_value
  FROM filtered t
  LEFT JOIN transactions tx ON tx.tenant_id = ?1 AND tx.id = t.id AND t.reconciliation_state IS NOT 'cash'
  LEFT JOIN (SELECT p.transaction_id, s.frequency FROM subscription_payments p
    JOIN subscriptions s ON s.tenant_id = ?1 AND s.id = p.subscription_id
    WHERE p.tenant_id = ?1 AND p.transaction_tenant_id = ?1) sp
    ON sp.transaction_id = t.id AND t.reconciliation_state IS NOT 'cash'`;

const BUCKET = `CASE WHEN c.type = 'extraordinary' THEN 'extraordinary'
  WHEN c.sub_frequency IS NOT NULL THEN c.sub_frequency
  WHEN c.recurrence IN ('monthly', 'quarterly', 'yearly') THEN c.recurrence
  WHEN c.recurrence IN ('irregular', 'one_off') THEN 'incidental' ELSE 'unknown' END`;
const BASIS = `CASE WHEN c.type = 'extraordinary' THEN NULL WHEN c.sub_frequency IS NOT NULL THEN 'subscription'
  WHEN c.recurrence IS NULL THEN NULL WHEN c.recurrence_source = 'detected' THEN 'detected' ELSE 'confirmed' END`;

/**
 * Skutečné výdaje (typ výdaj) a mimořádné pohyby za období po části rozpočtu, původu pravidelnosti,
 * kategorii a měně. Hotovost a odečet propojených útrat od výběru přebírá z `LEDGER_SQL`.
 */
export function bucketStatement(scope: TenantScope, filter: BudgetFilter): D1PreparedStatement {
  const w = ledgerWhere(filter);
  return scope.prepare(
    `WITH ledger AS (${LEDGER_SQL}), filtered AS MATERIALIZED (
      SELECT * FROM ledger t WHERE t.type IN ('expense', 'extraordinary')${w.sql()}
    ) SELECT ${BUCKET} AS bucket, ${BASIS} AS basis, c.category_id, c.currency, count(DISTINCT c.id) AS n,
      sum(c.amount) AS amount, coalesce(sum(CASE WHEN c.amount < 0 THEN c.amount END), 0) AS outflow,
      coalesce(sum(CASE WHEN c.amount > 0 THEN c.amount END), 0) AS inflow,
      coalesce(sum(c.czk_value), 0) AS czk, sum(CASE WHEN c.czk_value IS NULL THEN 1 ELSE 0 END) AS czk_missing,
      sum(CASE WHEN c.sub_frequency IS NOT NULL AND c.recurrence IS NOT NULL AND c.recurrence != c.sub_frequency
        THEN 1 ELSE 0 END) AS conflicts
    FROM (${CLASSIFIED}) c GROUP BY 1, 2, c.category_id, c.currency ORDER BY 1, 2, c.category_id, c.currency`,
    ...w.params,
  );
}

export type SubscriptionPaid = {
  subscription_id: string;
  currency: string;
  n: number;
  paid: number;
};

/** Potvrzené úhrady předplatných rodiny zaúčtované v období (zmrazené částky, kladně). */
export function paidStatement(scope: TenantScope, filter: BudgetFilter): D1PreparedStatement {
  return scope.prepare(
    `SELECT subscription_id, currency, count(*) AS n, sum(-amount) AS paid FROM subscription_payments
     WHERE tenant_id = ?1 AND booked_at >= ?2 AND substr(booked_at, 1, 10) <= ?3
     GROUP BY subscription_id, currency ORDER BY subscription_id, currency`,
    filter.from,
    filter.to,
  );
}

export type Property = { id: string; name: string; note: string | null; archived: number };

export function propertiesStatement(scope: TenantScope): D1PreparedStatement {
  return scope.prepare(
    'SELECT id, name, note, archived FROM rental_properties WHERE tenant_id = ?1 ORDER BY archived, name, id',
  );
}

export const MAPPING_COLUMNS =
  'id, property_id, role, category_id, account_id, share_numerator, share_denominator, share_evidence, valid_from, valid_to';

export function mappingsStatement(scope: TenantScope): D1PreparedStatement {
  return scope.prepare(
    `SELECT ${MAPPING_COLUMNS} FROM rental_property_mappings WHERE tenant_id = ?1
     ORDER BY property_id, role, valid_from, id`,
  );
}

export async function loadProperty(scope: TenantScope, id: string): Promise<Property | null> {
  return scope
    .prepare(
      'SELECT id, name, note, archived FROM rental_properties WHERE tenant_id = ?1 AND id = ?2',
      id,
    )
    .first<Property>();
}

export async function loadMapping(scope: TenantScope, id: string): Promise<Mapping | null> {
  return scope
    .prepare(
      `SELECT ${MAPPING_COLUMNS} FROM rental_property_mappings WHERE tenant_id = ?1 AND id = ?2`,
      id,
    )
    .first<Mapping>();
}

export type RentalSourceRow = SourceRow & { description: string | null };
/** Nejvýš tolik zdrojových pohybů nemovitostí se vyhodnotí; víc vyžaduje užší období. */
export const RENTAL_ROW_LIMIT = 5000;

/**
 * Zdrojové pohyby (bankovní i hotovost) v kategoriích, na které míří některé mapování, ve stejném filtru jako
 * zbytek stránky. Typ ani znaménko se nefiltrují: vyloučení převodů a podíly řeší `rentalResult`.
 */
export async function rentalRows(
  scope: TenantScope,
  filter: BudgetFilter,
  categoryIds: string[],
): Promise<{ rows: RentalSourceRow[]; truncated: boolean }> {
  if (!categoryIds.length) return { rows: [], truncated: false };
  const w = ledgerWhere(filter);
  w.add((p) => `t.category_id IN (SELECT value FROM json_each(${p}))`, JSON.stringify(categoryIds));
  const result = await scope
    .prepare(
      `WITH ledger AS (${LEDGER_SQL}) SELECT t.id, t.account_id, t.booked_at, t.currency, t.category_id, t.type,
        t.amount, t.amount_czk, CASE WHEN t.reconciliation_state IS 'cash' THEN 1 ELSE 0 END AS cash,
        CASE WHEN t.reconciliation_state IS 'cash' THEN ce.note ELSE coalesce(tx.counterparty_name, tx.message) END AS description
      FROM ledger t
      LEFT JOIN transactions tx ON tx.tenant_id = ?1 AND tx.id = t.id AND t.reconciliation_state IS NOT 'cash'
      LEFT JOIN cash_entries ce ON ce.tenant_id = ?1 AND ce.id = t.id AND t.reconciliation_state IS 'cash'
      WHERE 1 = 1${w.sql()} ORDER BY t.booked_at, t.id LIMIT ${RENTAL_ROW_LIMIT + 1}`,
      ...w.params,
    )
    .all<Omit<RentalSourceRow, 'cash'> & { cash: number }>();
  return {
    rows: result.results.slice(0, RENTAL_ROW_LIMIT).map((r) => ({ ...r, cash: r.cash === 1 })),
    truncated: result.results.length > RENTAL_ROW_LIMIT,
  };
}

/**
 * Úvěry (závazky) rodiny a jejich splátky do konce příštího měsíce pro sekci Splátky úvěrů (RFIN-64), s kurzy ČNB
 * k dnešku. Volající musí mít modul `networth`; pohledávky se nenačítají.
 */
export async function loanBudgetData(scope: TenantScope, today: string) {
  scope.require('networth', 'read');
  const until = lastDay(addMonths(today.slice(0, 7), 1));
  const [loans, payments] = await scope.batch([
    scope.prepare(
      `SELECT id, name, counterparty, direction, currency, opened_on, maturity_on, closed_on, installment_amount,
         installment_day FROM loans WHERE tenant_id = ?1 AND direction = 'liability' ORDER BY name, id`,
    ),
    scope.prepare(
      `SELECT p.id, p.loan_id, p.kind, p.paid_on, p.amount FROM loan_payments p
       JOIN loans l ON l.tenant_id = ?1 AND l.id = p.loan_id AND l.direction = 'liability'
       WHERE p.tenant_id = ?1 AND p.paid_on <= ?2 ORDER BY p.paid_on, p.id`,
      until,
    ),
  ]);
  const loanRows = loans!.results as BudgetLoan[];
  const currencies = [...new Set(loanRows.map((l) => l.currency))].filter((c) => c !== 'CZK');
  const rates = currencies.length
    ? // Kurzy ČNB jsou veřejná data bez tenant_id; podmínka na rodinu jen splní kontrakt TenantScope.
      (
        await scope
          .prepare(
            `SELECT currency, rate_date, czk_per_unit FROM fx_rates
             WHERE currency IN (SELECT value FROM json_each(?2)) AND rate_date >= ?3 AND rate_date <= ?4
               AND EXISTS (SELECT 1 FROM memberships WHERE tenant_id = ?1)`,
            JSON.stringify(currencies),
            addDays(today, -MAX_RATE_AGE_DAYS),
            today,
          )
          .all<FxRate>()
      ).results
    : [];
  return { loans: loanRows, payments: payments!.results as BudgetLoanPayment[], rates };
}
