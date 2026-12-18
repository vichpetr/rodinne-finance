import { convertMinor, type FxRate, type UsedRate } from '../currency';
import { exactSum } from './domain';
import type { investmentReturns, SeriesFlow, SeriesPoint } from './returns';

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
  includeClosed?: boolean | undefined;
};

/**
 * Hranice portfolia z filtrů. Vybraný produkt má přednost (přepnutí grafu na produkt). Produkty ukončené
 * do konce období jsou v archivu (`archived`) a do hranice patří jen s `includeClosed`; pak platí výchozí
 * výběr `investmentReturns` (všechny produkty neuzavřené před začátkem období). `explicit` vynutí
 * výslovný seznam, když volající některé produkty z hranice vyřadil (spoření nahrazené spořicími účty).
 */
export function portfolioBoundary(meta: ProductMeta[], f: DashboardFilters, explicit = false) {
  const matching = meta.filter(
    (m) =>
      (!f.personId || m.personId === f.personId) &&
      (!f.platform || m.platform === f.platform) &&
      (!f.assetType || m.assetType === f.assetType) &&
      (!f.currency || m.currency === f.currency),
  );
  const archived = matching.filter((m) => m.closedAt !== null && m.closedAt <= f.to);
  if (f.productId) {
    const product = meta.find((m) => m.id === f.productId);
    return {
      selected: product ? [product] : [],
      productIds: product ? [product.id] : [],
      archived,
    };
  }
  const filtered = !!(f.personId || f.platform || f.assetType || f.currency);
  // Archiv: bez includeClosed vypadne každý produkt ukončený do konce období, i s historií v něm.
  const hidden = (m: ProductMeta) =>
    m.closedAt !== null && (m.closedAt < f.from || (!f.includeClosed && m.closedAt <= f.to));
  const selected = matching.filter((m) => !hidden(m));
  const hidesInPeriod =
    !f.includeClosed &&
    matching.some((m) => m.closedAt !== null && m.closedAt >= f.from && m.closedAt <= f.to);
  return {
    selected,
    productIds: filtered || explicit || hidesInPeriod ? selected.map((m) => m.id) : undefined,
    archived,
  };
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
  /** Portfolio: měsíc bodu (u dílčí řady na cizí mřížce může být `date` z dřívějšího měsíce). */
  month?: string;
  valueMinor: number | null;
  gap: string | null;
  /** Hodnota je známá, ale vloženo a přírůstek bodu ne (např. snímky na opačných stranách interního převodu). */
  flowsUnavailable: string | null;
  /** Bod začíná nový úsek po změně složení portfolia (čáry se přeruší). */
  segmentStart: boolean;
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
    /** Proč vklady a přírůstek intervalu nejsou dostupné (např. `composition_change`). */
    unavailable?: string;
  } | null;
};

export type Timeline = {
  currency: string;
  /** Produkt: bod = snímek; portfolio: bod = měsíc. */
  granularity: 'snapshot' | 'month';
  rows: TimelineRow[];
  flowsKnown: boolean;
  costsKnown: boolean;
  costsPartial: boolean;
  /** Proč křivka nákladů chybí (u portfolia nejzávažnější důvod přes produkty). */
  costsUnavailable: CostsUnavailable | null;
  /** Produkty skupiny bez jediného platného snímku v období (v hodnotě chybí). */
  withoutValuation: string[];
  /** Portfolio: produkty, které v měsíci skončily a z hodnoty vypadly, s dnem posledního platného snímku. */
  exits: { month: string; products: { productId: string; lastDate: string }[] }[];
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

export type CostsUnavailable = 'no_costs' | 'amounts_incomplete' | 'other_currency' | 'converted';
/**
 * Křivka nákladů je známá jen s doloženými částkami v měně produktu: pokrytí bez částek (např. náklad jen
 * v procentech, `amountsComplete: false`) ani náklad v jiné měně (kurz se neodhaduje) se nepočítá jako nula,
 * křivka je pak nedostupná s důvodem.
 */
const costsKnownOf = (
  p: ProductResult,
): { known: boolean; partial: boolean; reason: CostsUnavailable | null } => {
  const c = p.series?.costs.coverage;
  const costs = p.series?.costs;
  const partial = !!c && c.actualCoverage !== 'full';
  const reason: CostsUnavailable | null =
    !c || c.actualCoverage === 'none'
      ? 'no_costs'
      : (costs?.actual ?? []).some((t) => t.currency !== p.currency) ||
          (costs?.countedActual ?? []).some((r) => r.currency !== p.currency)
        ? 'other_currency'
        : (costs?.actual ?? []).some((t) => !t.amountsComplete)
          ? 'amounts_incomplete'
          : null;
  return { known: reason === null, partial, reason };
};
const REASON_ORDER: CostsUnavailable[] = [
  'converted',
  'other_currency',
  'amounts_incomplete',
  'no_costs',
];
const costsReasonOf = (states: { reason: CostsUnavailable | null }[]) =>
  REASON_ORDER.find((r) => states.some((s) => s.reason === r)) ?? null;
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
      flowsUnavailable: null,
      segmentStart: false,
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
    granularity: 'snapshot',
    rows,
    flowsKnown,
    costsKnown: cost.known,
    costsPartial: cost.partial,
    costsUnavailable: cost.reason,
    withoutValuation: first ? [] : [p.productId],
    exits: [],
  };
}

const emptyRow = (date: string, gap: string): TimelineRow => ({
  date,
  valueMinor: null,
  gap,
  flowsUnavailable: null,
  segmentStart: false,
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

type Entry = {
  p: ProductResult;
  /** Všechny body produktu včetně sporných. */
  all: SeriesPoint[];
  /** Platné snímky. */
  points: SeriesPoint[];
  /** Dny platných snímků pro obvyklý odstup; snímek jen bez kurzu do primární měny (RFIN-71) se počítá. */
  cadence: SeriesPoint[];
  /** Hodnota platí do dalšího snímku (jmenovitá hodnota dluhopisu se mění jen splátkou jistiny). */
  holds: boolean;
};
const entriesOf = (group: ProductResult[], holdsValue: ReadonlySet<string> = new Set()): Entry[] =>
  group
    .map((p) => ({
      p,
      holds: holdsValue.has(p.productId),
      all: p.series!.points,
      points: p.series!.points.filter((pt) => !pt.gap),
      cadence: p.series!.points.filter((pt) => !pt.gap || pt.reason === 'missing_fx_rate'),
    }))
    .filter((x) => x.all.length);

/**
 * Produkt skončil k referenčnímu dni `newest`, když jeho poslední bod v období (`last`, i sporný) nemá žádný
 * pozdější snímek a je starší než jeho obvyklý odstup (`staleLimit`), nebo když byl produkt uzavřen po tomto
 * posledním nenulovém snímku. Ukončený produkt z hodnoty vypadne (změna složení), nedoplní se nulou.
 */
function endedAt(e: Entry, needed: SeriesPoint, newest: string): boolean {
  if (needed !== e.all.at(-1) || needed.date >= newest) return false;
  const closed = e.p.closedAt !== null && e.p.closedAt <= newest && needed.date <= e.p.closedAt;
  if (closed) return needed.gap || needed.valueMinor !== 0;
  return !e.holds && dayDiff(needed.date, newest) > staleLimit(e.cadence);
}

/**
 * Časová řada portfolia jedné měny po měsících, v nichž má snímek aspoň jeden produkt. Každý produkt, který
 * už do portfolia vstoupil (má v měsíci nebo dřív bod, i sporný), přispěje posledním skutečným snímkem nejvýš
 * o jeho obvyklý odstup (`staleLimit`) starším než nejnovější snímek měsíce. Nic se neinterpoluje ani
 * nedoplňuje nulou:
 * - potřebný snímek v rozporu zdrojů je mezera (starší hodnota ho nenahradí),
 * - produkt bez pozdějšího snímku v období, jehož poslední snímek zastaral (nebo který byl po něm uzavřen),
 *   skončil: z výběru vypadne a začne nový úsek (`segmentStart`, `exits`); interval přes změnu složení nemá
 *   vklady ani přírůstek (`composition_change`), vloženo a přírůstek se počítají od začátku úseku,
 * - produkt, který pozdější snímek má, ale v měsíci chybí, je mezera,
 * - uzavřený produkt s doloženým nulovým snímkem přispívá nulou dál,
 * - leží-li snímky dvou produktů bodu na opačných stranách interního převodu mezi nimi, hodnota zůstane, ale
 *   vloženo a přírůstek bodu (i intervaly k němu) jsou nedostupné (`flowsUnavailable`).
 * Snímky z různých dnů se označí (`simultaneous: false`, `oldestDate`). Toky jsou hraniční toky RFIN-31
 * (přesun mezi vybranými produkty se vynechá), každý produkt od začátku úseku do dne svého snímku.
 */
export function portfolioTimeline(
  group: ProductResult[],
  aggregate: Returns['portfolio']['byCurrency'][number] | undefined,
  flows: FlowsState,
  holdsValue: ReadonlySet<string> = new Set(),
  grid?: ReadonlyMap<string, string>,
): Timeline {
  const currency = group[0]?.currency ?? aggregate?.currency ?? 'CZK';
  const entries = entriesOf(group, holdsValue);
  const boundaryFlows =
    aggregate && 'seriesFlows' in aggregate ? (aggregate.seriesFlows ?? null) : null;
  const flowsKnown =
    flows.state === 'known' &&
    aggregate?.status === 'known' &&
    !!boundaryFlows &&
    group.every((p) => p.series?.flowsComplete !== false);
  const costStates = group.map(costsKnownOf);
  const costsKnown = group.length > 0 && costStates.every((c) => c.known);
  const months = grid
    ? [...grid.keys()].sort()
    : [...new Set(entries.flatMap((x) => x.all.map((pt) => pt.date.slice(0, 7))))].sort();
  const firstValid = (productId: string) =>
    entries.find((x) => x.p.productId === productId)!.points[0]!;
  const rows: TimelineRow[] = [];
  const exits: Timeline['exits'] = [];
  const exited = new Set<string>();
  // Začátek úseku: hodnota a den snímku každého produktu, který v něm byl od začátku.
  let segment = new Map<string, { date: string; value: number }>();
  let pendingSegment = false;
  const startOf = (productId: string) => {
    const s = segment.get(productId);
    return s ?? { date: firstValid(productId).date, value: firstValid(productId).valueMinor! };
  };
  let prev: {
    date: string;
    value: number;
    picks: Map<string, string>;
    flowsOk: boolean;
  } | null = null;
  for (const month of months) {
    const picks = new Map<string, string>();
    const values = new Map<string, number>();
    const ended: { productId: string; lastDate: string }[] = [];
    let gap: string | null = null;
    const newest =
      grid?.get(month) ??
      entries
        .flatMap((x) => x.all.filter((pt) => pt.date.slice(0, 7) === month))
        .map((pt) => pt.date)
        .sort()
        .at(-1)!;
    // Na cizí mřížce měsíc, kdy žádný produkt skupiny ještě nezačal, nemá řádek (skupina k němu nepřispívá).
    if (grid && entries.every((e) => e.all[0]!.date.slice(0, 7) > month)) continue;
    for (const e of entries) {
      const { p, all } = e;
      if (all[0]!.date.slice(0, 7) > month) continue;
      // Potřebný snímek je poslední do konce měsíce včetně sporných; sporný ani starší hodnota ho nenahradí.
      const needed = all.filter((pt) => pt.date.slice(0, 7) <= month).at(-1)!;
      if (endedAt(e, needed, newest)) {
        if (!exited.has(p.productId)) {
          const lastValid = e.points.at(-1);
          ended.push({ productId: p.productId, lastDate: lastValid?.date ?? needed.date });
        }
        continue;
      }
      if (needed.gap) {
        // Sporný, chybějící či neplatný snímek; starší platný ho nenahradí.
        gap ??= needed.reason;
        continue;
      }
      const closedBefore = p.closedAt !== null && p.closedAt <= newest && needed.date <= p.closedAt;
      if (closedBefore && needed.valueMinor === 0) {
        // Doložený nulový snímek uzavřeného produktu platí i dál; jeho toky zůstávají.
        picks.set(p.productId, needed.date);
        values.set(p.productId, 0);
      } else if (closedBefore && needed.date < newest) {
        gap ??= 'closed_without_zero_snapshot';
      } else if (e.holds || dayDiff(needed.date, newest) <= staleLimit(e.cadence)) {
        picks.set(p.productId, needed.date);
        values.set(p.productId, needed.valueMinor!);
      } else gap ??= 'missing_product_snapshot';
    }
    if (ended.length) {
      for (const x of ended) exited.add(x.productId);
      exits.push({ month, products: ended });
    }
    // Na cizí mřížce skupina, jejíž všechny produkty už skončily, k měsíci nepřispívá (není to mezera).
    if (grid && !gap && !picks.size) continue;
    if (gap || !picks.size) {
      rows.push({ ...emptyRow(`${month}-01`, gap ?? 'missing_product_snapshot'), month });
      continue;
    }
    const dates = [...new Set(picks.values())].sort();
    const date = dates.at(-1)!;
    const total = exactSum([...values.values()]);
    // Změna složení: produkt z minulého bodu skončil. Nový úsek začíná tímto bodem.
    const segmentStart = !!prev && [...prev.picks.keys()].some((id) => !picks.has(id));
    if (segmentStart) pendingSegment = true;
    // Výchozí stav nového úseku se nastaví až v bodě, jehož snímky neleží na opačných stranách interního
    // převodu mezi produkty bodu (jinak by výchozí součet převod započetl dvakrát nebo vůbec).
    if (pendingSegment && !splitsInternalTransfer(entries, picks, () => ({ date: '' }))) {
      segment = new Map([...picks].map(([id, d]) => [id, { date: d, value: values.get(id)! }]));
      pendingSegment = false;
    }
    const flowsOk =
      flowsKnown && !pendingSegment && !splitsInternalTransfer(entries, picks, (id) => startOf(id));
    const flowsUntil = (map: Map<string, string>, after?: Map<string, string>) =>
      (boundaryFlows ?? []).filter((f) => {
        const until = map.get(f.productId);
        if (until === undefined || f.date > until) return false;
        const from = after?.get(f.productId) ?? startOf(f.productId).date;
        return f.date > from;
      });
    const baseline = () => exactSum([...picks.keys()].map((id) => startOf(id).value));
    const sinceStart = flowsOk ? flowsUntil(picks) : [];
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
    let interval: TimelineRow['interval'] = null;
    if (prev && segmentStart) {
      interval = {
        ...intervalOf(prev.date, exactSum([total, -prev.value]), false, [])!,
        unavailable: 'composition_change',
      };
    } else if (prev) {
      // Produkt, který v tomto měsíci do portfolia vstoupil, přidá svou počáteční hodnotu do obou stran.
      const entered = [...picks.keys()].filter((id) => !prev!.picks.has(id));
      const entry = exactSum(entered.map((id) => startOf(id).value));
      const intervalOk = flowsOk && prev.flowsOk;
      interval = intervalOf(
        prev.date,
        exactSum([total, -prev.value, -entry]),
        intervalOk,
        intervalOk ? flowsUntil(picks, prev.picks) : [],
      );
    }
    rows.push({
      date,
      month,
      valueMinor: total,
      gap: null,
      flowsUnavailable: flowsKnown && !flowsOk ? 'internal_transfer_split' : null,
      segmentStart,
      oldestDate: dates[0]!,
      simultaneous: dates.length === 1,
      investedMinor: flowsOk ? exactSum([baseline(), netDeposits(sinceStart)]) : null,
      cumulativeGainMinor: flowsOk ? gainOf(exactSum([total, -baseline()]), sinceStart) : null,
      cumulativeCostsMinor: costs,
      interval,
    });
    prev = { date, value: total, picks, flowsOk };
  }
  return {
    currency,
    granularity: 'month',
    rows,
    flowsKnown,
    costsKnown,
    costsPartial: costStates.some((c) => c.partial),
    costsUnavailable: group.length ? costsReasonOf(costStates) : 'no_costs',
    withoutValuation: group
      .filter((p) => !entries.some((x) => x.p.productId === p.productId && x.points.length))
      .map((p) => p.productId),
    exits,
  };
}

/**
 * Agregát výběru v primární měně: `combinedPrimary`, nebo (když přepočet není potřeba, protože celý výběr je
 * v primární měně) agregát této měny. Jinak neznámý.
 */
export function primaryAggregate(
  portfolio: Returns['portfolio'],
  primaryCurrency: string,
): Returns['portfolio']['byCurrency'][number] | undefined {
  if (portfolio.combinedPrimary) return portfolio.combinedPrimary;
  const [only, ...rest] = portfolio.byCurrency;
  return only && !rest.length && only.currency === primaryCurrency ? only : undefined;
}

/** Měsíce časové řady portfolia s nejnovějším snímkem měsíce (mřížka pro dílčí řady téhož výběru). */
export function monthGrid(group: ProductResult[]): Map<string, string> {
  const grid = new Map<string, string>();
  for (const e of entriesOf(group))
    for (const pt of e.all) {
      const m = pt.date.slice(0, 7);
      if ((grid.get(m) ?? '') < pt.date) grid.set(m, pt.date);
    }
  return grid;
}

export type DepositBar = {
  date: string;
  /** Celková hodnota portfolia v bodě; null = mezera. */
  valueMinor: number | null;
  gap: string | null;
  /** Produkty se známými vklady: počáteční hodnota úseku + čisté vklady a jejich hodnota. */
  investedMinor: number | null;
  knownValueMinor: number | null;
  /** Kumulovaný přírůstek produktů se známými vklady včetně výplat a po nákladech (RFIN-31). */
  gainMinor: number | null;
  /** Hodnota produktů, u nichž vklady známé nejsou (nebo nejsou dostupné v bodě). */
  otherMinor: number;
};

/**
 * Sloupce „vklady + přírůstek“: celek bere body z řady celého výběru, rozdělení z řad produktů se známými
 * vklady (`known`) a ostatních (`other`) na téže mřížce měsíců. Chybí-li dílčí řádek, skupina v měsíci ještě
 * nezačala (0). Nesedí-li součet dílčích hodnot s celkem nebo není rozdělení v bodě dostupné, je celá hodnota
 * šedá: nic se nedopočítává.
 */
export function depositBars(
  full: Timeline,
  known: Timeline | null,
  other: Timeline | null,
): DepositBar[] {
  const byMonth = (t: Timeline | null) =>
    new Map((t?.rows ?? []).map((r) => [r.month ?? r.date.slice(0, 7), r] as const));
  const k = byMonth(known),
    o = byMonth(other);
  return full.rows.map((r) => {
    const month = r.month ?? r.date.slice(0, 7);
    const base = {
      date: r.date,
      valueMinor: r.valueMinor,
      gap: r.gap,
      investedMinor: null,
      knownValueMinor: null,
      gainMinor: null,
      otherMinor: r.valueMinor ?? 0,
    };
    if (r.valueMinor === null) return base;
    const kr = k.get(month),
      or = o.get(month);
    const otherValue = or ? or.valueMinor : 0;
    if (!kr || kr.valueMinor === null || kr.investedMinor === null || otherValue === null)
      return base;
    if (exactSum([kr.valueMinor, otherValue]) !== r.valueMinor) return base;
    return {
      ...base,
      investedMinor: kr.investedMinor,
      knownValueMinor: kr.valueMinor,
      gainMinor: kr.cumulativeGainMinor,
      otherMinor: otherValue,
    };
  });
}

/**
 * Interní převod mezi dvěma produkty bodu, který RFIN-31 v agregátu vynechal (spadá do okna protějšku), a jehož
 * datum leží mezi daty jejich snímků: jeden snímek ho už obsahuje, druhý ještě ne, takže součet hodnot není
 * srovnatelný s hraničními toky.
 */
function splitsInternalTransfer(
  entries: { p: ProductResult }[],
  picks: ReadonlyMap<string, string>,
  startOf: (productId: string) => { date: string },
): boolean {
  for (const { p } of entries) {
    const own = picks.get(p.productId);
    if (own === undefined) continue;
    for (const f of p.series!.flows) {
      if (f.kind !== 'internal_out' && f.kind !== 'internal_in') continue;
      const counter = f.counterProductId === null ? undefined : picks.get(f.counterProductId);
      if (counter === undefined || f.date <= startOf(f.counterProductId!).date) continue;
      if (f.date <= own !== f.date <= counter) return true;
    }
  }
  return false;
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
  /** Produkty, které v období skončily (stejné pravidlo jako graf portfolia); do hodnoty se nesčítají. */
  ended: { productId: string; date: string; valueMinor: number }[];
};
/**
 * Součet posledních známých hodnot po měnách jen za produkty, které neskončily; různá data se přiznají
 * (nejstarší a nejnovější), ukončené produkty se vypíšou zvlášť s posledním oceněním.
 */
/** Poslední den, ke kterému má některý z produktů bod (i sporný nebo nepřepočitatelný). */
export const newestPointDate = (products: ProductResult[]) =>
  entriesOf(products)
    .map((e) => e.all.at(-1)!.date)
    .sort()
    .at(-1);

/**
 * `referenceDate` určí, ke kterému dni se posuzuje skončení produktu, když `products` jsou jen část výběru
 * (např. bez produktů, jejichž poslední snímek nejde přepočítat do primární měny).
 */
export function valueSummary(
  products: ProductResult[],
  referenceDate?: string,
  holdsValue: ReadonlySet<string> = new Set(),
): ValueSummary[] {
  const currencies = [...new Set(products.map((p) => p.currency))].sort();
  return currencies.map((currency) => {
    const group = products.filter((p) => p.currency === currency);
    const entries = entriesOf(group, holdsValue);
    const newest = referenceDate ?? newestPointDate(group);
    const isEnded = (p: ProductResult) => {
      const e = entries.find((x) => x.p.productId === p.productId);
      return !!e && newest !== undefined && endedAt(e, e.all.at(-1)!, newest);
    };
    const all = group.map((p) => ({ p, v: latestValue(p) })).filter((x) => x.v !== null);
    const known = all.filter((x) => !isEnded(x.p));
    const dates = known.map((x) => x.v!.date).sort();
    return {
      currency,
      valueMinor: exactSum(known.map((x) => x.v!.valueMinor)),
      oldestDate: dates[0] ?? '',
      newestDate: dates.at(-1) ?? '',
      valuedProducts: known.length,
      withoutValuation: group.filter((p) => !latestValue(p)).map((p) => p.productId),
      ended: all
        .filter((x) => isEnded(x.p))
        .map((x) => ({ productId: x.p.productId, date: x.v!.date, valueMinor: x.v!.valueMinor })),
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

export type PrimaryView = {
  currency: string;
  /** Kopie produktů se snímky a toky v primární měně (náklady zůstávají v měně produktu). */
  products: ProductResult[];
  /** Produkty, jejichž poslední platný snímek nejde k jeho dni přepočítat: v souhrnu a podílech chybí. */
  missing: { productId: string; currency: string; date: string }[];
  rates: UsedRate[];
};

/**
 * Přepočet do primární měny domácnosti (RFIN-71): každý snímek i tok kurzem ČNB ke svému dni
 * (`convertMinor`). Snímek bez kurzu je mezera `missing_fx_rate` (neznámá hodnota, nikdy nula ani starší
 * přepočtený snímek); tok bez kurzu udělá toky produktu neúplnými. Náklady se nepřepočítávají.
 */
export function toPrimary(
  products: ProductResult[],
  primary: string,
  rates: FxRate[],
): PrimaryView {
  const used = new Map<string, UsedRate>();
  const missing: PrimaryView['missing'] = [];
  const converted = products.map((p): ProductResult => {
    const points = (p.series?.points ?? []).map((pt): SeriesPoint => {
      if (pt.gap) return pt;
      const c = convertMinor(BigInt(pt.valueMinor), p.currency, primary, pt.date, rates);
      if (!c) return { date: pt.date, valueMinor: null, gap: true, reason: 'missing_fx_rate' };
      for (const r of c.rates) used.set(`${r.currency}|${r.rateDate}`, r);
      return { ...pt, valueMinor: Number(c.amount) };
    });
    const last = latestValue(p);
    if (last && points.find((pt) => pt.date === last.date)?.gap)
      missing.push({ productId: p.productId, currency: p.currency, date: last.date });
    if (!p.series) return { ...p, currency: primary };
    const flows: SeriesFlow[] = [];
    for (const f of p.series.flows) {
      const c = convertMinor(BigInt(f.amountMinor), p.currency, primary, f.date, rates);
      if (!c) break;
      for (const r of c.rates) used.set(`${r.currency}|${r.rateDate}`, r);
      flows.push({ ...f, amountMinor: Number(c.amount) });
    }
    const flowsConverted = flows.length === p.series.flows.length;
    return {
      ...p,
      currency: primary,
      series: {
        ...p.series,
        points,
        flowsComplete: p.series.flowsComplete && flowsConverted,
        // Bez kurzu zůstávají jen data a protistrany přesunů (pro rozpoznání bodu přes interní převod);
        // částky jsou neznámé, proto nula a toky neúplné.
        flows: flowsConverted ? flows : p.series.flows.map((f) => ({ ...f, amountMinor: 0 })),
        costs: { window: null, actual: [], estimates: [], coverage: null, countedActual: [] },
      },
    };
  });
  return {
    currency: primary,
    products: converted,
    missing,
    rates: [...used.values()].sort(
      (a, b) => a.currency.localeCompare(b.currency) || a.rateDate.localeCompare(b.rateDate),
    ),
  };
}

/** Hodnoty a podíly v primární měně jen z produktů, jejichž poslední snímek jde přepočítat. */
export const primaryValued = (view: PrimaryView) =>
  view.products.filter((p) => !view.missing.some((m) => m.productId === p.productId));

/**
 * Časová řada portfolia v primární měně: hodnota a toky přepočtené kurzem ČNB ke dni (toky hranice
 * portfolia z `combinedPrimary` výpočtu výnosu); náklady zůstávají v měně produktů.
 */
export function primaryTimeline(
  view: PrimaryView,
  aggregate?: Returns['portfolio']['byCurrency'][number],
  flows: FlowsState = { state: 'incomplete', reasons: [] },
  holdsValue: ReadonlySet<string> = new Set(),
  grid?: ReadonlyMap<string, string>,
): Timeline {
  return {
    ...portfolioTimeline(view.products, aggregate, flows, holdsValue, grid),
    currency: view.currency,
    costsKnown: false,
    costsUnavailable: 'converted',
  };
}
