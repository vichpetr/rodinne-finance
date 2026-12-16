import { Where } from '../listing';
import type { Row } from '../changes';
import type { TenantScope } from '../tenancy';
import { ToolError } from '../mcp/tools';
import { calendarDate, minor, paged, pagination, period } from '../mcp/read-common';
import { exactSum } from './domain';
import { FEE_TYPES, type CHARGE_METHODS, type COST_SOURCE_KINDS } from './schema';
import type { ReadInvestmentInput as ListInput } from './read';

export type FeeType = (typeof FEE_TYPES)[number];
export type CostFeeType = FeeType | 'total';
export type ChargeMethod = (typeof CHARGE_METHODS)[number];
export type SourceKind = (typeof COST_SOURCE_KINDS)[number];

/** Pořadí přednosti zdrojů: výpis a konkrétní smlouva mají přednost před KID a obecným sazebníkem. */
export const SOURCE_PRECEDENCE: Record<SourceKind, number> = {
  statement: 0,
  contract: 1,
  kid: 2,
  price_list: 3,
  other: 4,
};

type Decimal = { n: bigint; scale: number };
function parseDecimal(text: string): Decimal {
  if (!/^\d+(\.\d+)?$/.test(text)) throw new ToolError('Neplatný desetinný text.');
  const [int, frac = ''] = text.split('.') as [string, string?];
  return { n: BigInt(int + frac), scale: frac.length };
}
function formatDecimal({ n, scale }: Decimal): string {
  const digits = n.toString().padStart(scale + 1, '0');
  const int = digits.slice(0, digits.length - scale);
  const frac = digits.slice(digits.length - scale).replace(/0+$/, '');
  return frac ? `${BigInt(int)}.${frac}` : String(BigInt(int));
}
export function compareDecimal(a: string, b: string): number {
  const x = parseDecimal(a),
    y = parseDecimal(b);
  const l = x.n * 10n ** BigInt(y.scale),
    r = y.n * 10n ** BigInt(x.scale);
  return l < r ? -1 : l > r ? 1 : 0;
}
export const canonicalDecimal = (text: string) => formatDecimal(parseDecimal(text));
/** Přesná sazba po slevě: percent × (100 − sleva) / 100, bez zaokrouhlení. */
export function discountedPercent(percent: string, discount: string | null): string {
  if (discount === null) return canonicalDecimal(percent);
  const p = parseDecimal(percent),
    d = parseDecimal(discount);
  return formatDecimal({
    n: p.n * (100n * 10n ** BigInt(d.scale) - d.n),
    scale: p.scale + d.scale + 2,
  });
}
/** Pevná částka po slevě, jen když vyjde přesně v celých nejmenších jednotkách; jinak null. */
export function discountedAmount(amount: number, discount: string | null): number | null {
  if (discount === null) return amount;
  const d = parseDecimal(discount);
  const num = BigInt(amount) * (100n * 10n ** BigInt(d.scale) - d.n),
    den = 100n * 10n ** BigInt(d.scale);
  return num % den === 0n ? Number(num / den) : null;
}

const DAY = 86400000;
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY;
const fromDayNumber = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);
export const addDays = (date: string, days: number) => fromDayNumber(dayNumber(date) + days);

export type FeeRate = {
  id: string;
  feeType: FeeType;
  valueState: 'known' | 'unknown';
  percent: string | null;
  amountMinor: number | null;
  currency: string | null;
  calculationBase: string | null;
  frequency: string | null;
  chargeMethod: ChargeMethod | null;
  discountPercent: string | null;
  validFrom: string;
  validTo: string | null;
  foundOn: string;
  sourceKind: SourceKind;
  isin: string | null;
  shareClass: string | null;
  verification: string;
  reviewNote: string | null;
};
export type RateSelection =
  | { state: 'none' }
  | { state: 'conflict'; candidates: string[] }
  | {
      state: 'known' | 'unknown';
      rate: FeeRate;
      basis: 'percent' | 'fixed' | null;
      effectivePercent: string | null;
      effectiveAmountMinor: number | null;
      /** Platné sazby nižší přednosti (např. sazebník vedle výpisu), které se nepoužijí. */
      overridden: string[];
    };
const valueSignature = (r: FeeRate) =>
  JSON.stringify([
    r.valueState,
    r.percent === null ? null : canonicalDecimal(r.percent),
    r.amountMinor,
    r.currency,
    r.discountPercent === null ? null : canonicalDecimal(r.discountPercent),
    r.calculationBase,
    r.frequency,
    r.chargeMethod,
  ]);
/**
 * Sazba platná ke dni: nejvyšší přednost zdroje, v ní nejpozdější valid_from (změna sazby je nový řádek),
 * pak nejpozději nalezená. Dvě různé hodnoty se stejnou předností a valid_from jsou rozpor. Neznámá sazba
 * zůstává neznámá i tehdy, když nižší zdroj hodnotu má; nikdy se nenahradí nulou.
 */
export function selectRate(rates: FeeRate[], feeType: FeeType, date: string): RateSelection {
  const valid = rates
    .filter(
      (r) =>
        r.feeType === feeType &&
        r.reviewNote === null &&
        r.validFrom <= date &&
        (r.validTo === null || r.validTo >= date),
    )
    .sort(
      (a, b) =>
        SOURCE_PRECEDENCE[a.sourceKind] - SOURCE_PRECEDENCE[b.sourceKind] ||
        b.validFrom.localeCompare(a.validFrom) ||
        b.foundOn.localeCompare(a.foundOn) ||
        a.id.localeCompare(b.id),
    );
  const top = valid[0];
  if (!top) return { state: 'none' };
  const peers = valid.filter(
    (r) => r.sourceKind === top.sourceKind && r.validFrom === top.validFrom,
  );
  if (new Set(peers.map(valueSignature)).size > 1)
    return { state: 'conflict', candidates: peers.map((r) => r.id) };
  const overridden = valid
    .filter((r) => SOURCE_PRECEDENCE[r.sourceKind] > SOURCE_PRECEDENCE[top.sourceKind])
    .map((r) => r.id);
  if (top.valueState === 'unknown')
    return {
      state: 'unknown',
      rate: top,
      basis: null,
      effectivePercent: null,
      effectiveAmountMinor: null,
      overridden,
    };
  return {
    state: 'known',
    rate: top,
    basis: top.percent !== null ? 'percent' : 'fixed',
    effectivePercent:
      top.percent !== null ? discountedPercent(top.percent, top.discountPercent) : null,
    effectiveAmountMinor:
      top.amountMinor !== null ? discountedAmount(top.amountMinor, top.discountPercent) : null,
    overridden,
  };
}
/** Úseky období se stejnou použitou sazbou; změna sazby uvnitř období období rozdělí. */
export function rateSegments(rates: FeeRate[], feeType: FeeType, from: string, to: string) {
  const relevant = rates.filter((r) => r.feeType === feeType);
  const bounds = new Set([from]);
  for (const r of relevant) {
    if (r.validFrom > from && r.validFrom <= to) bounds.add(r.validFrom);
    if (r.validTo !== null && r.validTo >= from && r.validTo < to)
      bounds.add(addDays(r.validTo, 1));
  }
  const starts = [...bounds].sort();
  const out: { from: string; to: string; selection: RateSelection }[] = [];
  starts.forEach((start, i) => {
    const end = i + 1 < starts.length ? addDays(starts[i + 1]!, -1) : to;
    const selection = selectRate(relevant, feeType, start);
    const key = (s: RateSelection) =>
      s.state === 'none'
        ? 'none'
        : s.state === 'conflict'
          ? `c:${s.candidates.join(',')}`
          : `${s.state}:${s.rate.id}`;
    const last = out.at(-1);
    if (last && key(last.selection) === key(selection)) last.to = end;
    else out.push({ from: start, to: end, selection });
  });
  return out;
}

export type CostRecord = {
  id: string;
  /** record = výslovný záznam, valuation = souhrn `valuations.costs` účetního snímku z výpisu. */
  origin: 'record' | 'valuation';
  feeType: CostFeeType;
  granularity: 'item' | 'summary';
  certainty: 'actual' | 'estimate' | 'unknown';
  amountMinor: number | null;
  percent: string | null;
  currency: string;
  chargeMethod: ChargeMethod | null;
  periodFrom: string;
  periodTo: string;
  sourceKind: SourceKind;
  verification: string;
  reviewNote: string | null;
  valuationId: string | null;
  flowId: string | null;
  /** Odvozený souhrn účtu, který nejde přiřadit produktu (víc produktů na účtu) nebo nemá období výpisu. */
  excludedReason?: 'account_level' | 'period_unknown' | undefined;
};
export type CostStatus =
  | 'counted'
  | 'within_summary'
  | 'conflict'
  | 'superseded_by_actual'
  | 'replaced_by_record'
  | 'needs_review'
  | 'excluded'
  | 'unknown'
  | 'partial_period';
export type ResolvedCost = CostRecord & {
  status: CostStatus;
  parentId: string | null;
  conflictWith: string[];
  detailExceedsSummary: boolean;
};

const covers = (outer: CostRecord, inner: CostRecord) =>
  outer.feeType === inner.feeType ||
  (outer.feeType === 'total' && inner.feeType !== 'tax' && inner.feeType !== 'total');
const typesOverlap = (a: CostRecord, b: CostRecord) => covers(a, b) || covers(b, a);
const contains = (a: { periodFrom: string; periodTo: string }, b: CostRecord) =>
  a.periodFrom <= b.periodFrom && b.periodTo <= a.periodTo;
const overlaps = (a: CostRecord, b: CostRecord) =>
  a.periodFrom <= b.periodTo && b.periodFrom <= a.periodTo;
const sameValue = (a: CostRecord, b: CostRecord) =>
  a.amountMinor === b.amountMinor &&
  (a.chargeMethod === null || b.chargeMethod === null || a.chargeMethod === b.chargeMethod) &&
  (a.percent === null ? null : canonicalDecimal(a.percent)) ===
    (b.percent === null ? null : canonicalDecimal(b.percent));

/**
 * Pravidlo proti dvojímu započtení (jedna měna, stejná jistota): souhrn za období je autoritativní pro typy,
 * které pokrývá (`total` = vše kromě daní). Položky a menší souhrny uvnitř jeho období jsou jen rozpis
 * (`within_summary`, `parentId` = nejbližší obsahující souhrn) a nepřičítají se. Každá dvojice souhrnů, které se
 * překrývají, aniž by jeden obsahoval druhý (nebo stejné souhrny s odlišnou částkou či uvedeným způsobem úhrady), je rozpor: oba nevstupují
 * do součtů ani pokrytí. Rozpis vyšší než jeho přímý souhrn je označen.
 */
function resolve(records: ResolvedCost[]): void {
  const summaries = records
    .filter((r) => r.granularity === 'summary')
    .sort(
      (a, b) =>
        dayNumber(b.periodTo) -
          dayNumber(b.periodFrom) -
          (dayNumber(a.periodTo) - dayNumber(a.periodFrom)) ||
        Number(b.feeType === 'total') - Number(a.feeType === 'total') ||
        SOURCE_PRECEDENCE[a.sourceKind] - SOURCE_PRECEDENCE[b.sourceKind] ||
        Number(b.origin === 'record') - Number(a.origin === 'record') ||
        a.id.localeCompare(b.id),
    );
  const related = (a: CostRecord, b: CostRecord) =>
    a.currency === b.currency && typesOverlap(a, b) && overlaps(a, b);
  const nests = (outer: CostRecord, inner: CostRecord) =>
    outer.currency === inner.currency &&
    covers(outer, inner) &&
    contains(outer, inner) &&
    !(
      outer.feeType === inner.feeType &&
      outer.periodFrom === inner.periodFrom &&
      outer.periodTo === inner.periodTo &&
      !sameValue(outer, inner)
    );
  summaries.forEach((a, i) => {
    for (const b of summaries.slice(i + 1))
      if (related(a, b) && !nests(a, b) && !nests(b, a)) {
        a.status = b.status = 'conflict';
        a.conflictWith.push(b.id);
        b.conflictWith.push(a.id);
      }
  });
  // Obsahující souhrny téže měny bez rozporu tvoří řetěz (jinak by byly v rozporu), v pořadí od nejširšího.
  const valid = summaries.filter((s) => s.status !== 'conflict');
  valid.forEach((s, i) => {
    const parent = valid
      .slice(0, i)
      .filter((c) => nests(c, s))
      .at(-1);
    if (parent) {
      s.status = 'within_summary';
      s.parentId = parent.id;
    }
  });
  for (const item of records.filter((r) => r.granularity === 'item')) {
    const touching = valid.filter((a) => related(a, item));
    if (!touching.length) continue;
    if (touching.every((a) => covers(a, item) && contains(a, item))) {
      item.status = 'within_summary';
      item.parentId = touching.at(-1)!.id;
    } else {
      item.status = 'conflict';
      item.conflictWith.push(...touching.map((a) => a.id));
    }
  }
  for (const s of valid) {
    if (s.amountMinor === null) continue;
    const detail = records
      .filter((r) => r.parentId === s.id && r.amountMinor !== null)
      .map((r) => r.amountMinor!);
    if (detail.length && exactSum(detail) > s.amountMinor) s.detailExceedsSummary = true;
  }
}

type Totals = {
  currency: string;
  totalExTaxMinor: number;
  taxMinor: number;
  byType: Record<string, number>;
  /** Náklad stržený v portfoliu nebo zahrnutý v ceně (TER/OCF v NAV) už je v hodnotě; znovu se neodečítá. */
  alreadyInValueMinor: number;
  deductedInPortfolioMinor: number;
  includedInPriceMinor: number;
  /** Placeno mimo produkt: hodnota ho neobsahuje. */
  paidOutsideMinor: number;
  chargeMethodUnknownMinor: number;
  countedRecords: number;
  /** Započtené záznamy jen v procentech bez částky: součet částek je pak neúplný. */
  percentOnlyRecords: number;
  amountsComplete: boolean;
};
function totals(records: ResolvedCost[], conflictCurrencies: Set<string>): Totals[] {
  const byCurrency = new Map<string, ResolvedCost[]>();
  for (const r of records.filter((r) => r.status === 'counted'))
    byCurrency.set(r.currency, [...(byCurrency.get(r.currency) ?? []), r]);
  return [...byCurrency.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, rows]) => {
      const withAmount = rows.filter((r) => r.amountMinor !== null);
      const sum = (pick: (r: ResolvedCost) => boolean) =>
        exactSum(withAmount.filter(pick).map((r) => r.amountMinor!));
      const byType: Record<string, number> = {};
      for (const type of new Set(withAmount.map((r) => r.feeType)))
        byType[type] = sum((r) => r.feeType === type);
      const nonTax = (r: ResolvedCost) => r.feeType !== 'tax';
      const deducted = sum((r) => nonTax(r) && r.chargeMethod === 'deducted_in_portfolio'),
        included = sum((r) => nonTax(r) && r.chargeMethod === 'included_in_price');
      const percentOnly = rows.length - withAmount.length;
      return {
        currency,
        totalExTaxMinor: sum(nonTax),
        taxMinor: sum((r) => r.feeType === 'tax'),
        byType,
        alreadyInValueMinor: exactSum([deducted, included]),
        deductedInPortfolioMinor: deducted,
        includedInPriceMinor: included,
        paidOutsideMinor: sum((r) => nonTax(r) && r.chargeMethod === 'paid_outside'),
        chargeMethodUnknownMinor: sum((r) => nonTax(r) && r.chargeMethod === null),
        countedRecords: rows.length,
        percentOnlyRecords: percentOnly,
        amountsComplete: percentOnly === 0 && !conflictCurrencies.has(currency),
      };
    });
}

/**
 * Souhrn nákladů produktu za období [from, to]. Skutečné náklady, odhady a pokrytí jsou oddělené; neznámé
 * položky se nikdy nepočítají jako nula. Záznam, jehož období leží jen zčásti v okně, se nepoměruje a do
 * součtu nevstupuje (`partial_period`). Odhad, jehož období se překrývá se skutečným nákladem stejného typu
 * (nebo souhrnem `total`, který jeho typ pokrývá) ve stejné měně a který sám vstupuje do výpočtu, je nahrazený (`superseded_by_actual`), ale zůstává v historii.
 */
export function summarizeCosts(input: CostRecord[], from: string, to: string) {
  period(from, to);
  const window = { periodFrom: from, periodTo: to };
  const records: ResolvedCost[] = input
    .filter((r) => r.periodFrom <= to && r.periodTo >= from)
    .map((r) => ({
      ...r,
      status: 'counted' as CostStatus,
      parentId: null,
      conflictWith: [],
      detailExceedsSummary: false,
    }));
  for (const r of records) {
    if (!contains(window, r)) r.status = 'partial_period';
    else if (r.reviewNote !== null) r.status = 'needs_review';
    else if (r.excludedReason) r.status = 'excluded';
    else if (r.certainty === 'unknown') r.status = 'unknown';
  }
  // Souhrn snímku nahradí jen výslovný celkový souhrn téhož období, který sám vstupuje do výpočtu.
  for (const derived of records.filter((r) => r.origin === 'valuation' && r.status === 'counted')) {
    const replacement = records.find(
      (r) =>
        r.origin === 'record' &&
        r.status === 'counted' &&
        r.certainty === 'actual' &&
        r.valuationId === derived.valuationId &&
        r.feeType === 'total' &&
        r.granularity === 'summary' &&
        r.currency === derived.currency &&
        r.periodFrom === derived.periodFrom &&
        r.periodTo === derived.periodTo,
    );
    if (replacement) {
      derived.status = 'replaced_by_record';
      derived.parentId = replacement.id;
    }
  }
  const open = (certainty: CostRecord['certainty']) =>
    records.filter((r) => r.status === 'counted' && r.certainty === certainty);
  resolve(open('actual'));
  const actualEvidence = records.filter(
    (r) => r.certainty === 'actual' && ['counted', 'within_summary'].includes(r.status),
  );
  for (const e of open('estimate')) {
    const actual = actualEvidence.find(
      (a) => a.currency === e.currency && covers(a, e) && overlaps(a, e),
    );
    if (actual) {
      e.status = 'superseded_by_actual';
      e.parentId = actual.id;
    }
  }
  resolve(open('estimate'));

  const actual = records.filter((r) => r.certainty === 'actual');
  const estimates = records.filter((r) => r.certainty === 'estimate');
  const conflictCurrencies = (rows: ResolvedCost[]) =>
    new Set(
      rows.filter((r) => r.status === 'conflict' || r.detailExceedsSummary).map((r) => r.currency),
    );
  const coverageDays = new Set<number>();
  for (const r of actual)
    if (r.feeType !== 'tax' && ['counted', 'within_summary'].includes(r.status))
      for (let d = dayNumber(r.periodFrom); d <= dayNumber(r.periodTo); d++) coverageDays.add(d);
  const periodDays = dayNumber(to) - dayNumber(from) + 1;
  const conflicts = records.filter((r) => r.status === 'conflict' || r.detailExceedsSummary);
  const coverage = !coverageDays.size
    ? 'none'
    : coverageDays.size >= periodDays
      ? 'full'
      : 'partial';
  return {
    from,
    to,
    actual: totals(actual, conflictCurrencies(actual)),
    estimates: totals(estimates, conflictCurrencies(estimates)),
    coverage: {
      state: conflicts.length ? 'conflict' : coverage,
      actualCoverage: coverage,
      coveredDays: coverageDays.size,
      periodDays,
      hasConflict: conflicts.length > 0,
      hasUnknown: records.some((r) => r.status === 'unknown'),
      needsReview: records.some((r) => r.status === 'needs_review' || r.status === 'conflict'),
      historyCompletenessVerified: false,
    },
    unknown: records.filter((r) => r.status === 'unknown'),
    conflicts,
    records,
  };
}

const rateFromRow = (r: Row): FeeRate => ({
  id: String(r.id),
  feeType: r.fee_type as FeeType,
  valueState: r.value_state as 'known' | 'unknown',
  percent: (r.percent as string | null) ?? null,
  amountMinor: minor((r.amount as number | null) ?? null),
  currency: (r.currency as string | null) ?? null,
  calculationBase: (r.calculation_base as string | null) ?? null,
  frequency: (r.frequency as string | null) ?? null,
  chargeMethod: (r.charge_method as ChargeMethod | null) ?? null,
  discountPercent: (r.discount_percent as string | null) ?? null,
  validFrom: String(r.valid_from),
  validTo: (r.valid_to as string | null) ?? null,
  foundOn: String(r.found_on),
  sourceKind: r.source_kind as SourceKind,
  isin: (r.isin as string | null) ?? null,
  shareClass: (r.share_class as string | null) ?? null,
  verification: String(r.verification),
  reviewNote: (r.review_note as string | null) ?? null,
});
const costFromRow = (r: Row): CostRecord => ({
  id: String(r.id),
  origin: 'record',
  feeType: r.fee_type as CostFeeType,
  granularity: r.granularity as 'item' | 'summary',
  certainty: r.certainty as CostRecord['certainty'],
  amountMinor: minor((r.amount as number | null) ?? null),
  percent: (r.percent as string | null) ?? null,
  currency: String(r.currency),
  chargeMethod: (r.charge_method as ChargeMethod | null) ?? null,
  periodFrom: String(r.period_from),
  periodTo: String(r.period_to),
  sourceKind: r.source_kind as SourceKind,
  verification: String(r.verification),
  reviewNote: (r.review_note as string | null) ?? null,
  valuationId: (r.valuation_id as string | null) ?? null,
  flowId: (r.flow_id as string | null) ?? null,
});

const ROW_LIMIT = 500;
function publicRow(row: Row): Row {
  const r = { ...row };
  delete r.tenant_id;
  delete r.source_key;
  return r;
}
export type CostProduct = { id: string; currency: string; account_id: string | null };
/** Tři dotazy nákladové evidence produktu za období; RFIN-31 je dávkuje pro více produktů najednou. */
export function costStatements(scope: TenantScope, product: CostProduct, from: string, to: string) {
  return [
    scope.prepare(
      `SELECT * FROM investment_fee_rates WHERE tenant_id=?1 AND product_id=?2 AND valid_from<=?4 AND (valid_to IS NULL OR valid_to>=?3) ORDER BY valid_from,id LIMIT ${ROW_LIMIT + 1}`,
      product.id,
      from,
      to,
    ),
    scope.prepare(
      `SELECT * FROM investment_costs WHERE tenant_id=?1 AND product_id=?2 AND period_from<=?4 AND period_to>=?3 ORDER BY period_to,id LIMIT ${ROW_LIMIT + 1}`,
      product.id,
      from,
      to,
    ),
    scope.prepare(
      `SELECT v.id,v.as_of,v.currency,v.costs,s.period_from,s.period_to,
        (SELECT count(*) FROM investment_products p WHERE p.tenant_id=v.tenant_id AND p.account_id=v.account_id) AS products_on_account
       FROM valuations v LEFT JOIN statements s ON s.tenant_id=v.tenant_id AND s.id=v.statement_id
       WHERE v.tenant_id=?1 AND v.account_id=?2 AND v.product_id IS NULL AND v.costs IS NOT NULL
         AND coalesce(s.period_from,v.as_of)<=?4 AND coalesce(s.period_to,v.as_of)>=?3
       ORDER BY v.as_of,v.id LIMIT ${ROW_LIMIT + 1}`,
      product.account_id,
      from,
      to,
    ),
  ];
}
/** Sazby a nákladové záznamy (včetně odvozených souhrnů `valuations.costs`) z výsledků `costStatements`. */
export function costInputs(results: D1Result[]): { feeRates: FeeRate[]; records: CostRecord[] } {
  const [rates, costs, valuations] = results;
  if ([rates, costs, valuations].some((r) => r!.results.length > ROW_LIMIT))
    throw new ToolError('Příliš mnoho nákladových záznamů v období. Zužte období.');
  const derived: CostRecord[] = (valuations!.results as Row[]).map((v) => {
    const from = (v.period_from as string | null) ?? null,
      to = (v.period_to as string | null) ?? null;
    const known = from !== null && to !== null && calendarDate(from) && calendarDate(to);
    return {
      id: `valuation:${String(v.id)}`,
      origin: 'valuation',
      feeType: 'total',
      granularity: 'summary',
      certainty: 'actual',
      amountMinor: minor(v.costs as number),
      percent: null,
      currency: String(v.currency),
      chargeMethod: null,
      periodFrom: known ? from! : String(v.as_of),
      periodTo: known ? to! : String(v.as_of),
      sourceKind: 'statement',
      verification: 'unverified',
      reviewNote: null,
      valuationId: String(v.id),
      flowId: null,
      excludedReason: !known
        ? 'period_unknown'
        : Number(v.products_on_account) > 1
          ? 'account_level'
          : undefined,
    } satisfies CostRecord;
  });
  return {
    feeRates: (rates!.results as Row[]).map(rateFromRow),
    records: [...(costs!.results as Row[]).map(costFromRow), ...derived],
  };
}
/** Náklady a sazby jednoho produktu za období pro RFIN-31 a přehled; čte jen investiční evidenci. */
export async function productCosts(
  scope: TenantScope,
  args: { productId: string; from: string; to: string },
) {
  scope.require('investments', 'read');
  period(args.from, args.to);
  if (dayNumber(args.to) - dayNumber(args.from) > 3700)
    throw new ToolError('Období nákladů je nejvýš 3700 dní. Zužte období.');
  const product = await scope
    .prepare(
      'SELECT id,name,currency,account_id,isin FROM investment_products WHERE tenant_id=?1 AND id=?2',
      args.productId,
    )
    .first<CostProduct & { name: string }>();
  if (!product) throw new ToolError('Produkt nebyl nalezen.');
  const { feeRates, records } = costInputs(
    await scope.batch(costStatements(scope, product, args.from, args.to)),
  );
  const summary = summarizeCosts(records, args.from, args.to);
  const describe = (s: RateSelection) =>
    s.state === 'none'
      ? { state: 'none', note: 'Sazba není doložená; neznamená nulu.' }
      : s.state === 'conflict'
        ? { state: 'conflict', candidates: s.candidates }
        : {
            state: s.state,
            rateId: s.rate.id,
            basis: s.basis,
            percent: s.rate.percent,
            amountMinor: s.rate.amountMinor,
            currency: s.rate.currency,
            discountPercent: s.rate.discountPercent,
            effectivePercent: s.effectivePercent,
            effectiveAmountMinor: s.effectiveAmountMinor,
            calculationBase: s.rate.calculationBase,
            frequency: s.rate.frequency,
            chargeMethod: s.rate.chargeMethod,
            sourceKind: s.rate.sourceKind,
            validFrom: s.rate.validFrom,
            validTo: s.rate.validTo,
            isin: s.rate.isin,
            shareClass: s.rate.shareClass,
            verification: s.rate.verification,
            overriddenLowerPrecedence: s.overridden,
          };
  return {
    productId: product.id,
    productName: product.name,
    productCurrency: product.currency,
    ...summary,
    rates: FEE_TYPES.map((feeType) => ({
      feeType,
      segments: rateSegments(feeRates, feeType, args.from, args.to).map((seg) => ({
        from: seg.from,
        to: seg.to,
        ...describe(seg.selection),
      })),
    })).filter((r) => r.segments.some((s) => s.state !== 'none')),
    ratesNeedingReview: feeRates.filter((r) => r.reviewNote !== null).map((r) => r.id),
    sourcePrecedence: ['statement', 'contract', 'kid', 'price_list', 'other'],
    unknownIsNotZero: true,
    isReturn: false,
  };
}

export async function listCosts(scope: TenantScope, args: ListInput = {}) {
  scope.require('investments', 'read');
  period(args.from, args.to);
  const { limit, offset } = pagination(args);
  const w = new Where();
  if (args.productId) w.add((p) => `c.product_id=${p}`, args.productId);
  if (args.currency) w.add((p) => `c.currency=${p}`, args.currency);
  if (args.from) w.add((p) => `c.period_to>=${p}`, args.from);
  if (args.to) w.add((p) => `c.period_from<=${p}`, args.to);
  const rows = await scope
    .prepare(
      `SELECT c.*,p.name AS product_name FROM investment_costs c JOIN investment_products p ON p.tenant_id=c.tenant_id AND p.id=c.product_id
       WHERE c.tenant_id=?1${w.sql()} ORDER BY c.period_to DESC,c.id LIMIT ${limit + 1} OFFSET ${offset}`,
      ...w.params,
    )
    .all<Row>();
  return paged(
    rows.results.map(publicRow).map((r): Row => ({
      ...r,
      amountMinor: minor((r.amount as number | null) ?? null),
      discountAmountMinor: minor((r.discount_amount as number | null) ?? null),
      unknownIsNotZero: true,
      needsReview: r.review_note !== null,
    })),
    args,
  );
}
export async function listFeeRates(scope: TenantScope, args: ListInput = {}) {
  scope.require('investments', 'read');
  period(args.from, args.to);
  const { limit, offset } = pagination(args);
  const w = new Where();
  if (args.productId) w.add((p) => `r.product_id=${p}`, args.productId);
  if (args.currency) w.add((p) => `r.currency=${p}`, args.currency);
  if (args.from) w.add((p) => `(r.valid_to IS NULL OR r.valid_to>=${p})`, args.from);
  if (args.to) w.add((p) => `r.valid_from<=${p}`, args.to);
  const rows = await scope
    .prepare(
      `SELECT r.*,p.name AS product_name FROM investment_fee_rates r JOIN investment_products p ON p.tenant_id=r.tenant_id AND p.id=r.product_id
       WHERE r.tenant_id=?1${w.sql()} ORDER BY r.product_id,r.fee_type,r.valid_from DESC,r.id LIMIT ${limit + 1} OFFSET ${offset}`,
      ...w.params,
    )
    .all<Row>();
  return paged(
    rows.results.map(publicRow).map((r): Row => ({
      ...r,
      amountMinor: minor((r.amount as number | null) ?? null),
      basis: r.value_state === 'unknown' ? null : r.percent !== null ? 'percent' : 'fixed',
      sourcePrecedence: SOURCE_PRECEDENCE[r.source_kind as SourceKind],
      unknownIsNotZero: true,
      needsReview: r.review_note !== null,
    })),
    args,
  );
}
