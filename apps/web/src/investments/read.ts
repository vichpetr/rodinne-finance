import { normAccount } from '../rules';
import { Where } from '../listing';
import type { Row } from '../changes';
import type { TenantScope } from '../tenancy';
import { maskAccounts } from '../mcp/mask';
import { calendarDate, paged, pagination, period, type PageInput, minor } from '../mcp/read-common';
import {
  bankContextConflict,
  exactSum,
  flowBoundary,
  investmentError,
  normalizeVs,
} from './domain';
import type { Position } from './positions';
import type { Allocation } from './schema';

export type ReadInvestmentInput = PageInput & {
  productId?: string | undefined;
  from?: string;
  to?: string;
  currency?: string;
};
type EvidenceRow = Row & {
  isin: string | null;
  ticker: string | null;
  product_id: string;
  recurrence: string;
  account_id: string | null;
  price_currency: string | null;
  verified_on: string | null;
  id: string;
  name: string;
  platform: string;
  asset_type: string;
  person_name: string;
  account_name: string | null;
  currency: string;
  closed_at: string | null;
  product_name: string;
  as_of: string;
  state: string;
  verification: string;
  unit: string | null;
  source_ref: string;
  source_date: string;
  occurred_at: string;
  evidence_state: string;
};
function filter(args: ReadInvestmentInput, prefix: string, date?: string) {
  period(args.from, args.to);
  const w = new Where();
  if (args.productId) w.add((p) => `${prefix}product_id=${p}`, args.productId);
  if (args.currency) w.add((p) => `${prefix}currency=${p}`, args.currency);
  if (date && args.from) w.add((p) => `${date}>=${p}`, args.from);
  if (date && args.to) w.add((p) => `${date}<=${p}`, args.to);
  return w;
}
function bounds(args: PageInput) {
  const { limit, offset } = pagination(args);
  return ` LIMIT ${limit + 1} OFFSET ${offset}`;
}
export async function products(scope: TenantScope, args: ReadInvestmentInput = {}) {
  scope.require('investments', 'read');
  const w = new Where();
  if (args.productId) w.add((p) => `p.id=${p}`, args.productId);
  if (args.currency) w.add((p) => `p.currency=${p}`, args.currency);
  const bankRead = scope.can('transactions', 'read');
  const rows = await scope
    .prepare(
      `SELECT p.*, person.name AS person_name,${bankRead ? 'a.name' : 'NULL'} AS account_name,
    (SELECT count(*) FROM valuations v WHERE v.tenant_id=p.tenant_id AND v.product_id=p.id) AS snapshot_count
    FROM investment_products p JOIN persons person ON person.tenant_id=p.tenant_id AND person.id=p.person_id
    LEFT JOIN accounts a ON a.tenant_id=p.tenant_id AND a.id=p.account_id
    WHERE p.tenant_id=?1${w.sql()} ORDER BY p.name,p.id${bounds(args)}`,
      ...w.params,
    )
    .all<EvidenceRow>();
  return paged(
    rows.results.map(({ account_id, ...r }) => ({
      ...r,
      ...(bankRead ? { account_id } : {}),
      accountLinked: account_id !== null,
      aliases: JSON.parse(String(r.aliases)),
      valuationScope: 'product',
      accountValuationsAreSeparate: true,
    })),
    args,
  );
}
/**
 * Sloupce rozporu produktového snímku `v` (stejný produkt, den a měna): počet odlišných zdrojů a zda některý
 * zdroj chybí v `resolved_sources` vybraného snímku. Sdílí je přehled investic i čisté jmění.
 */
export const SNAPSHOT_CONFLICT_COLUMNS = `(SELECT count(*) FROM valuations c WHERE c.tenant_id=v.tenant_id AND c.product_id=v.product_id AND c.as_of=v.as_of AND c.currency=v.currency AND (c.state!=v.state OR c.value IS NOT v.value OR c.quantity IS NOT v.quantity OR c.price IS NOT v.price OR c.price_currency IS NOT v.price_currency OR c.unit IS NOT v.unit)) AS conflicting_sources,
    EXISTS(SELECT 1 FROM valuations c WHERE c.tenant_id=v.tenant_id AND c.product_id=v.product_id AND c.as_of=v.as_of AND c.currency=v.currency AND NOT EXISTS(
      SELECT 1 FROM valuations chosen,json_each(coalesce(chosen.resolved_sources,'[]')) resolved WHERE chosen.tenant_id=v.tenant_id AND chosen.product_id=v.product_id AND chosen.as_of=v.as_of AND chosen.currency=v.currency AND chosen.selected=1 AND resolved.value=c.id)) AS unreviewed_sources`;
export const isOpenConflict = (conflictingSources: unknown, unreviewedSources: unknown) =>
  Number(conflictingSources) > 0 && Boolean(unreviewedSources);

export async function snapshots(scope: TenantScope, args: ReadInvestmentInput = {}) {
  scope.require('investments', 'read');
  const w = filter(args, 'v.', 'v.as_of');
  const rows = await scope
    .prepare(
      `SELECT v.*,p.name AS product_name,
    ${SNAPSHOT_CONFLICT_COLUMNS},
    (SELECT prev.value FROM valuations prev WHERE prev.tenant_id=v.tenant_id AND prev.product_id=v.product_id AND prev.currency=v.currency AND prev.selected=1 AND prev.as_of<v.as_of ORDER BY prev.as_of DESC LIMIT 1) AS previous_value
    FROM valuations v JOIN investment_products p ON p.tenant_id=v.tenant_id AND p.id=v.product_id
    WHERE v.tenant_id=?1${w.sql()} ORDER BY v.as_of DESC,v.id${bounds(args)}`,
      ...w.params,
    )
    .all<EvidenceRow>();
  return paged(
    rows.results.map((r) => {
      const value = minor(r.value as number | null);
      const previous = minor(r.previous_value as number | null);
      let change: number | null = null;
      if (r.state === 'valid' && value !== null && previous !== null)
        change = exactSum([value, -previous]);
      return {
        ...r,
        valueMinor: value,
        valueChangeMinor: change,
        valueChangeIsProfit: false,
        sourcesDisagree: Number(r.conflicting_sources) > 0,
        openConflict: isOpenConflict(r.conflicting_sources, r.unreviewed_sources),
        chosen: Boolean(r.selected),
        positions: r.positions ? (JSON.parse(String(r.positions)) as Position[]) : null,
        quantityText: r.quantity,
        priceText: r.price,
        decimalTextFormat: 'canonical_decimal_when_not_redacted',
        decimalTextDisplayOnly: true,
        decimalTextRedacted: {
          quantity: maskAccounts(r.quantity) !== r.quantity,
          price: maskAccounts(r.price) !== r.price,
        },
        valueScope: 'product',
        doNotAddAccountOrHoldings: true,
      };
    }),
    args,
  );
}
export async function flows(scope: TenantScope, args: ReadInvestmentInput = {}) {
  scope.require('investments', 'read');
  const w = filter({ ...args, productId: undefined }, 'f.', 'f.occurred_at');
  if (args.productId)
    w.add(
      (p) =>
        `EXISTS(SELECT 1 FROM json_each(f.allocations) j WHERE json_extract(j.value,'$.productId')=${p} OR json_extract(j.value,'$.counterProductId')=${p})`,
      args.productId,
    );
  const rows = await scope
    .prepare(
      `SELECT f.*,${bankContextConflict('f')} AS bank_context_conflict FROM investment_flows f WHERE f.tenant_id=?1${w.sql()} ORDER BY occurred_at DESC,id${bounds(args)}`,
      ...w.params,
    )
    .all<EvidenceRow>();
  return paged(
    rows.results.map((r) => {
      const {
        transaction_id,
        pair_transaction_id,
        pair_amount,
        pair_currency,
        pair_occurred_at,
        ...rest
      } = r;
      return {
        ...rest,
        amountMinor: minor(r.amount as number),
        allocations: JSON.parse(String(r.allocations)),
        bankLinked: transaction_id !== null,
        bankPairLinked: pair_transaction_id !== null,
        ...(scope.can('transactions', 'read')
          ? {
              transactionId: transaction_id,
              pairTransactionId: pair_transaction_id,
              pairAmountMinor: pair_amount === null ? null : minor(pair_amount as number),
              pairCurrency: pair_currency,
              pairOccurredAt: pair_occurred_at,
            }
          : {}),
        insuranceEvidence: r.insurance_evidence ? JSON.parse(String(r.insurance_evidence)) : [],
        budgetUnits: 'positive_native_minor_units',
        historicalEvidence: transaction_id === null,
        bankEvidenceNeedsReview: Boolean(r.bank_context_conflict),
        eligibleForConfirmedTotals:
          r.verification === 'verified' &&
          r.evidence_state === 'complete' &&
          !r.bank_context_conflict,
      };
    }),
    args,
  );
}
export async function plans(scope: TenantScope, args: ReadInvestmentInput = {}) {
  scope.require('investments', 'read');
  const w = filter(args, 'p.');
  const rows = await scope
    .prepare(
      `SELECT p.*,prod.closed_at AS product_closed_at FROM investment_plans p JOIN investment_products prod ON prod.tenant_id=p.tenant_id AND prod.id=p.product_id WHERE p.tenant_id=?1${w.sql()} ORDER BY starts_on,id${bounds(args)}`,
      ...w.params,
    )
    .all<EvidenceRow>();
  return paged(
    rows.results.map((r) => ({
      ...r,
      amountMinor: minor(r.amount as number),
      createsTransactions: false,
    })),
    args,
  );
}
export function planDates(start: string, end: string, recurrence: string, from = start): string[] {
  if (!calendarDate(start) || !calendarDate(end) || start > end) return [];
  const out: string[] = [];
  const [y, m, day] = start.split('-').map(Number) as [number, number, number];
  const step = recurrence === 'monthly' ? 1 : recurrence === 'quarterly' ? 3 : 12;
  const [fy, fm] = from.split('-').map(Number) as [number, number];
  const first =
    recurrence === 'one_off' ? 0 : Math.max(0, Math.floor(((fy - y) * 12 + fm - m) / step));
  for (let i = first; i < first + 124; i++) {
    const index = y * 12 + m - 1 + i * step,
      year = Math.floor(index / 12),
      month = (index % 12) + 1;
    if (year > 9999) return out;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const d = Math.min(
      day,
      [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!,
    );
    const date = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (date > end) return out;
    if (date >= from) out.push(date);
    if (out.length > 120) throw investmentError();
    if (recurrence === 'one_off') return out;
  }
  throw investmentError();
}
export async function planActual(scope: TenantScope, planId: string, from: string, to: string) {
  scope.require('investments', 'read');
  period(from, to);
  if ((Date.parse(to) - Date.parse(from)) / 86400000 > 3660) throw investmentError();
  const plan = await scope
    .prepare(
      'SELECT p.*,prod.closed_at AS product_closed_at FROM investment_plans p JOIN investment_products prod ON prod.tenant_id=p.tenant_id AND prod.id=p.product_id WHERE p.tenant_id=?1 AND p.id=?2',
      planId,
    )
    .first<Row>();
  if (!plan) throw investmentError();
  return (await planComparisons(scope, [plan], from, to))[0]!;
}
export async function planComparisons(scope: TenantScope, plans: Row[], from: string, to: string) {
  scope.require('investments', 'read');
  period(from, to);
  if (plans.length > 25 || (Date.parse(to) - Date.parse(from)) / 86400000 > 3660)
    throw investmentError();
  if (!plans.length) return [];
  const rows = await scope
    .prepare(
      `SELECT f.occurred_at,f.verification,f.evidence_state,${bankContextConflict('f')} AS bank_context_conflict,j.value AS allocation FROM investment_flows f,json_each(f.allocations) j WHERE f.tenant_id=?1 AND f.occurred_at>=?2 AND f.occurred_at<=?3 AND json_extract(j.value,'$.planId') IN (${plans.map((_, i) => '?' + (i + 4)).join(',')}) ORDER BY f.occurred_at,f.id LIMIT 1001`,
      from,
      to,
      ...plans.map((p) => p.id),
    )
    .all<{
      occurred_at: string;
      verification: string;
      evidence_state: string;
      bank_context_conflict?: number;
      allocation: string;
    }>();
  if (rows.results.length > 1000) throw investmentError();
  return plans.map((plan) => {
    const dates = plan.enabled
      ? planDates(
          String(plan.starts_on),
          [to, plan.ends_on, plan.product_closed_at]
            .filter((v): v is string => typeof v === 'string')
            .sort()[0]!,
          String(plan.recurrence),
          from,
        )
      : [];
    const paymentRows = rows.results.filter(
      (r) => (JSON.parse(r.allocation) as Allocation).planId === plan.id,
    );
    const relevant = paymentRows.filter(
      (r) =>
        r.verification === 'verified' &&
        r.evidence_state === 'complete' &&
        !r.bank_context_conflict,
    );
    const actual = exactSum(
      relevant.map((r) => {
        const a = JSON.parse(r.allocation) as Allocation;
        return a.kind === 'principal_deposit' && a.productId === plan.product_id
          ? a.amountMinor!
          : 0;
      }),
    );
    const expected = exactSum(dates.map(() => plan.amount as number));
    return {
      planId: String(plan.id),
      from,
      to,
      currency: plan.currency,
      expectedMinor: expected,
      actualMinor: actual,
      differenceMinor: exactSum([expected, -actual]),
      expectedDates: dates,
      paymentDates: relevant.map((r) => r.occurred_at),
      unverifiedOrIncompletePayments: paymentRows.length - relevant.length,
      matching: 'explicit_plan_link_only',
      createsTransactions: false,
    };
  });
}
export async function portfolioFlows(
  scope: TenantScope,
  productIds: string[],
  from: string,
  to: string,
) {
  scope.require('investments', 'read');
  period(from, to);
  if (
    productIds.length < 1 ||
    productIds.length > 100 ||
    new Set(productIds).size !== productIds.length
  )
    throw investmentError();
  const refs = await scope.batch(
    productIds.map((id) =>
      scope.prepare('SELECT currency FROM investment_products WHERE tenant_id=?1 AND id=?2', id),
    ),
  );
  const currencies = new Set(
    refs.map((r) => {
      if (!r.results.length) throw investmentError();
      return String((r.results[0] as Row).currency);
    }),
  );
  const rows = await scope
    .prepare(
      `SELECT currency,allocations,verification,evidence_state,${bankContextConflict('f')} AS bank_context_conflict FROM investment_flows f WHERE f.tenant_id=?1 AND occurred_at>=?2 AND occurred_at<=?3 ORDER BY occurred_at,id LIMIT 1001`,
      from,
      to,
    )
    .all<{
      currency: string;
      allocations: string;
      verification: string;
      evidence_state: string;
      bank_context_conflict: number;
    }>();
  if (rows.results.length > 1000) throw investmentError();
  const selected = new Set(productIds);
  const buckets = new Map(
    [...currencies].map((currency) => [
      currency,
      Object.fromEntries(
        Object.keys(flowBoundary([], selected)).map((key) => [key, [] as number[]]),
      ),
    ]),
  );
  let incomplete = 0,
    recordedEventCount = 0;
  for (const row of rows.results) {
    const allocations = (JSON.parse(row.allocations) as Allocation[]).map((a) => ({
      ...a,
      currency: a.currency ?? row.currency,
      counterCurrency: a.counterCurrency ?? a.currency ?? row.currency,
    }));
    if (
      !allocations.some(
        (a) =>
          selected.has(a.productId) || (!!a.counterProductId && selected.has(a.counterProductId)),
      )
    )
      continue;
    recordedEventCount++;
    if (
      row.verification !== 'verified' ||
      row.evidence_state !== 'complete' ||
      row.bank_context_conflict
    ) {
      incomplete++;
      continue;
    }
    for (const [currency, bucket] of buckets)
      for (const [key, value] of Object.entries(flowBoundary(allocations, selected, currency)))
        bucket[key]!.push(value);
  }
  type Amounts = Record<
    | 'ownContributionsMinor'
    | 'withdrawalsMinor'
    | 'dividendMinor'
    | 'interestMinor'
    | 'couponMinor'
    | 'third_partyMinor'
    | 'reinvestmentMinor'
    | 'feeMinor'
    | 'taxMinor'
    | 'insurance_riskMinor'
    | 'purchase_within_accountMinor'
    | 'unresolvedMinor',
    number
  >;
  const byCurrency = [...buckets].map(([currency, bucket]) => {
    const amounts = Object.fromEntries(
      Object.entries(bucket).map(([key, values]) => [key + 'Minor', exactSum(values)]),
    ) as Amounts;
    return { currency, ...amounts };
  });
  const single = currencies.size === 1 ? byCurrency[0]! : null;
  return {
    ...single,
    ownContributionsMinor: single ? Number(single.ownContributionsMinor ?? 0) : null,
    withdrawalsMinor: single ? Number(single.withdrawalsMinor ?? 0) : null,
    byCurrency,
    currenciesCombined: false,
    productIds,
    from,
    to,
    currency: single?.currency ?? null,
    recordedEventCount,
    incompleteEvents: incomplete,
    recordedEventsComplete: incomplete === 0,
    historyCoverageVerified: false,
    coverage: 'recorded_evidence_only',
    returnsCalculated: false,
  };
}

export async function mappingCandidates(scope: TenantScope, args: ReadInvestmentInput) {
  scope.require('investments', 'read');
  scope.require('transactions', 'read');
  period(args.from, args.to);
  if (!args.from || !args.to || (Date.parse(args.to) - Date.parse(args.from)) / 86400000 > 366)
    throw investmentError();
  if (args.productId) throw investmentError();
  const w = filter({ ...args, productId: undefined }, 't.', 'substr(t.booked_at,1,10)');
  const [transactions, rules] = await scope.batch([
    scope.prepare(
      `SELECT t.id,t.account_id,t.booked_at,t.amount,t.currency,t.counterparty_account,t.vs,t.pair_id FROM transactions t WHERE t.tenant_id=?1${w.sql()} ORDER BY t.booked_at,t.id${bounds(args)}`,
      ...w.params,
    ),
    scope.prepare(
      `SELECT r.*,p.currency FROM investment_mapping_rules r JOIN investment_products p ON p.tenant_id=r.tenant_id AND p.id=r.product_id WHERE r.tenant_id=?1 AND r.enabled=1 LIMIT 1001`,
    ),
  ]);
  if (rules!.results.length > 1000) throw investmentError();
  return paged(
    (transactions!.results as Row[]).map((t) => {
      const matching = (rules!.results as Row[]).filter(
        (r) =>
          Number(t.amount) !== 0 &&
          r.account_id === t.account_id &&
          r.counterparty_account === normAccount(String(t.counterparty_account ?? '')) &&
          r.vs === normalizeVs(t.vs as string | null) &&
          String(r.valid_from) <= String(t.booked_at) &&
          (r.valid_to === null || String(r.valid_to) >= String(t.booked_at)) &&
          r.direction === (Number(t.amount) < 0 ? 'out' : 'in'),
      );
      return {
        transactionId: t.id,
        amountMinor: minor(t.amount as number),
        currency: t.currency,
        date: t.booked_at,
        mappingState:
          matching.length === 1
            ? matching[0]!.currency === t.currency
              ? 'unique_candidate'
              : 'unique_candidate_needs_fx'
            : matching.length
              ? 'ambiguous'
              : 'unmapped',
        candidates: matching.map((r) => ({
          ruleId: r.id,
          productId: r.product_id,
          recurrence: r.recurrence,
        })),
        needsFxEvidence: matching.length === 1 && matching[0]!.currency !== t.currency,
        requiresApproval: true,
        pairRequiresEvidence: t.pair_id !== null,
      };
    }),
    args,
  );
}
