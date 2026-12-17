import { formatDate } from '../layout';
import { ownAccountIndex, type IdentifiedAccount } from '../account-identity';
import { loanMonth } from '../budget/loans';
import { loanBudgetData } from '../budget/read';
import { subscriptionBudget } from '../budget/compute';
import { amountAt, dueDates, type Contract } from '../contracts/compute';
import {
  FREQUENCY_LABELS,
  KIND_LABELS,
  loadContractData,
  type ContractData,
} from '../contracts/read';
import { addMonths, lastDay, safeMinor } from '../reports';
import { loadPrices, loadSubscriptions, termsOf } from '../subscriptions/read';
import type { Terms } from '../subscriptions/schedule';
import type { TenantScope } from '../tenancy';
import { categoryPath } from '../transactions';
import {
  optionalCategories,
  seriesExclusion,
  seriesGroup,
  seriesLine,
  type CostLine,
  type ExclusionReason,
  type SeriesInput,
  type SeriesPayment,
} from './costs';
import { counterpartyKey } from './detect';

/** Výběr měsíce: 12 měsíců zpět a 11 dopředu od aktuálního. */
export const MONTHS_BACK = 12;
export const MONTHS_AHEAD = 11;

export const SECTION_SUBSCRIPTIONS = 'Předplatná';
export const SECTION_CONTRACTS = 'Smlouvy a pojistky';
export const SECTION_LOANS = 'Splátky úvěrů';
export const SECTION_UNCATEGORIZED = 'Nezařazeno';

export const SERIES_FREQUENCY: Record<SeriesInput['recurrence'], string> = {
  monthly: 'měsíčně',
  quarterly: 'čtvrtletně',
  yearly: 'ročně',
};

type Category = { id: string; parent_id: string | null; name: string; optional_cost: number };

export type CostData = {
  today: string;
  series: SeriesInput[];
  payments: Map<string, SeriesPayment[]>;
  excluded: Map<string, ExclusionReason>;
  categories: Category[];
  categoryPaths: Map<string, string>;
  optional: Set<string>;
  subscriptions: { id: string; terms: Terms }[] | null;
  contracts: ContractData | null;
  loans: Awaited<ReturnType<typeof loanBudgetData>> | null;
};

/**
 * Data stránky: jen předpočítané odchozí řady (`recurring_series`, desítky řádků) a jejich platby v okně výběru
 * měsíců, evidence předplatných, smluv a úvěrů podle modulů čtenáře. Tabulku pohybů neprochází.
 */
export async function loadCostData(scope: TenantScope, today: string): Promise<CostData> {
  const current = today.slice(0, 7);
  const from = `${addMonths(current, -MONTHS_BACK)}-01`;
  const [series, payments, categories, accounts] = await scope.batch([
    scope.prepare(
      `SELECT s.id, a.name AS account_name, s.currency, s.counterparty_name, s.counterparty_account,
         s.counterparty_key, s.vs, s.recurrence, s.status, s.last_booked_at, s.typical_amount, s.amount_changed,
         s.conflicts, t.type AS tx_type, t.category_id,
         (EXISTS (SELECT 1 FROM subscription_payments x WHERE x.transaction_tenant_id = ?1 AND x.transaction_id = t.id)
           OR EXISTS (SELECT 1 FROM contract_payments x WHERE x.tenant_id = ?1 AND x.transaction_id = t.id)
           OR EXISTS (SELECT 1 FROM loan_payments x WHERE x.tenant_id = ?1 AND x.transaction_id = t.id)) AS linked
       FROM recurring_series s
       LEFT JOIN accounts a ON a.tenant_id = ?1 AND a.id = s.account_id
       LEFT JOIN transactions t ON t.tenant_id = ?1 AND t.id = json_extract(s.transaction_ids, '$[#-1]')
       WHERE s.tenant_id = ?1 AND s.direction = 'out' AND (s.status = 'active' OR s.last_booked_at >= ?2)
       ORDER BY s.id`,
      from,
    ),
    scope.prepare(
      `SELECT s.id AS series_id, t.booked_at, t.amount FROM recurring_series s
       CROSS JOIN json_each(s.transaction_ids) j
       JOIN transactions t ON t.tenant_id = ?1 AND t.id = j.value
       WHERE s.tenant_id = ?1 AND s.direction = 'out' AND s.last_booked_at >= ?2 AND t.booked_at >= ?2`,
      from,
    ),
    scope.prepare(
      'SELECT id, parent_id, name, optional_cost FROM categories WHERE tenant_id = ?1 ORDER BY id',
    ),
    scope.prepare(
      'SELECT id, number, bank_code, iban, currency FROM accounts WHERE tenant_id = ?1',
    ),
  ]);
  const seriesRows = series!.results as SeriesInput[];
  const byPayments = new Map<string, SeriesPayment[]>();
  for (const p of payments!.results as SeriesPayment[]) {
    safeMinor(p.amount);
    const list = byPayments.get(p.series_id) ?? [];
    list.push({ ...p, booked_at: p.booked_at.slice(0, 10) });
    byPayments.set(p.series_id, list);
  }
  const categoryRows = categories!.results as Category[];
  const tree = new Map(categoryRows.map((c) => [c.id, c]));

  const subscriptionsVisible =
    scope.can('subscriptions', 'read') && scope.membership.role !== 'guest';
  let subscriptions: CostData['subscriptions'] = null;
  const subscriptionIds: { counterparty_key: string | null; vs: string | null }[] = [];
  if (subscriptionsVisible) {
    const rows = await loadSubscriptions(scope, null, null);
    const prices = await loadPrices(
      scope,
      rows.map((s) => s.id),
    );
    subscriptions = rows.map((s) => ({ id: s.id, terms: termsOf(s, prices.get(s.id) ?? []) }));
    for (const s of rows)
      if (s.status !== 'ended' && !s.source_tenant_id)
        subscriptionIds.push({ counterparty_key: s.counterparty_key, vs: s.vs });
  }
  const contracts = scope.can('contracts', 'read') ? await loadContractData(scope, null) : null;
  const loans = scope.can('networth', 'read') ? await loanBudgetData(scope, today) : null;

  const own = ownAccountIndex(accounts!.results as IdentifiedAccount[]);
  const ctx = {
    isOwnAccount: (party: string, currency: string) => own.find(party, currency).length > 0,
    subscriptions: subscriptionIds,
    contracts: (contracts?.contracts ?? [])
      .filter((c) => c.payment_counterparty_account || c.payment_counterparty_name)
      .map((c) => ({
        counterparty_key: counterpartyKey(
          c.payment_counterparty_account,
          c.payment_counterparty_name,
        ),
        vs: c.payment_vs,
      })),
  };
  const excluded = new Map<string, ExclusionReason>();
  for (const s of seriesRows) {
    safeMinor(s.typical_amount);
    const reason = seriesExclusion(s, ctx);
    if (reason) excluded.set(s.id, reason);
  }
  return {
    today,
    series: seriesRows,
    payments: byPayments,
    excluded,
    categories: categoryRows,
    categoryPaths: new Map(categoryRows.map((c) => [c.id, categoryPath(c.id, tree)])),
    optional: optionalCategories(categoryRows),
    subscriptions,
    contracts,
    loans,
  };
}

const minor = (v: bigint) => Number(v);

/** Všechny řádky nákladů jednoho měsíce. */
export function monthLines(data: CostData, month: string): CostLine[] {
  const { today } = data;
  const start = `${month}-01`,
    end = lastDay(month);
  const lines: CostLine[] = [];
  for (const s of data.series) {
    if (data.excluded.has(s.id)) continue;
    const at = seriesLine(s, data.payments.get(s.id) ?? [], month, today);
    if (!at) continue;
    const path = s.category_id ? data.categoryPaths.get(s.category_id) : undefined;
    const warnings: string[] = [];
    if (s.amount_changed && at.state !== 'paid') warnings.push('poslední platba měla jinou částku');
    if (s.conflicts)
      warnings.push(
        `${s.conflicts} ${s.conflicts === 1 ? 'pohyb má' : 'pohybů má'} nastavenou jinou pravidelnost`,
      );
    lines.push({
      source: 'series',
      key: s.id,
      group: seriesGroup(s, data.optional),
      section: path ? path.split(' › ')[0]! : SECTION_UNCATEGORIZED,
      label: s.counterparty_name ?? s.counterparty_account ?? '',
      details: [
        ...(path && path.includes(' › ') ? [path] : []),
        ...(s.counterparty_name && s.counterparty_account ? [s.counterparty_account] : []),
        ...(s.vs ? [`VS ${s.vs}`] : []),
        ...(s.account_name ? [`z účtu ${s.account_name}`] : []),
      ],
      frequency: SERIES_FREQUENCY[s.recurrence],
      currency: s.currency,
      amount: at.amount,
      state: at.state,
      date: at.date,
      warnings,
    });
  }

  if (data.subscriptions) {
    const amounts = new Map<string, number>();
    let unpriced = 0,
      count = 0;
    for (const s of data.subscriptions) {
      const b = subscriptionBudget(
        s.terms,
        { from: start, to: end },
        { from: start, to: end },
        today,
        start,
      );
      if (!b.periods) continue;
      count++;
      unpriced += b.unpriced;
      for (const [currency, amount] of b.expected)
        amounts.set(currency, (amounts.get(currency) ?? 0) + minor(amount));
    }
    const currencies = [...amounts.keys()].sort();
    if (!currencies.length && unpriced) currencies.push('CZK');
    for (const currency of currencies)
      lines.push({
        source: 'subscriptions',
        key: `subscriptions:${currency}`,
        group: 'essential',
        section: SECTION_SUBSCRIPTIONS,
        label: 'Předplatná celkem',
        details: [
          `${count} ${count === 1 ? 'předplatné' : count < 5 ? 'předplatná' : 'předplatných'} se splatností v měsíci`,
        ],
        frequency: null,
        currency,
        amount: amounts.get(currency) ?? null,
        state: 'expected',
        date: null,
        warnings: unpriced ? [`${unpriced} bez ceny (nezapočteno)`] : [],
      });
  }

  if (data.contracts) {
    const { contracts, amounts, payments } = data.contracts;
    for (const c of contracts) {
      const dues = dueDates(c, start, end);
      if (!dues) continue;
      for (const due of dues) {
        const amount = amountAt(
          amounts.filter((a) => a.contract_id === c.id),
          due,
        );
        const paid = payments.find((p) => p.contract_id === c.id && p.due_on === due);
        lines.push(contractLine(c, due, amount?.amount ?? null, paid?.paid_on ?? null, today));
      }
    }
  }

  if (data.loans) {
    const m = loanMonth(data.loans.loans, data.loans.payments, data.loans.rates, month, today);
    for (const l of m.lines)
      lines.push({
        source: 'loan',
        key: `loan:${l.loan.id}`,
        group: 'essential',
        section: SECTION_LOANS,
        label: l.loan.name,
        details: [
          ...(l.loan.counterparty ? [l.loan.counterparty] : []),
          ...(l.basis === 'last_payment' && l.basisDate
            ? [`odhad z poslední splátky ${formatDate(l.basisDate)}`]
            : []),
        ],
        frequency: 'měsíčně',
        currency: l.loan.currency,
        amount:
          l.status === 'paid' && l.paid !== null
            ? minor(l.paid)
            : l.expected === null
              ? null
              : minor(l.expected),
        state: l.status === 'paid' ? 'paid' : l.status === 'overdue' ? 'late' : 'expected',
        date: l.due,
        warnings: l.expected === null && l.status !== 'paid' ? ['neznámá výše splátky'] : [],
      });
  }
  return lines;
}

function contractLine(
  c: Contract,
  due: string,
  amount: number | null,
  paidOn: string | null,
  today: string,
): CostLine {
  return {
    source: 'contract',
    key: `contract:${c.id}:${due}`,
    group: 'essential',
    section: SECTION_CONTRACTS,
    label: c.name,
    details: [KIND_LABELS[c.kind], ...(c.provider ? [c.provider] : [])],
    frequency: c.payment_frequency ? FREQUENCY_LABELS[c.payment_frequency] : null,
    currency: c.currency,
    amount,
    state: paidOn ? 'paid' : due < today ? 'late' : 'expected',
    date: paidOn ?? due,
    warnings: amount === null ? ['neznámá částka'] : [],
  };
}
