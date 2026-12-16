import { exactSum } from './domain';
import type { investmentReturns, SeriesFlow } from './returns';

/*
 * Přehled investic (RFIN-43): čisté funkce, které jen skládají výsledky RFIN-31 (`investmentReturns`
 * s `includeSeries`) a RFIN-41 (`summarizeCosts` uvnitř něj) do karet, časových řad a tabulek.
 * Výnos ani náklady se tu znovu nepočítají; časová řada je součet už započtených toků ke dni snímku.
 */

export type Returns = Awaited<ReturnType<typeof investmentReturns>>;
export type ProductResult = Returns['products'][number];
type Series = NonNullable<ProductResult['series']>;
type Totals = Series['costs']['actual'][number];

export type ProductMeta = {
  id: string;
  name: string;
  platform: string;
  assetType: string;
  personId: string;
  personName: string;
  currency: string;
  closedAt: string | null;
};

export type DashboardFilters = {
  from: string;
  to: string;
  personId?: string | undefined;
  productId?: string | undefined;
  platform?: string | undefined;
  assetType?: string | undefined;
  currency?: string | undefined;
};

/**
 * Hranice portfolia z filtrů. Vybraný produkt má přednost (přepnutí grafu na produkt). Bez filtru zůstává
 * výchozí výběr `investmentReturns` (všechny produkty neuzavřené před začátkem období).
 */
export function portfolioBoundary(meta: ProductMeta[], f: DashboardFilters) {
  if (f.productId) {
    const product = meta.find((m) => m.id === f.productId);
    return { selected: product ? [product] : [], productIds: product ? [product.id] : [] };
  }
  const filtered = !!(f.personId || f.platform || f.assetType || f.currency);
  const selected = meta.filter(
    (m) =>
      !(m.closedAt !== null && m.closedAt < f.from) &&
      (!f.personId || m.personId === f.personId) &&
      (!f.platform || m.platform === f.platform) &&
      (!f.assetType || m.assetType === f.assetType) &&
      (!f.currency || m.currency === f.currency),
  );
  return { selected, productIds: filtered ? selected.map((m) => m.id) : undefined };
}

export type FlowsState =
  | { state: 'known' }
  | { state: 'no_flows'; productIds: string[] }
  | { state: 'incomplete'; reasons: string[] };

/** Stav plateb skupiny: produkt bez jediné zaznamenané platby nemá známé vklady ani výnos (ne nulu). */
export function flowsState(
  products: ProductResult[],
  flowCounts: ReadonlyMap<string, number>,
): FlowsState {
  const noFlows = products.filter((p) => !flowCounts.get(p.productId)).map((p) => p.productId);
  if (noFlows.length) return { state: 'no_flows', productIds: noFlows };
  const incomplete = products.filter((p) => p.status !== 'known');
  if (incomplete.length || !products.length)
    return {
      state: 'incomplete',
      reasons: [...new Set(incomplete.flatMap((p) => p.reasons))],
    };
  return { state: 'known' };
}

export type TimelineRow = {
  /** Den snímku; u portfolia nejnovější snímek v měsíci. */
  date: string;
  valueMinor: number | null;
  gap: string | null;
  /** Nejstarší snímek, ze kterého je hodnota složená (u produktu = date). */
  oldestDate: string | null;
  simultaneous: boolean;
  investedMinor: number | null;
  cumulativeGainMinor: number | null;
  cumulativeCostsMinor: number | null;
  interval: {
    from: string;
    valueChangeMinor: number;
    netDepositsMinor: number | null;
    payoutsMinor: number | null;
    costsOutsideMinor: number | null;
    gainMinor: number | null;
  } | null;
};

export type Timeline = {
  currency: string;
  rows: TimelineRow[];
  flowsKnown: boolean;
  costsKnown: boolean;
  costsPartial: boolean;
  /** Produkty skupiny bez jediného platného snímku v období (v hodnotě chybí). */
  withoutValuation: string[];
};

const PRINCIPAL = new Set<SeriesFlow['kind']>([
  'contribution',
  'third_party',
  'withdrawal',
  'internal_in',
  'internal_out',
]);
const sumFlows = (flows: SeriesFlow[], pick: (f: SeriesFlow) => boolean, sign = 1) =>
  exactSum(flows.filter(pick).map((f) => sign * f.amountMinor));
const netDeposits = (flows: SeriesFlow[]) => sumFlows(flows, (f) => PRINCIPAL.has(f.kind), -1);
const payouts = (flows: SeriesFlow[]) => sumFlows(flows, (f) => f.kind === 'payout');
const costsOutside = (flows: SeriesFlow[]) => sumFlows(flows, (f) => f.kind === 'cost_outside', -1);
/** Přírůstek = změna hodnoty + toky se znaménkem investora (stejně jako RFIN-31 pro okno). */
const gainOf = (valueChange: number, flows: SeriesFlow[]) =>
  exactSum([valueChange, ...flows.map((f) => f.amountMinor)]);

const costsKnownOf = (p: ProductResult) => {
  const c = p.series?.costs.coverage;
  return { known: !!c && c.actualCoverage !== 'none', partial: !!c && c.actualCoverage !== 'full' };
};
const countedCosts = (p: ProductResult, until: string) =>
  exactSum(
    (p.series?.costs.countedActual ?? [])
      .filter((c) => c.currency === p.currency && c.feeType !== 'tax' && c.date <= until)
      .map((c) => c.amountMinor),
  );

/** Časová řada produktu: body jen ve dnech skutečných snímků, rozpor zdrojů je mezera. */
export function productTimeline(p: ProductResult, hasRecordedFlows: boolean): Timeline {
  const series = p.series!;
  const first = series.points.find((pt) => !pt.gap);
  const flowsKnown =
    hasRecordedFlows && series.flowsComplete && p.status === 'known' && first !== undefined;
  const cost = costsKnownOf(p);
  const rows: TimelineRow[] = [];
  let prev: { date: string; value: number } | null = null;
  for (const pt of series.points) {
    if (pt.gap) {
      rows.push(emptyRow(pt.date, pt.reason));
      continue;
    }
    const since = (from: string) => series.flows.filter((f) => f.date > from && f.date <= pt.date);
    const total = flowsKnown ? since(first!.date) : [];
    const window = prev && flowsKnown ? since(prev.date) : [];
    rows.push({
      date: pt.date,
      valueMinor: pt.valueMinor,
      gap: null,
      oldestDate: pt.date,
      simultaneous: true,
      investedMinor: flowsKnown ? exactSum([first!.valueMinor!, netDeposits(total)]) : null,
      cumulativeGainMinor: flowsKnown
        ? gainOf(exactSum([pt.valueMinor, -first!.valueMinor!]), total)
        : null,
      cumulativeCostsMinor: cost.known ? countedCosts(p, pt.date) : null,
      interval: prev
        ? intervalOf(prev.date, exactSum([pt.valueMinor, -prev.value]), flowsKnown, window)
        : null,
    });
    prev = { date: pt.date, value: pt.valueMinor };
  }
  return {
    currency: p.currency,
    rows,
    flowsKnown,
    costsKnown: cost.known,
    costsPartial: cost.partial,
    withoutValuation: first ? [] : [p.productId],
  };
}

const emptyRow = (date: string, gap: string): TimelineRow => ({
  date,
  valueMinor: null,
  gap,
  oldestDate: null,
  simultaneous: false,
  investedMinor: null,
  cumulativeGainMinor: null,
  cumulativeCostsMinor: null,
  interval: null,
});
const intervalOf = (
  from: string,
  valueChange: number,
  flowsKnown: boolean,
  flows: SeriesFlow[],
): TimelineRow['interval'] => ({
  from,
  valueChangeMinor: valueChange,
  netDepositsMinor: flowsKnown ? netDeposits(flows) : null,
  payoutsMinor: flowsKnown ? payouts(flows) : null,
  costsOutsideMinor: flowsKnown ? costsOutside(flows) : null,
  gainMinor: flowsKnown ? gainOf(valueChange, flows) : null,
});

/**
 * Časová řada portfolia jedné měny po měsících, v nichž má snímek aspoň jeden produkt. Každý produkt, který
 * už do portfolia vstoupil, přispěje posledním skutečným snímkem nejvýš o jeho obvyklý odstup snímků (`staleLimit`) starším než nejnovější
 * snímek měsíce (uzavřený produkt po posledním snímku nulou, jeho toky zůstávají); jinak je měsíc mezera. Nic se
 * neinterpoluje. Snímky z různých dnů se označí (`simultaneous: false`, `oldestDate`), nikdy se nevydávají za
 * ocenění k jednomu dni. Toky jsou hraniční toky RFIN-31 (přesun mezi vybranými produkty se vynechá), každý
 * produkt do dne svého snímku.
 */
export function portfolioTimeline(
  group: ProductResult[],
  aggregate: Returns['portfolio']['byCurrency'][number] | undefined,
  flows: FlowsState,
): Timeline {
  const currency = group[0]?.currency ?? aggregate?.currency ?? 'CZK';
  const valued = group
    .map((p) => ({ p, points: p.series!.points.filter((pt) => !pt.gap) }))
    .filter((x) => x.points.length);
  const boundaryFlows =
    aggregate && 'seriesFlows' in aggregate ? (aggregate.seriesFlows ?? null) : null;
  const flowsKnown = flows.state === 'known' && aggregate?.status === 'known' && !!boundaryFlows;
  const costStates = group.map(costsKnownOf);
  const costsKnown = group.length > 0 && costStates.every((c) => c.known);
  const months = [
    ...new Set(valued.flatMap((x) => x.points.map((pt) => pt.date.slice(0, 7)))),
  ].sort();
  const rows: TimelineRow[] = [];
  let prev: { date: string; value: number; picks: Map<string, string> } | null = null;
  for (const month of months) {
    const picks = new Map<string, string>();
    const value: number[] = [];
    let missing = 0;
    const newest = valued
      .flatMap((x) => x.points.filter((pt) => pt.date.slice(0, 7) === month))
      .map((pt) => pt.date)
      .sort()
      .at(-1)!;
    for (const { p, points } of valued) {
      const last = points.at(-1)!;
      const known = points.filter((pt) => pt.date.slice(0, 7) <= month).at(-1);
      if (!known) continue;
      if (
        known === last &&
        month > last.date.slice(0, 7) &&
        p.closedAt !== null &&
        p.closedAt <= last.date
      ) {
        // Uzavřený produkt: hodnota po uzavření je nula, jeho toky do posledního snímku zůstávají.
        picks.set(p.productId, last.date);
        value.push(0);
      } else if (dayDiff(known.date, newest) <= staleLimit(points)) {
        picks.set(p.productId, known.date);
        value.push(known.valueMinor!);
      } else missing++;
    }
    if (missing) {
      rows.push(emptyRow(`${month}-01`, 'missing_product_snapshot'));
      continue;
    }
    const dates = [...new Set(picks.values())].sort();
    const date = dates.at(-1)!;
    const total = exactSum(value);
    const startOf = (productId: string) =>
      valued.find((x) => x.p.productId === productId)!.points[0]!;
    const flowsUntil = (map: Map<string, string>, after?: Map<string, string>) =>
      (boundaryFlows ?? []).filter((f) => {
        const until = map.get(f.productId);
        if (until === undefined || f.date > until) return false;
        const from = after?.get(f.productId) ?? startOf(f.productId).date;
        return f.date > from;
      });
    const baseline = () => exactSum([...picks.keys()].map((id) => startOf(id).valueMinor!));
    const all = flowsKnown ? flowsUntil(picks) : [];
    const costs = costsKnown
      ? exactSum(
          [...picks].map(([id, until]) =>
            countedCosts(
              group.find((p) => p.productId === id)!,
              until,
            ),
          ),
        )
      : null;
    // Produkt, který v tomto měsíci do portfolia vstoupil, přidá svou počáteční hodnotu do obou stran.
    let interval: TimelineRow['interval'] = null;
    if (prev) {
      const entered = [...picks.keys()].filter((id) => !prev!.picks.has(id));
      const entry = exactSum(entered.map((id) => startOf(id).valueMinor!));
      const windowFlows = flowsKnown ? flowsUntil(picks, prev.picks) : [];
      interval = intervalOf(
        prev.date,
        exactSum([total, -prev.value, -entry]),
        flowsKnown,
        windowFlows,
      );
    }
    rows.push({
      date,
      valueMinor: total,
      gap: null,
      oldestDate: dates[0]!,
      simultaneous: dates.length === 1,
      investedMinor: flowsKnown ? exactSum([baseline(), netDeposits(all)]) : null,
      cumulativeGainMinor: flowsKnown ? gainOf(exactSum([total, -baseline()]), all) : null,
      cumulativeCostsMinor: costs,
      interval,
    });
    prev = { date, value: total, picks };
  }
  return {
    currency,
    rows,
    flowsKnown,
    costsKnown,
    costsPartial: costStates.some((c) => c.partial),
    withoutValuation: group
      .filter((p) => !valued.some((x) => x.p.productId === p.productId))
      .map((p) => p.productId),
  };
}

/**
 * Nejvýš o kolik dní smí být poslední známý snímek produktu starší než nejnovější snímek měsíce: aspoň
 * `MIN_STALE_DAYS`, u produktu s řidšími snímky (např. čtvrtletní výpis) jeho medián odstupu snímků + `STALE_GRACE_DAYS`.
 */
export const MIN_STALE_DAYS = 45;
export const STALE_GRACE_DAYS = 15;
const dayDiff = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86400000;
function staleLimit(points: { date: string }[]): number {
  const gaps = points
    .slice(1)
    .map((p, i) => dayDiff(points[i]!.date, p.date))
    .sort((a, b) => a - b);
  const median = gaps.length ? gaps[Math.floor((gaps.length - 1) / 2)]! : 0;
  return Math.max(MIN_STALE_DAYS, median + STALE_GRACE_DAYS);
}

/** Poslední skutečný snímek produktu v období (fakt, ne výpočet výnosu). */
export function latestValue(p: ProductResult) {
  const last = p.series?.points.filter((pt) => !pt.gap).at(-1);
  return last ? { valueMinor: last.valueMinor!, date: last.date } : null;
}

export type ValueSummary = {
  currency: string;
  valueMinor: number;
  oldestDate: string;
  newestDate: string;
  valuedProducts: number;
  withoutValuation: string[];
};
/** Součet posledních známých hodnot po měnách; různá data se přiznají (nejstarší a nejnovější). */
export function valueSummary(products: ProductResult[]): ValueSummary[] {
  const currencies = [...new Set(products.map((p) => p.currency))].sort();
  return currencies.map((currency) => {
    const group = products.filter((p) => p.currency === currency);
    const known = group.map((p) => ({ p, v: latestValue(p) })).filter((x) => x.v !== null);
    const dates = known.map((x) => x.v!.date).sort();
    return {
      currency,
      valueMinor: exactSum(known.map((x) => x.v!.valueMinor)),
      oldestDate: dates[0] ?? '',
      newestDate: dates.at(-1) ?? '',
      valuedProducts: known.length,
      withoutValuation: group.filter((p) => !latestValue(p)).map((p) => p.productId),
    };
  });
}

export type CostSummary = {
  actual: (Pick<
    Totals,
    'currency' | 'totalExTaxMinor' | 'taxMinor' | 'alreadyInValueMinor' | 'paidOutsideMinor'
  > & { amountsComplete: boolean })[];
  estimates: { currency: string; totalExTaxMinor: number; amountsComplete: boolean }[];
  coverage: Record<'none' | 'partial' | 'full' | 'conflict' | 'unavailable', number>;
  hasUnknown: boolean;
  needsReview: boolean;
};
/** Skutečné náklady a odhady RFIN-41 po měnách nákladu, sečtené přes produkty; pokrytí po produktech. */
export function costSummary(products: ProductResult[]): CostSummary {
  const add = <T extends { currency: string }>(
    rows: T[],
    keys: (keyof T)[],
  ): (T & { amountsComplete: boolean })[] => {
    const map = new Map<string, T & { amountsComplete: boolean }>();
    for (const r of rows) {
      const acc = map.get(r.currency);
      const complete = (r as { amountsComplete?: boolean }).amountsComplete !== false;
      if (!acc) map.set(r.currency, { ...r, amountsComplete: complete });
      else {
        for (const k of keys) (acc[k] as number) = exactSum([acc[k] as number, r[k] as number]);
        acc.amountsComplete &&= complete;
      }
    }
    return [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  };
  const coverage = { none: 0, partial: 0, full: 0, conflict: 0, unavailable: 0 };
  for (const p of products) {
    const state = p.series?.costs.coverage?.state as keyof typeof coverage | undefined;
    coverage[state ?? 'unavailable']++;
  }
  const pick = (t: Totals) => ({
    currency: t.currency,
    totalExTaxMinor: t.totalExTaxMinor,
    taxMinor: t.taxMinor,
    alreadyInValueMinor: t.alreadyInValueMinor,
    paidOutsideMinor: t.paidOutsideMinor,
    amountsComplete: t.amountsComplete,
  });
  return {
    actual: add(
      products.flatMap((p) => (p.series?.costs.actual ?? []).map(pick)),
      ['totalExTaxMinor', 'taxMinor', 'alreadyInValueMinor', 'paidOutsideMinor'],
    ),
    estimates: add(
      products.flatMap((p) =>
        (p.series?.costs.estimates ?? []).map((t) => ({
          currency: t.currency,
          totalExTaxMinor: t.totalExTaxMinor,
          amountsComplete: t.amountsComplete,
        })),
      ),
      ['totalExTaxMinor'],
    ),
    coverage,
    hasUnknown: products.some((p) => p.series?.costs.coverage?.hasUnknown),
    needsReview: products.some((p) => p.series?.costs.coverage?.needsReview),
  };
}

export type CompositionDimension = 'product' | 'platform' | 'person' | 'assetType' | 'currency';
export type CompositionGroup = {
  key: string;
  label: string;
  currency: string;
  valueMinor: number;
  /** Podíl na součtu známých hodnot téže měny; měny se nesčítají. */
  share: number | null;
  products: number;
};
/**
 * Složení podle posledních známých produktových snímků. Účetní snímky celého účtu a jejich pozice se
 * nepřičítají (XOR rozsah snímků), produkty bez ocenění se jen vyjmenují.
 */
export function composition(
  products: ProductResult[],
  meta: ReadonlyMap<string, ProductMeta>,
  dimension: CompositionDimension,
  labelOf: (dimension: CompositionDimension, m: ProductMeta) => string = (d, m) =>
    d === 'product'
      ? m.name
      : d === 'platform'
        ? m.platform
        : d === 'person'
          ? m.personName
          : d === 'assetType'
            ? m.assetType
            : m.currency,
): CompositionGroup[] {
  const groups = new Map<string, CompositionGroup & { values: number[] }>();
  const totals = new Map<string, number[]>();
  for (const p of products) {
    const v = latestValue(p),
      m = meta.get(p.productId);
    if (!v || !m) continue;
    const key = dimension === 'product' ? m.id : labelOf(dimension, m);
    const id = `${p.currency}|${key}`;
    const g = groups.get(id) ?? {
      key,
      label: labelOf(dimension, m),
      currency: p.currency,
      valueMinor: 0,
      share: null,
      products: 0,
      values: [],
    };
    g.values.push(v.valueMinor);
    g.products++;
    groups.set(id, g);
    totals.set(p.currency, [...(totals.get(p.currency) ?? []), v.valueMinor]);
  }
  return [...groups.values()]
    .map(({ values, ...g }) => {
      const valueMinor = exactSum(values);
      const total = exactSum(totals.get(g.currency) ?? []);
      return { ...g, valueMinor, share: total > 0 && valueMinor >= 0 ? valueMinor / total : null };
    })
    .sort(
      (a, b) =>
        a.currency.localeCompare(b.currency) ||
        b.valueMinor - a.valueMinor ||
        a.label.localeCompare(b.label, 'cs'),
    );
}
