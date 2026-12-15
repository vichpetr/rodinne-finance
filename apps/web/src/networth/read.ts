import { splitShare } from '../budget/compute';
import { isOpenConflict, SNAPSHOT_CONFLICT_COLUMNS } from '../investments/read';
import { safeMinor } from '../reports';
import type { TenantScope } from '../tenancy';
import {
  addDays,
  dayDiff,
  EXCLUSION_TEXT,
  loanSchedule,
  MAX_RATE_AGE_DAYS,
  netWorthAt,
  rateOn,
  seriesDates,
  type AccountInput,
  type AccountValuation,
  type AssetInput,
  type AssetValue,
  type FxRate,
  type Item,
  type LoanBalance,
  type LoanInput,
  type LoanPayment,
  type LoanRate,
  type NetWorth,
  type NetWorthInput,
  type ProductInput,
  type ProductValuation,
  type Schedule,
  type StatementBalance,
} from './compute';

export const ASSET_COLUMNS =
  'id, name, kind, currency, owner_person_id, rental_property_id, acquired_on, disposed_on, note, archived';
export const LOAN_COLUMNS =
  'id, name, direction, counterparty, currency, person_id, account_id, product_id, opened_on, maturity_on, fixation_end_on, original_principal, installment_amount, installment_day, installment_source, rental_property_id, rental_share_numerator, rental_share_denominator, rental_share_evidence, note, closed_on';
export const ASSET_VALUE_COLUMNS =
  'id, asset_id, as_of, value, source_ref, source_date, verification, document_id';
export const BALANCE_COLUMNS =
  'id, loan_id, as_of, principal, source_ref, source_date, verification, document_id';
export const RATE_COLUMNS = 'id, loan_id, valid_from, valid_to, rate, source_ref, document_id';
export const PAYMENT_COLUMNS =
  'id, loan_id, kind, paid_on, amount, transaction_id, account_id, source_ref, principal, interest, fees, split_source_ref, document_id';

export type Asset = AssetInput & { note: string | null };
export type Names = {
  persons: Map<string, string>;
  properties: Map<string, string>;
  documents: Map<string, string>;
};

export type NetWorthData = Omit<NetWorthInput, 'assets'> & {
  assets: Asset[];
  loanRates: LoanRate[];
  names: Names;
};

function money(rows: Record<string, unknown>[], keys: string[]): void {
  for (const r of rows)
    for (const k of keys) if (typeof r[k] === 'number') safeMinor(r[k] as number);
}

/** Všechna data pro výpočet jmění rodiny v jedné readonly dávce. */
export async function loadNetWorthData(scope: TenantScope, dates: string[]): Promise<NetWorthData> {
  scope.require('networth', 'read');
  const [
    accounts,
    statements,
    products,
    productValuations,
    accountValuations,
    assets,
    assetValues,
    loans,
    balances,
    loanRates,
    payments,
    persons,
    properties,
    documents,
  ] = await scope.batch([
    scope.prepare(
      'SELECT id, name, kind, currency, tracked, opened_at, closed_at FROM accounts WHERE tenant_id = ?1 ORDER BY name, id',
    ),
    scope.prepare(
      `SELECT account_id, substr(period_to, 1, 10) AS as_of, closing_balance AS balance,
         CASE WHEN status = 'imported' AND opening_balance IS NOT NULL AND balance_difference = 0
           THEN 'verified' ELSE 'unverified' END AS verification
       FROM statements WHERE tenant_id = ?1 AND account_id IS NOT NULL AND closing_balance IS NOT NULL
         AND period_to IS NOT NULL AND status IN ('imported', 'needs_review')
       ORDER BY period_to DESC, processed_at DESC, id`,
    ),
    scope.prepare(
      'SELECT id, name, currency, account_id, closed_at FROM investment_products WHERE tenant_id = ?1 ORDER BY name, id',
    ),
    scope.prepare(
      `SELECT v.id, v.product_id, v.as_of, v.currency, v.value, v.state, v.selected, v.source_ref, v.verification,
       ${SNAPSHOT_CONFLICT_COLUMNS}
       FROM valuations v WHERE v.tenant_id = ?1 AND v.product_id IS NOT NULL ORDER BY v.as_of, v.id`,
    ),
    scope.prepare(
      `SELECT id, account_id, as_of, currency, value FROM valuations
       WHERE tenant_id = ?1 AND account_id IS NOT NULL ORDER BY as_of, id`,
    ),
    scope.prepare(
      `SELECT ${ASSET_COLUMNS} FROM networth_assets WHERE tenant_id = ?1 ORDER BY archived, name, id`,
    ),
    scope.prepare(
      `SELECT ${ASSET_VALUE_COLUMNS} FROM networth_asset_values WHERE tenant_id = ?1 ORDER BY as_of, id`,
    ),
    scope.prepare(
      `SELECT ${LOAN_COLUMNS} FROM loans WHERE tenant_id = ?1 ORDER BY closed_on IS NOT NULL, name, id`,
    ),
    scope.prepare(
      `SELECT ${BALANCE_COLUMNS} FROM loan_balances WHERE tenant_id = ?1 ORDER BY as_of, id`,
    ),
    scope.prepare(
      `SELECT ${RATE_COLUMNS} FROM loan_rates WHERE tenant_id = ?1 ORDER BY valid_from, id`,
    ),
    scope.prepare(
      `SELECT ${PAYMENT_COLUMNS} FROM loan_payments WHERE tenant_id = ?1 ORDER BY paid_on, id`,
    ),
    scope.prepare('SELECT id, name FROM persons WHERE tenant_id = ?1'),
    scope.prepare('SELECT id, name FROM rental_properties WHERE tenant_id = ?1'),
    scope.prepare('SELECT id, name FROM documents WHERE tenant_id = ?1'),
  ]);
  const data = {
    accounts: accounts!.results as AccountInput[],
    statements: statements!.results as StatementBalance[],
    products: products!.results as ProductInput[],
    productValuations: (
      productValuations!.results as (ProductValuation & Record<string, unknown>)[]
    ).map(({ conflicting_sources, unreviewed_sources, ...v }) => ({
      ...v,
      open_conflict: isOpenConflict(conflicting_sources, unreviewed_sources),
    })),
    accountValuations: accountValuations!.results as AccountValuation[],
    assets: assets!.results as Asset[],
    assetValues: assetValues!.results as AssetValue[],
    loans: loans!.results as LoanInput[],
    balances: balances!.results as LoanBalance[],
    loanRates: loanRates!.results as LoanRate[],
    payments: payments!.results as LoanPayment[],
  };
  money(data.statements, ['balance']);
  money(data.productValuations, ['value']);
  money(data.accountValuations, ['value']);
  money(data.assetValues, ['value']);
  money(data.balances, ['principal']);
  money(data.payments, ['amount', 'principal', 'interest', 'fees']);
  const currencies = new Set(
    [
      ...data.accounts.map((r) => r.currency),
      ...data.productValuations.map((r) => r.currency),
      ...data.accountValuations.map((r) => r.currency),
      ...data.assets.map((r) => r.currency),
      ...data.loans.map((r) => r.currency),
    ].filter((c) => c !== 'CZK'),
  );
  const sorted = [...dates].sort();
  const rates =
    currencies.size && sorted.length
      ? // Kurzy ČNB jsou veřejná data bez tenant_id; podmínka na rodinu jen splní kontrakt TenantScope.
        ((
          await scope
            .prepare(
              `SELECT currency, rate_date, czk_per_unit FROM fx_rates
               WHERE currency IN (SELECT value FROM json_each(?2)) AND rate_date >= ?3 AND rate_date <= ?4
                 AND EXISTS (SELECT 1 FROM memberships WHERE tenant_id = ?1)`,
              JSON.stringify([...currencies]),
              addDays(sorted[0]!, -MAX_RATE_AGE_DAYS),
              sorted.at(-1)!,
            )
            .all<FxRate>()
        ).results as FxRate[])
      : [];
  const names = (rows: D1Result | undefined) =>
    new Map((rows!.results as { id: string; name: string }[]).map((r) => [r.id, r.name]));
  return {
    ...data,
    rates,
    names: { persons: names(persons), properties: names(properties), documents: names(documents) },
  };
}

const num = (v: bigint | null) => (v === null ? null : safeMinor(Number(v)));

export type ItemView = {
  class: Item['class'];
  source: Item['source'] | 'aggregate';
  refId: string | null;
  name: string;
  currency: string;
  amountMinor: number | null;
  asOf: string | null;
  ageDays: number | null;
  state: Item['state'];
  stale: boolean;
  verification: string | null;
  sourceRef: string | null;
  itemCount: number;
  laterPayments?: { count: number; documentedPrincipalMinor: number; undocumentedSplit: number };
};

/** Souhrn položek jedné třídy po měnách pro čtenáře bez zdrojového modulu (bez názvů a ID). */
function aggregate(items: Item[], cls: Item['class'], name: string): ItemView[] {
  const byCurrency = new Map<string, Item[]>();
  for (const i of items.filter((x) => x.class === cls))
    byCurrency.set(i.currency, [...(byCurrency.get(i.currency) ?? []), i]);
  return [...byCurrency.entries()].map(([currency, list]) => {
    const missing = list.filter((i) => i.amount === null);
    const conflict = list.some((i) => i.state === 'conflict');
    const asOfs = list
      .map((i) => i.asOf)
      .filter((d): d is string => d !== null)
      .sort();
    const ages = list.map((i) => i.ageDays).filter((d): d is number => d !== null);
    return {
      class: cls,
      source: 'aggregate',
      refId: null,
      name,
      currency,
      amountMinor: missing.length ? null : num(list.reduce((s, i) => s + (i.amount ?? 0n), 0n)),
      asOf: asOfs[0] ?? null,
      ageDays: ages.length ? Math.max(...ages) : null,
      state: conflict ? 'conflict' : missing.length ? 'missing' : 'ok',
      stale: list.some((i) => i.stale),
      verification: list.every((i) => i.verification === 'verified') ? 'verified' : 'unverified',
      sourceRef: null,
      itemCount: list.length,
    };
  });
}

function itemView(i: Item): ItemView {
  return {
    class: i.class,
    source: i.source,
    refId: i.refId,
    name: i.name,
    currency: i.currency,
    amountMinor: num(i.amount),
    asOf: i.asOf,
    ageDays: i.ageDays,
    state: i.state,
    stale: i.stale,
    verification: i.verification,
    sourceRef: i.sourceRef,
    itemCount: 1,
    ...(i.laterPayments
      ? {
          laterPayments: {
            count: i.laterPayments.count,
            documentedPrincipalMinor: num(i.laterPayments.documentedPrincipal)!,
            undocumentedSplit: i.laterPayments.undocumentedSplit,
          },
        }
      : {}),
  };
}

export type NetWorthView = ReturnType<typeof netWorthView>;

/** Výstup pro čtenáře: bankovní detail jen s transactions:read, investiční jen s investments:read. */
export function netWorthView(scope: TenantScope, nw: NetWorth) {
  const bank = scope.can('transactions', 'read');
  const invest = scope.can('investments', 'read');
  const items: ItemView[] = [
    ...(bank
      ? nw.items.filter((i) => i.class === 'bank').map(itemView)
      : aggregate(nw.items, 'bank', 'Bankovní účty (souhrn)')),
    ...(invest
      ? nw.items.filter((i) => i.class === 'investment').map(itemView)
      : aggregate(nw.items, 'investment', 'Investice (souhrn)')),
    ...nw.items.filter((i) => i.class !== 'bank' && i.class !== 'investment').map(itemView),
  ];
  return {
    date: nw.date,
    units: 'minor_units',
    complete: nw.complete,
    missingItems: nw.missing,
    conflictItems: nw.conflicts,
    staleItems: nw.stale,
    byCurrency: nw.currencies.map((t) => ({
      currency: t.currency,
      assetsMinor: num(t.assets),
      liabilitiesMinor: num(t.liabilities),
      netMinor: num(t.net),
      complete: t.complete,
    })),
    czk: {
      assetsMinor: num(nw.czk.assets),
      liabilitiesMinor: num(nw.czk.liabilities),
      netMinor: num(nw.czk.net),
      complete: nw.czk.complete,
      knownSubtotal: !nw.czk.complete,
      rates: nw.czk.rates,
      missingRates: nw.czk.missingRates,
    },
    items,
    excluded: nw.excluded
      .filter((e) => (e.class === 'bank' ? bank : e.class === 'investment' ? invest : true))
      .map((e) => ({ ...e, reasonText: EXCLUSION_TEXT[e.reason] })),
    envelopesCounted: false,
  };
}

export async function netWorthOn(scope: TenantScope, date: string) {
  const data = await loadNetWorthData(scope, [date]);
  return { data, view: netWorthView(scope, netWorthAt(data, date)) };
}

export async function netWorthSeries(scope: TenantScope, today: string, months: number) {
  const dates = seriesDates(today, months);
  const data = await loadNetWorthData(scope, dates);
  return dates.map((date) => {
    const nw = netWorthAt(data, date);
    return {
      date,
      complete: nw.complete,
      missingItems: nw.missing,
      conflictItems: nw.conflicts,
      byCurrency: nw.currencies.map((t) => ({
        currency: t.currency,
        netMinor: num(t.net),
        complete: t.complete,
      })),
      czkNetMinor: num(nw.czk.net),
      czkComplete: nw.czk.complete,
    };
  });
}

export type LoanDetail = ReturnType<typeof loanDetailView>;

/** Detail úvěru: doložené údaje, platby, kalendář a refinanční podklad (bez právních či daňových závěrů). */
export function loanDetailView(
  scope: TenantScope,
  data: NetWorthData,
  loanId: string,
  today: string,
) {
  const loan = data.loans.find((l) => l.id === loanId);
  if (!loan) return null;
  const bank = scope.can('transactions', 'read');
  const docs = scope.can('documents', 'read');
  const doc = (id: string | null) =>
    id && docs ? { documentId: id, documentName: data.names.documents.get(id) ?? null } : {};
  const balances = data.balances.filter((b) => b.loan_id === loanId);
  const ownRates = data.loanRates.filter((r) => r.loan_id === loanId);
  const payments = data.payments.filter((p) => p.loan_id === loanId);
  const schedule = loanSchedule(loan, balances, ownRates, payments, today);
  const latestBalance = [...balances]
    .filter((b) => b.as_of <= today)
    .sort((a, b) => b.as_of.localeCompare(a.as_of))[0];
  const current = rateOn(ownRates, today);
  const yearAgo = addDays(today, -365);
  const lastYear = payments.filter((p) => p.paid_on > yearAgo && p.paid_on <= today);
  const split = lastYear.filter((p) => p.principal !== null);
  const share =
    loan.rental_property_id && loan.rental_share_numerator && loan.rental_share_denominator
      ? {
          propertyId: bank ? loan.rental_property_id : null,
          propertyName: bank ? (data.names.properties.get(loan.rental_property_id) ?? null) : null,
          numerator: loan.rental_share_numerator,
          denominator: loan.rental_share_denominator,
          evidence: loan.rental_share_evidence,
          principalPartMinor: latestBalance
            ? splitShare(
                latestBalance.principal,
                loan.rental_share_numerator,
                loan.rental_share_denominator,
              ).part
            : null,
        }
      : null;
  return {
    loan: {
      id: loan.id,
      name: loan.name,
      direction: loan.direction,
      counterparty: loan.counterparty,
      currency: loan.currency,
      personId: loan.person_id,
      personName: loan.person_id ? (data.names.persons.get(loan.person_id) ?? null) : null,
      accountId: bank ? loan.account_id : null,
      accountLinked: loan.account_id !== null,
      productId: scope.can('investments', 'read') ? loan.product_id : null,
      productLinked: loan.product_id !== null,
      openedOn: loan.opened_on,
      maturityOn: loan.maturity_on,
      fixationEndOn: loan.fixation_end_on,
      originalPrincipalMinor: loan.original_principal,
      installmentMinor: loan.installment_amount,
      installmentDay: loan.installment_day,
      installmentSource: loan.installment_source,
      note: loan.note,
      closedOn: loan.closed_on,
    },
    balances: balances.map((b) => ({
      id: b.id,
      asOf: b.as_of,
      principalMinor: b.principal,
      sourceRef: b.source_ref,
      sourceDate: b.source_date,
      verification: b.verification,
      ...doc(b.document_id),
    })),
    rates: ownRates.map((r) => ({
      id: r.id,
      validFrom: r.valid_from,
      validTo: r.valid_to,
      ratePercent: r.rate,
      sourceRef: r.source_ref,
      ...doc(r.document_id),
    })),
    payments: payments.map((p) => ({
      id: p.id,
      kind: p.kind,
      paidOn: p.paid_on,
      amountMinor: p.amount,
      bankLinked: p.transaction_id !== null,
      ...(bank ? { transactionId: p.transaction_id, accountId: p.account_id } : {}),
      sourceRef: p.source_ref,
      split:
        p.principal === null
          ? null
          : {
              principalMinor: p.principal,
              interestMinor: p.interest,
              feesMinor: p.fees,
              sourceRef: p.split_source_ref,
            },
      reducesPrincipalMinor: p.principal,
      ...doc(p.document_id),
    })),
    schedule: scheduleView(schedule),
    refinancing: {
      remainingPrincipalMinor: latestBalance?.principal ?? null,
      principalAsOf: latestBalance?.as_of ?? null,
      principalAgeDays: latestBalance ? dayDiff(latestBalance.as_of, today) : null,
      principalVerification: latestBalance?.verification ?? null,
      currentRatePercent: current?.rate ?? null,
      currentRateValidFrom: current?.valid_from ?? null,
      currentRateValidTo: current?.valid_to ?? null,
      fixationEndOn: loan.fixation_end_on,
      daysToFixationEnd: loan.fixation_end_on ? dayDiff(today, loan.fixation_end_on) : null,
      maturityOn: loan.maturity_on,
      paymentsLast12Months: {
        count: lastYear.length,
        totalMinor: lastYear.reduce((s, p) => s + p.amount, 0),
        withDocumentedSplit: split.length,
        principalMinor: split.reduce((s, p) => s + p.principal!, 0),
        interestMinor: split.reduce((s, p) => s + p.interest!, 0),
        feesMinor: split.reduce((s, p) => s + p.fees!, 0),
      },
      rentalShare: share,
      note: 'Podklad pro jednání o refinancování: jen doložené údaje, bez právních či daňových závěrů a bez doporučení.',
    },
  };
}

export function scheduleView(s: Schedule) {
  return {
    computed: true,
    verified: false,
    createsTransactions: false,
    anchor: s.anchor ? { asOf: s.anchor.asOf, principalMinor: num(s.anchor.principal) } : null,
    stop: s.stop,
    stoppedAt: s.stoppedAt,
    balloonMinor: num(s.balloon),
    ignoredExtrasWithoutSplit: s.ignoredExtras,
    assumptions: s.assumptions,
    rows: s.rows.map((r) => ({
      due: r.due,
      ratePercent: r.rate,
      paymentMinor: num(r.payment),
      interestMinor: num(r.interest),
      principalMinor: num(r.principal),
      extraPrincipalMinor: num(r.extraPrincipal),
      remainingMinor: num(r.remaining),
      status: r.status,
      paidAmountMinor: num(r.paidAmount),
      last: r.last,
    })),
  };
}

/** Úvěry s výslovným podílem a majetek navázané na pronajímanou nemovitost z Rozpočtu (RFIN-27). */
export async function propertyLinks(scope: TenantScope, propertyId: string, today: string) {
  scope.require('networth', 'read');
  const [loans, assets] = await scope.batch([
    scope.prepare(
      `SELECT l.id, l.name, l.currency, l.rental_share_numerator AS n, l.rental_share_denominator AS d,
         l.rental_share_evidence AS evidence, b.principal, b.as_of
       FROM loans l LEFT JOIN loan_balances b ON b.tenant_id = l.tenant_id AND b.id = (
         SELECT b2.id FROM loan_balances b2 WHERE b2.tenant_id = ?1 AND b2.loan_id = l.id AND b2.as_of <= ?3
         ORDER BY b2.as_of DESC LIMIT 1)
       WHERE l.tenant_id = ?1 AND l.rental_property_id = ?2 ORDER BY l.name, l.id`,
      propertyId,
      today,
    ),
    scope.prepare(
      `SELECT a.id, a.name, a.currency, v.value, v.as_of FROM networth_assets a
       LEFT JOIN networth_asset_values v ON v.tenant_id = a.tenant_id AND v.id = (
         SELECT v2.id FROM networth_asset_values v2 WHERE v2.tenant_id = ?1 AND v2.asset_id = a.id AND v2.as_of <= ?3
         ORDER BY v2.as_of DESC LIMIT 1)
       WHERE a.tenant_id = ?1 AND a.rental_property_id = ?2 ORDER BY a.name, a.id`,
      propertyId,
      today,
    ),
  ]);
  type LoanLink = {
    id: string;
    name: string;
    currency: string;
    n: number;
    d: number;
    evidence: string;
    principal: number | null;
    as_of: string | null;
  };
  return {
    loans: (loans!.results as LoanLink[]).map((l) => ({
      ...l,
      part: l.principal === null ? null : splitShare(safeMinor(l.principal), l.n, l.d).part,
    })),
    assets: assets!.results as {
      id: string;
      name: string;
      currency: string;
      value: number | null;
      as_of: string | null;
    }[],
  };
}
