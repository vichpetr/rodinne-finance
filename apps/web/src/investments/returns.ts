import type { Row } from '../changes';
import type { TenantScope } from '../tenancy';
import { ToolError } from '../mcp/tools';
import { calendarDate, minor, period } from '../mcp/read-common';
import { MAX_RATE_AGE_DAYS, rateAt, toCzk, type FxRate } from '../networth/compute';
import { bankContextConflict, exactSum, investmentError } from './domain';
import type { Allocation } from './schema';
import { SNAPSHOT_CONFLICT_COLUMNS, isOpenConflict } from './read';
import {
  addDays,
  canonicalDecimal,
  costInputs,
  costStatements,
  rateSegments,
  summarizeCosts,
  type FeeType,
} from './costs';

/**
 * Výnos investic za období (RFIN-31). Čistý read model nad doloženými oceněními a toky; nic nezapisuje.
 * Kontrakt v docs/investments.md, sekce „Výnos za období“.
 */

const DAY_MS = 86400000;
const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / DAY_MS;
const daysBetween = (from: string, to: string) => dayNumber(to) - dayNumber(from);
/** Počáteční ocenění smí být nejvýš tolik dní před začátkem období (výpis k poslednímu dni předchozího měsíce). */
export const START_LOOKBACK_DAYS = 31;
const MAX_PERIOD_DAYS = 3700;
const MAX_PRODUCTS = 100;
const MAX_ROWS = 5000;
const round = (value: number, digits = 10) => Number(value.toFixed(digits)) || 0;

// ---------------------------------------------------------------------------------------------
// XIRR

export type DatedAmount = { date: string; amount: number };
export type XirrResult =
  | {
      status: 'ok';
      annualRate: number;
      dayCount: 'ACT/365';
      signChanges: number;
      /** Čím je jednoznačnost kořene dokázaná; bez důkazu se sazba nevrací. */
      uniqueness: 'descartes' | 'cumulative_sign_changes';
      iterations: number;
    }
  | {
      status: 'insufficient_data' | 'zero_length' | 'undefined' | 'incomplete_data';
      annualRate: null;
    }
  | {
      status: 'no_convergence';
      annualRate: null;
      reason: 'no_root_in_interval' | 'iteration_limit';
    }
  | { status: 'ambiguous' | 'uniqueness_unproven'; annualRate: null; roots: number[] };

/** Prohledávaný interval roční sazby; mimo něj se kořen nehledá (nekonvergence, ne odhad). */
export const XIRR_INTERVAL = [-0.9999, 10] as const;
const GRID = 4000;

/**
 * XIRR: roční sazba r, pro kterou Σ cᵢ·(1+r)^(−tᵢ) = 0, tᵢ = dny od prvního toku / 365 (ACT/365). Znaménka
 * z pohledu investora (vklad záporně, hodnota na konci kladně). Kořeny se hledají na husté síti v ln(1+r)
 * v intervalu XIRR_INTERVAL a každý se dopočte Newtonem jištěným bisekcí; víc kořenů je `ambiguous`.
 * Síť nemusí rozlišit dva blízké kořeny, proto je `ok` jen s dokázanou jednoznačností (`provenUnique`),
 * jinak `uniqueness_unproven` s nalezenými kořeny.
 */
export function xirr(flows: DatedAmount[]): XirrResult {
  const byDate = new Map<string, number>();
  for (const f of flows) {
    if (!calendarDate(f.date) || !Number.isFinite(f.amount)) throw new RangeError('Neplatný tok.');
    byDate.set(f.date, (byDate.get(f.date) ?? 0) + f.amount);
  }
  const series = [...byDate]
    .filter(([, amount]) => amount !== 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (series.length < 2) {
    if (flows.length >= 2 && new Set(flows.map((f) => f.date)).size === 1)
      return { status: 'zero_length', annualRate: null };
    return { status: 'insufficient_data', annualRate: null };
  }
  const d0 = dayNumber(series[0]![0]);
  if (dayNumber(series.at(-1)![0]) === d0) return { status: 'zero_length', annualRate: null };
  if (!series.some(([, a]) => a > 0) || !series.some(([, a]) => a < 0))
    return { status: 'undefined', annualRate: null };
  const signChanges = countSignChanges(series.map(([, a]) => a));
  const uniqueness = provenUnique(
    series.map(([, a]) => a),
    signChanges,
  );
  const scale = Math.max(...series.map(([, a]) => Math.abs(a)));
  const c = series.map(([, a]) => a / scale);
  const t = series.map(([d]) => (dayNumber(d) - d0) / 365);
  // x = ln(1 + r); f(x) = Σ cᵢ e^(−x·tᵢ) je hladká na celé ose a interval je v ní konečný.
  const f = (x: number) => c.reduce((s, ci, i) => s + ci * Math.exp(-x * t[i]!), 0);
  const df = (x: number) => c.reduce((s, ci, i) => s - t[i]! * ci * Math.exp(-x * t[i]!), 0);
  const lo = Math.log1p(XIRR_INTERVAL[0]),
    hi = Math.log1p(XIRR_INTERVAL[1]);
  const step = (hi - lo) / GRID;
  const brackets: [number, number][] = [];
  let prevX = lo,
    prevF = f(lo);
  for (let k = 1; k <= GRID; k++) {
    const x = k === GRID ? hi : lo + k * step;
    const fx = f(x);
    if (prevF === 0) brackets.push([prevX, prevX]);
    else if (fx !== 0 && Math.sign(fx) !== Math.sign(prevF)) brackets.push([prevX, x]);
    prevX = x;
    prevF = fx;
  }
  if (prevF === 0) brackets.push([hi, hi]);
  if (!brackets.length)
    return { status: 'no_convergence', annualRate: null, reason: 'no_root_in_interval' };
  const roots: { x: number; iterations: number }[] = [];
  for (const [a0, b0] of brackets) {
    if (a0 === b0) {
      roots.push({ x: a0, iterations: 0 });
      continue;
    }
    let a = a0,
      b = b0,
      fa = f(a),
      x = (a + b) / 2,
      done = false,
      i = 0;
    for (; i < 200; i++) {
      const fx = f(x);
      if (Math.abs(fx) < 1e-13 || b - a < 1e-15) {
        done = true;
        break;
      }
      if (Math.sign(fx) === Math.sign(fa)) {
        a = x;
        fa = fx;
      } else b = x;
      const d = df(x);
      const newton = d !== 0 ? x - fx / d : NaN;
      x = newton > a && newton < b ? newton : (a + b) / 2;
    }
    if (!done) return { status: 'no_convergence', annualRate: null, reason: 'iteration_limit' };
    roots.push({ x, iterations: i });
  }
  if (roots.length > 1 || !uniqueness)
    return {
      status: roots.length > 1 ? 'ambiguous' : 'uniqueness_unproven',
      annualRate: null,
      roots: roots.map((r) => round(Math.expm1(r.x), 8)),
    };
  return {
    status: 'ok',
    annualRate: round(Math.expm1(roots[0]!.x)),
    dayCount: 'ACT/365',
    signChanges,
    uniqueness,
    iterations: roots[0]!.iterations,
  };
}

function countSignChanges(values: number[]): number {
  let changes = 0,
    last = 0;
  for (const v of values) {
    const sign = Math.sign(v);
    if (sign === 0) continue;
    if (last !== 0 && sign !== last) changes++;
    last = sign;
  }
  return changes;
}
/**
 * Důkaz jediného kořene v (−1, ∞) pro toky v časovém pořadí. Descartes: jedna změna znaménka toků.
 * Jinak Norströmova mez: kořenů s r > 0 je nejvýš tolik, kolikrát změní znaménko kumulativní součty
 * od začátku, a kořenů s −1 < r < 0 (obrácený čas) nejvýš tolik, kolikrát je změní součty od konce.
 * Parita počtu kořenů v každé polovině plyne ze znamének NPV v r → ∞ (první tok), r = 0 (součet všech)
 * a r → −1 (poslední tok). Jednoznačné, když obě meze jsou nejvýš 1 a parity dávají dohromady právě
 * jeden kořen. Samotná dopředná mez nestačí: −1, +3, −1,9, +0,2 (po roce) má jeden kladný a dva
 * záporné kořeny.
 */
function provenUnique(
  amounts: number[],
  signChanges: number,
): 'descartes' | 'cumulative_sign_changes' | null {
  if (signChanges === 1) return 'descartes';
  const total = amounts.reduce((s, a) => s + a, 0);
  const scale = Math.max(...amounts.map(Math.abs));
  if (Math.abs(total) <= scale * 1e-12) return null;
  const forward: number[] = [],
    backward: number[] = [];
  let sum = 0;
  for (const a of amounts) forward.push((sum += a));
  sum = 0;
  for (const a of [...amounts].reverse()) backward.push((sum += a));
  if (countSignChanges(forward) > 1 || countSignChanges(backward) > 1) return null;
  const positiveRoots = Math.sign(amounts[0]!) !== Math.sign(total) ? 1 : 0;
  const negativeRoots = Math.sign(amounts.at(-1)!) !== Math.sign(total) ? 1 : 0;
  return positiveRoots + negativeRoots === 1 ? 'cumulative_sign_changes' : null;
}

// ---------------------------------------------------------------------------------------------
// TWR

export type TwrResult =
  | {
      status: 'ok';
      cumulative: number;
      /** Jen pro období aspoň 365 dní; kratší období se neanualizuje. */
      annualized: number | null;
      subperiods: number;
      valuationDates: string[];
    }
  | {
      status: 'unavailable';
      reason:
        | 'missing_valuations'
        | 'zero_base_value'
        | 'negative_value'
        | 'zero_length'
        | 'incomplete_data'
        | 'valuations_not_simultaneous';
      missingDates?: string[];
    };

export type TwrInput = {
  start: { date: string; value: number };
  end: { date: string; value: number };
  /** Ocenění na konci dne (už včetně toků toho dne); null = chybí. */
  valueAt: (date: string) => number | null;
  /** Toky jistiny (vklady, výběry, příspěvky třetích stran, přesuny) se znaménkem investora. */
  principal: DatedAmount[];
  /** Výplaty a náklady, které hodnotou neprocházejí; patří do dílčího období, ve kterém nastaly. */
  income: DatedAmount[];
};

/**
 * Časově vážený výnos: dílčí období končí každým dnem toku jistiny, který musí mít ocenění; výnos dílčího
 * období je (V + tok + výplaty − náklady mimo) / V_předchozí − 1. Bez ocenění ke dni toku je TWR nedostupný.
 */
export function twr(input: TwrInput): TwrResult {
  const { start, end } = input;
  if (end.date <= start.date) return { status: 'unavailable', reason: 'zero_length' };
  const inWindow = (d: string) => d > start.date && d <= end.date;
  const principal = input.principal.filter((p) => inWindow(p.date) && p.amount !== 0);
  const dates = [...new Set(principal.map((p) => p.date).filter((d) => d < end.date))].sort();
  const missing = dates.filter((d) => input.valueAt(d) === null);
  if (missing.length)
    return {
      status: 'unavailable',
      reason: 'missing_valuations',
      missingDates: missing.slice(0, 50),
    };
  const points = [...dates.map((d) => ({ date: d, value: input.valueAt(d)! })), end];
  let prev = start,
    factor = 1,
    subperiods = 0;
  if (start.value < 0) return { status: 'unavailable', reason: 'negative_value' };
  for (const point of points) {
    const flow = principal.filter((p) => p.date === point.date).reduce((s, p) => s + p.amount, 0);
    const income = input.income
      .filter((p) => p.date > prev.date && p.date <= point.date)
      .reduce((s, p) => s + p.amount, 0);
    const before = point.value + flow + income;
    if (point.value < 0 || before < 0) return { status: 'unavailable', reason: 'negative_value' };
    if (prev.value === 0) {
      if (before !== 0) return { status: 'unavailable', reason: 'zero_base_value' };
    } else {
      factor *= before / prev.value;
      subperiods++;
    }
    prev = point;
  }
  if (!subperiods) return { status: 'unavailable', reason: 'zero_base_value' };
  const days = daysBetween(start.date, end.date);
  return {
    status: 'ok',
    cumulative: round(factor - 1),
    annualized: days >= 365 ? round(Math.pow(factor, 365 / days) - 1) : null,
    subperiods,
    valuationDates: [start.date, ...points.map((p) => p.date)],
  };
}

// ---------------------------------------------------------------------------------------------
// Renta (scénář)

const DECIMAL = /^\d{1,3}(\.\d{1,6})?$/;
function decimalParts(text: string, max: number) {
  if (!DECIMAL.test(text)) throw new ToolError('Procento musí být desetinné číslo s tečkou.');
  const [int, frac = ''] = text.split('.') as [string, string?];
  const value = { n: BigInt(int + frac), scale: 10n ** BigInt(frac.length) };
  if (value.n > BigInt(max) * value.scale) throw new ToolError(`Procento je nejvýš ${max}.`);
  return value;
}
/**
 * Scénář renty z hodnoty: ročně = hodnota × procento × (1 − srážka), měsíčně = ročně / 12, zaokrouhleno
 * dolů na celé nejmenší jednotky. Je to zadaný scénář, ne výnos ani předpověď.
 */
export function annuityScenario(
  valueMinor: number,
  currency: string,
  annualPercent: string,
  withholdingPercent = '0',
) {
  minor(valueMinor);
  const p = decimalParts(annualPercent, 100),
    w = decimalParts(withholdingPercent, 100);
  const numerator = BigInt(valueMinor) * p.n * (100n * w.scale - w.n);
  const denominator = p.scale * 100n * w.scale * 100n;
  const known = valueMinor >= 0;
  return {
    kind: 'scenario' as const,
    isReturn: false,
    valueMinor,
    currency,
    annualPercent: canonicalDecimal(annualPercent),
    withholdingPercent: canonicalDecimal(withholdingPercent),
    yearlyMinor: known ? Number(numerator / denominator) : null,
    monthlyMinor: known ? Number(numerator / (denominator * 12n)) : null,
    rounding: 'down_to_minor_unit' as const,
    note: 'Scénář z hodnoty a zadaných procent, nikoli výnos, předpověď ani doporučení.',
  };
}

// ---------------------------------------------------------------------------------------------
// Toky a agregace

type CfKind =
  | 'contribution'
  | 'third_party'
  | 'withdrawal'
  | 'internal_in'
  | 'internal_out'
  | 'payout'
  | 'cost_outside'
  | 'fee_added_back';
const PRINCIPAL: ReadonlySet<CfKind> = new Set([
  'contribution',
  'third_party',
  'withdrawal',
  'internal_in',
  'internal_out',
]);
type Cf = {
  date: string;
  amount: number;
  kind: CfKind;
  productId: string;
  counterProductId?: string;
  /** Poplatek: před poplatky se vynechá (placený mimo) nebo přičte zpět (`beforeFeesOnly`). */
  feeLike?: boolean;
  beforeFeesOnly?: boolean;
};
type Window = {
  productId: string;
  startDate: string;
  startValue: number;
  endDate: string;
  endValue: number;
};
type Series = {
  windows: Window[];
  flows: Cf[];
  valueAt: (productId: string, date: string) => number | null;
};

function evaluate(series: Series, mode: 'after' | 'before') {
  const flows = series.flows.filter((f) => (mode === 'after' ? !f.beforeFeesOnly : !f.feeLike));
  const cash: DatedAmount[] = [
    ...series.windows.map((w) => ({ date: w.startDate, amount: -w.startValue })),
    ...flows,
    ...series.windows.map((w) => ({ date: w.endDate, amount: w.endValue })),
  ];
  const starts = new Set(series.windows.map((w) => w.startDate)),
    ends = new Set(series.windows.map((w) => w.endDate));
  const sum = (pick: (w: Window) => number) => exactSum(series.windows.map(pick));
  const twrResult: TwrResult =
    starts.size !== 1 || ends.size !== 1
      ? { status: 'unavailable', reason: 'valuations_not_simultaneous' }
      : twr({
          start: { date: [...starts][0]!, value: sum((w) => w.startValue) },
          end: { date: [...ends][0]!, value: sum((w) => w.endValue) },
          valueAt: (date) => {
            const values = series.windows.map((w) => series.valueAt(w.productId, date));
            return values.some((v) => v === null) ? null : exactSum(values as number[]);
          },
          principal: flows.filter((f) => PRINCIPAL.has(f.kind)),
          income: flows.filter((f) => !PRINCIPAL.has(f.kind)),
        });
  return {
    gainMinor: exactSum(cash.map((c) => c.amount)),
    xirr: xirr(cash),
    twr: twrResult,
  };
}
function components(flows: Cf[]) {
  const total = (kinds: CfKind[], sign = 1) =>
    exactSum(flows.filter((f) => kinds.includes(f.kind)).map((f) => sign * f.amount));
  return {
    ownContributionsMinor: total(['contribution'], -1),
    thirdPartyContributionsMinor: total(['third_party'], -1),
    withdrawalsMinor: total(['withdrawal']),
    internalInMinor: total(['internal_in'], -1),
    internalOutMinor: total(['internal_out']),
    payoutsMinor: total(['payout']),
    costsOutsideMinor: total(['cost_outside'], -1),
    feesAddedBackBeforeFeesMinor: total(['fee_added_back']),
  };
}
/** Přesun mezi dvěma produkty výběru, pokud spadá do období obou, je uvnitř portfolia a vynechá se. */
function boundaryFlows(windows: Window[], flows: Cf[]) {
  const byId = new Map(windows.map((w) => [w.productId, w]));
  return flows.filter((f) => {
    const counter = f.counterProductId ? byId.get(f.counterProductId) : undefined;
    return !(counter && f.date > counter.startDate && f.date <= counter.endDate);
  });
}

type Reconstruction = 'full' | 'partial' | 'unavailable';
const RECONSTRUCTION_ORDER: Reconstruction[] = ['full', 'partial', 'unavailable'];
const worst = (states: Reconstruction[]) =>
  RECONSTRUCTION_ORDER[Math.max(0, ...states.map((s) => RECONSTRUCTION_ORDER.indexOf(s)))]!;

const INTERNAL_COST_TYPES: FeeType[] = ['ongoing', 'management', 'performance'];
const UNAVAILABLE_XIRR = { status: 'incomplete_data', annualRate: null } as const;
const UNAVAILABLE_TWR = { status: 'unavailable', reason: 'incomplete_data' } as const;

type ProductRow = {
  id: string;
  name: string;
  currency: string;
  account_id: string | null;
  closed_at: string | null;
};
type ValuationRow = {
  id: string;
  product_id: string;
  as_of: string;
  value: number;
  conflicting_sources: number;
  unreviewed_sources: number;
};

export type ReturnsInput = {
  productIds?: string[] | undefined;
  from: string;
  to: string;
  currency?: string | undefined;
  annuityPercent?: string | undefined;
  annuityWithholdingPercent?: string | undefined;
  /** Přehled RFIN-43: přidá k produktům a agregátům podklady grafu (snímky, započtené toky, náklady). */
  includeSeries?: boolean | undefined;
};

export type SeriesFlow = {
  date: string;
  /** Znaménko investora: vklad záporně, výběr a výplata kladně, náklad mimo portfolio záporně. */
  amountMinor: number;
  kind: Exclude<CfKind, 'fee_added_back'>;
  productId: string;
  counterProductId: string | null;
};
export type SeriesPoint =
  | { date: string; valueMinor: number; gap: false }
  | {
      date: string;
      valueMinor: null;
      gap: true;
      reason: 'snapshot_conflict' | 'snapshot_missing' | 'snapshot_invalid';
    };
export type SeriesCost = {
  date: string;
  amountMinor: number;
  currency: string;
  feeType: string;
};
const seriesFlows = (flows: Cf[]): SeriesFlow[] =>
  flows
    .filter((f): f is Cf & { kind: SeriesFlow['kind'] } => !f.beforeFeesOnly)
    .map((f) => ({
      date: f.date,
      amountMinor: f.amount,
      kind: f.kind,
      productId: f.productId,
      counterProductId: f.counterProductId ?? null,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

/** Výnos produktů a portfolia za období po a před poplatky. Hranici portfolia tvoří vybrané produkty. */
export async function investmentReturns(scope: TenantScope, input: ReturnsInput) {
  scope.require('investments', 'read');
  const { from, to } = input;
  if (!from || !to) throw new ToolError('Období od/do je povinné.');
  period(from, to);
  if (daysBetween(from, to) > MAX_PERIOD_DAYS)
    throw new ToolError(`Období je nejvýš ${MAX_PERIOD_DAYS} dní. Zužte období.`);
  if (input.annuityWithholdingPercent !== undefined && input.annuityPercent === undefined)
    throw new ToolError('Srážka renty vyžaduje i procento renty.');

  let products: ProductRow[];
  if (input.productIds) {
    const ids = input.productIds;
    if (!ids.length || ids.length > MAX_PRODUCTS || new Set(ids).size !== ids.length)
      throw investmentError();
    products = (
      await scope
        .prepare(
          'SELECT id,name,currency,account_id,closed_at FROM investment_products WHERE tenant_id=?1 AND id IN (SELECT value FROM json_each(?2)) ORDER BY name,id',
          JSON.stringify(ids),
        )
        .all<ProductRow>()
    ).results;
    if (products.length !== ids.length) throw investmentError();
  } else {
    // Bez výslovného výběru všechny produkty, které na začátku období ještě nebyly uzavřené.
    products = (
      await scope
        .prepare(
          `SELECT id,name,currency,account_id,closed_at FROM investment_products WHERE tenant_id=?1 AND (closed_at IS NULL OR closed_at>=?2) ORDER BY name,id LIMIT ${MAX_PRODUCTS + 1}`,
          from,
        )
        .all<ProductRow>()
    ).results;
    if (products.length > MAX_PRODUCTS)
      throw new ToolError(`Víc než ${MAX_PRODUCTS} produktů. Vyberte produkty (productIds).`);
  }
  if (input.currency) products = products.filter((p) => p.currency === input.currency);
  const ids = products.map((p) => p.id);
  const lookback = addDays(from, -START_LOOKBACK_DAYS);

  const [valuationResult, flowResult, linkedCostResult] = ids.length
    ? await scope.batch([
        scope.prepare(
          `SELECT v.id,v.product_id,v.as_of,v.value,${SNAPSHOT_CONFLICT_COLUMNS} FROM valuations v JOIN investment_products p ON p.tenant_id=v.tenant_id AND p.id=v.product_id WHERE v.tenant_id=?1 AND v.product_id IN (SELECT value FROM json_each(?2)) AND v.currency=p.currency AND v.selected=1 AND v.state='valid' AND v.value IS NOT NULL AND v.as_of>=?3 AND v.as_of<=?4 ORDER BY v.product_id,v.as_of,v.id LIMIT ${MAX_ROWS + 1}`,
          JSON.stringify(ids),
          lookback,
          to,
        ),
        scope.prepare(
          `SELECT f.id,f.occurred_at,f.currency,f.allocations,f.verification,f.evidence_state,(SELECT group_concat(t.account_id) FROM transactions t WHERE t.tenant_id=f.tenant_id AND t.id IN (f.transaction_id,f.pair_transaction_id)) AS bank_accounts,${bankContextConflict('f')} AS bank_context_conflict FROM investment_flows f WHERE f.tenant_id=?1 AND f.occurred_at>?2 AND f.occurred_at<=?3 ORDER BY f.occurred_at,f.id LIMIT ${MAX_ROWS + 1}`,
          lookback,
          to,
        ),
        scope.prepare(
          `SELECT c.flow_id,c.product_id,c.fee_type,c.charge_method FROM investment_costs c WHERE c.tenant_id=?1 AND c.flow_id IN (SELECT f.id FROM investment_flows f WHERE f.tenant_id=?1 AND f.occurred_at>?2 AND f.occurred_at<=?3) LIMIT ${MAX_ROWS + 1}`,
          lookback,
          to,
        ),
      ])
    : [undefined, undefined, undefined];
  const valuationRows = (valuationResult?.results ?? []) as ValuationRow[];
  // Graf RFIN-43: vybrané snímky bez hodnoty (chybějící/neplatné) jsou mezery; vstupy výpočtu nemění.
  const unusableRows =
    input.includeSeries && ids.length
      ? (
          await scope
            .prepare(
              `SELECT v.product_id,v.as_of,v.state FROM valuations v JOIN investment_products p ON p.tenant_id=v.tenant_id AND p.id=v.product_id WHERE v.tenant_id=?1 AND v.product_id IN (SELECT value FROM json_each(?2)) AND v.currency=p.currency AND v.selected=1 AND v.state IN ('missing','invalid') AND v.as_of>=?3 AND v.as_of<=?4 ORDER BY v.product_id,v.as_of LIMIT ${MAX_ROWS + 1}`,
              JSON.stringify(ids),
              lookback,
              to,
            )
            .all<{ product_id: string; as_of: string; state: string }>()
        ).results
      : [];
  const flowRows = (flowResult?.results ?? []) as Row[];
  const linkedCostRows = (linkedCostResult?.results ?? []) as Row[];
  // Doložený způsob úhrady nákladů navázaných na alokaci fee/tax toku (RFIN-41 `flowId`).
  const linkedCosts = new Map<string, Set<string | null>>();
  for (const r of linkedCostRows) {
    const key = `${String(r.flow_id)}|${String(r.product_id)}|${r.fee_type === 'tax' ? 'tax' : 'fee'}`;
    const methods = linkedCosts.get(key) ?? new Set();
    methods.add((r.charge_method as string | null) ?? null);
    linkedCosts.set(key, methods);
  }
  if (
    valuationRows.length > MAX_ROWS ||
    flowRows.length > MAX_ROWS ||
    linkedCostRows.length > MAX_ROWS ||
    unusableRows.length > MAX_ROWS
  )
    throw new ToolError('Příliš mnoho ocenění nebo toků v období. Zužte období nebo výběr.');

  type State = {
    product: ProductRow;
    reasons: Set<string>;
    warnings: Set<string>;
    start: ValuationRow | null;
    end: ValuationRow | null;
    valuations: Map<string, ValuationRow>;
    flows: Cf[];
    flowIds: Set<string>;
    ineligibleFlows: number;
    unlinkedOutsideCostFlows: Set<string>;
    unlinkedInsideFeeFlows: Set<string>;
    reconstructionReasons: Set<string>;
    reconstructionBlockers: Set<string>;
    feeTypesWithoutDocumentedCost: string[];
    costRecordCount: number;
    estimates: unknown[];
    costCoverage: string | null;
    costSummary: ReturnType<typeof summarizeCosts> | null;
  };
  const states = new Map<string, State>();
  for (const product of products) {
    const valuations = valuationRows.filter((v) => v.product_id === product.id);
    const start =
      valuations.filter((v) => v.as_of >= lookback && v.as_of <= from).at(-1) ??
      valuations.find((v) => v.as_of > from) ??
      null;
    const end = start ? (valuations.filter((v) => v.as_of > start.as_of).at(-1) ?? null) : null;
    const reasons = new Set<string>();
    if (!start) reasons.add('missing_start_valuation');
    else if (!end) {
      if (from === to) reasons.add('zero_length_period');
      else {
        // Jediné ocenění uvnitř období nemůže být počátkem ani koncem.
        if (start.as_of > from) reasons.add('missing_start_valuation');
        reasons.add('missing_end_valuation');
      }
    }
    for (const v of [start, end])
      if (v && isOpenConflict(v.conflicting_sources, v.unreviewed_sources))
        reasons.add('snapshot_conflict');
    states.set(product.id, {
      product,
      reasons,
      warnings: new Set(),
      start,
      end,
      valuations: new Map(
        valuations
          .filter((v) => !isOpenConflict(v.conflicting_sources, v.unreviewed_sources))
          .map((v) => [v.as_of, v]),
      ),
      flows: [],
      flowIds: new Set(),
      ineligibleFlows: 0,
      unlinkedOutsideCostFlows: new Set(),
      unlinkedInsideFeeFlows: new Set(),
      reconstructionReasons: new Set(),
      reconstructionBlockers: new Set(),
      feeTypesWithoutDocumentedCost: [],
      costRecordCount: 0,
      estimates: [],
      costCoverage: null,
      costSummary: null,
    });
  }
  const inWindow = (s: State, date: string) =>
    s.start !== null && s.end !== null && date > s.start.as_of && date <= s.end.as_of;

  const feeAllocations: { state: State; flowId: string; inside: boolean }[] = [];
  for (const row of flowRows) {
    const date = String(row.occurred_at);
    const allocations = (JSON.parse(String(row.allocations)) as Allocation[]).map((a) => ({
      ...a,
      currency: a.currency ?? String(row.currency),
      counterCurrency: a.counterCurrency ?? a.currency ?? String(row.currency),
    }));
    const involved = new Set<string>();
    for (const a of allocations) {
      involved.add(a.productId);
      if (a.counterProductId) involved.add(a.counterProductId);
    }
    const eligible =
      row.verification === 'verified' &&
      row.evidence_state === 'complete' &&
      !Number(row.bank_context_conflict);
    for (const id of involved) {
      const s = states.get(id);
      if (!s || !inWindow(s, date)) continue;
      if (!eligible) {
        s.ineligibleFlows++;
        s.reasons.add('unverified_or_incomplete_flows');
        continue;
      }
      const flowId = String(row.id);
      s.flowIds.add(flowId);
      // Náklad stržený z účtu produktu už je v hodnotě ocenění.
      const bankEvidence = String(row.bank_accounts ?? '') !== '';
      const bankInside =
        s.product.account_id !== null &&
        String(row.bank_accounts ?? '')
          .split(',')
          .includes(s.product.account_id);
      const push = (
        amount: number | null | undefined,
        currency: string,
        cf: Omit<Cf, 'date' | 'productId'>,
      ) => {
        if (amount === null || amount === undefined) return s.reasons.add('unresolved_allocation');
        if (currency !== s.product.currency) return s.reasons.add('flow_currency_mismatch');
        s.flows.push({ ...cf, amount: cf.amount * amount, date, productId: id });
      };
      for (const a of allocations) {
        if (a.kind === 'internal_transfer') {
          if (a.productId === id)
            push(a.amountMinor, a.currency, {
              kind: 'internal_out',
              amount: 1,
              counterProductId: a.counterProductId!,
            });
          if (a.counterProductId === id)
            push(a.counterAmountMinor ?? a.amountMinor, a.counterCurrency, {
              kind: 'internal_in',
              amount: -1,
              counterProductId: a.productId,
            });
          continue;
        }
        if (a.productId !== id) continue;
        switch (a.kind) {
          case 'principal_deposit':
            push(a.amountMinor, a.currency, { kind: 'contribution', amount: -1 });
            break;
          case 'third_party':
            push(a.amountMinor, a.currency, { kind: 'third_party', amount: -1 });
            break;
          case 'principal_withdrawal':
            push(a.amountMinor, a.currency, { kind: 'withdrawal', amount: 1 });
            break;
          case 'dividend':
          case 'interest':
          case 'coupon':
            push(a.amountMinor, a.currency, { kind: 'payout', amount: 1 });
            break;
          case 'fee':
          case 'tax':
          case 'insurance_risk': {
            // Způsob úhrady z navázaného nákladu má přednost před pravidlem podle účtu; s bankovním
            // pohybem se ale musí shodovat, jinak se nehádá. Víc navázaných nákladů na jednu alokaci
            // dnes brání unikátní index migrace 0038; kontrola rozporu je pojistka.
            const documented = [
              ...(a.kind === 'insurance_risk'
                ? []
                : (linkedCosts.get(`${flowId}|${id}|${a.kind === 'tax' ? 'tax' : 'fee'}`) ?? [])),
            ].filter((m): m is string => m !== null);
            if (new Set(documented).size > 1) {
              s.reasons.add('linked_cost_charge_method_conflict');
              break;
            }
            let inside = bankInside;
            if (documented.length) {
              const documentedInside = documented[0] !== 'paid_outside';
              if (bankEvidence && documentedInside !== bankInside) {
                s.reasons.add('linked_cost_contradicts_bank');
                break;
              }
              inside = documentedInside;
            }
            if (inside) {
              if (a.kind === 'fee') {
                push(a.amountMinor, a.currency, {
                  kind: 'fee_added_back',
                  amount: 1,
                  beforeFeesOnly: true,
                });
                feeAllocations.push({ state: s, flowId, inside: true });
              }
            } else {
              push(a.amountMinor, a.currency, {
                kind: 'cost_outside',
                amount: -1,
                feeLike: a.kind === 'fee',
              });
              if (a.kind !== 'insurance_risk')
                feeAllocations.push({ state: s, flowId, inside: false });
            }
            break;
          }
          case 'unresolved':
            s.reasons.add('unresolved_allocation');
            break;
          default:
            // Reinvestice a nákup uvnitř účtu zůstávají v portfoliu.
            break;
        }
      }
    }
  }

  // Náklady RFIN-41 za období (start, konec] každého produktu, jednou dávkou.
  const costed = [...states.values()].filter((s) => s.start && s.end);
  const costResults = costed.length
    ? await scope.batch(
        costed.flatMap((s) =>
          costStatements(scope, s.product, addDays(s.start!.as_of, 1), s.end!.as_of),
        ),
      )
    : [];
  costed.forEach((s, i) => {
    const wFrom = addDays(s.start!.as_of, 1),
      wTo = s.end!.as_of;
    const { feeRates, records } = costInputs(costResults.slice(i * 3, i * 3 + 3));
    const summary = summarizeCosts(records, wFrom, wTo);
    s.costCoverage = summary.coverage.state;
    s.costSummary = summary;
    s.estimates = summary.estimates.map((e) => ({
      currency: e.currency,
      totalExTaxMinor: e.totalExTaxMinor,
      taxMinor: e.taxMinor,
      alreadyInValueMinor: e.alreadyInValueMinor,
      paidOutsideMinor: e.paidOutsideMinor,
      amountsComplete: e.amountsComplete,
    }));
    const linkedFlows = new Set([
      ...records.map((r) => r.flowId).filter((id): id is string => !!id),
      ...linkedCostRows.filter((r) => r.product_id === s.product.id).map((r) => String(r.flow_id)),
    ]);
    for (const f of feeAllocations.filter((x) => x.state === s && !linkedFlows.has(x.flowId)))
      (f.inside ? s.unlinkedInsideFeeFlows : s.unlinkedOutsideCostFlows).add(f.flowId);
    const parent = new Map(summary.records.map((r) => [r.id, r.parentId]));
    const descendsFrom = (id: string, ancestor: string) => {
      for (let p = parent.get(id); p; p = parent.get(p)) if (p === ancestor) return true;
      return false;
    };
    let outsideRecords = 0,
      addedBack = 0;
    for (const r of summary.records) {
      // Náklad zaplacený mimo portfolio, jehož částku nelze započítat, znemožní výsledek po nákladech.
      if (r.chargeMethod === 'paid_outside' && !r.flowId && r.certainty !== 'estimate') {
        if (r.status === 'unknown' || (r.status === 'counted' && r.amountMinor === null))
          s.reasons.add('cost_outside_amount_unknown');
        else if (['conflict', 'needs_review', 'partial_period'].includes(r.status))
          s.reasons.add('cost_outside_not_countable');
      }
      if (r.certainty !== 'actual' || r.status !== 'counted') continue;
      s.costRecordCount++;
      // Náklad navázaný na tok je už v toku a znovu se neodečte ani nepřičte.
      if (r.flowId) continue;
      const isTax = r.feeType === 'tax';
      if (r.amountMinor === null) {
        if (!isTax) s.reconstructionReasons.add('percent_only_cost');
        continue;
      }
      const linked = exactSum(
        summary.records
          .filter((d) => d.flowId && d.amountMinor !== null && descendsFrom(d.id, r.id))
          .map((d) => d.amountMinor!),
      );
      const amount = Math.max(0, exactSum([r.amountMinor, -linked]));
      if (!amount) continue;
      if (r.currency !== s.product.currency) {
        if (r.chargeMethod === 'paid_outside') s.reasons.add('cost_currency_mismatch');
        else if (!isTax) s.reconstructionReasons.add('cost_currency_mismatch');
        continue;
      }
      if (r.chargeMethod === 'paid_outside') {
        outsideRecords++;
        s.flows.push({
          date: r.periodTo,
          amount: -amount,
          kind: 'cost_outside',
          productId: s.product.id,
          feeLike: !isTax,
        });
      } else if (r.chargeMethod === null) {
        s.warnings.add('cost_charge_method_unknown');
        if (!isTax) s.reconstructionReasons.add('cost_charge_method_unknown');
      } else if (!isTax) {
        addedBack++;
        s.flows.push({
          date: r.periodTo,
          amount,
          kind: 'fee_added_back',
          productId: s.product.id,
          beforeFeesOnly: true,
        });
      }
    }
    if (outsideRecords && s.unlinkedOutsideCostFlows.size)
      s.reasons.add('cost_possibly_double_counted');
    if (addedBack && s.unlinkedInsideFeeFlows.size)
      s.reconstructionBlockers.add('cost_possibly_double_counted');
    if (summary.coverage.hasConflict) s.reconstructionReasons.add('cost_conflict');
    if (summary.coverage.needsReview) s.reconstructionReasons.add('cost_needs_review');
    if (summary.coverage.actualCoverage !== 'full')
      s.reconstructionReasons.add('cost_coverage_incomplete');
    for (const type of INTERNAL_COST_TYPES) {
      const material = rateSegments(feeRates, type, wFrom, wTo).some(({ selection: sel }) =>
        sel.state === 'unknown' || sel.state === 'conflict'
          ? true
          : sel.state === 'known' &&
            sel.rate.chargeMethod !== 'paid_outside' &&
            ((sel.effectivePercent !== null && sel.effectivePercent !== '0') ||
              (sel.effectiveAmountMinor !== null && sel.effectiveAmountMinor !== 0)),
      );
      const documented = summary.records.some(
        (r) =>
          r.certainty === 'actual' &&
          (r.status === 'counted' || r.status === 'within_summary') &&
          (r.feeType === type || (type !== 'ongoing' && r.feeType === 'total')),
      );
      if (material && !documented) s.feeTypesWithoutDocumentedCost.push(type);
    }
    if (s.feeTypesWithoutDocumentedCost.length)
      s.reconstructionReasons.add('internal_costs_not_documented');
  });

  const windowOf = (s: State): Window => ({
    productId: s.product.id,
    startDate: s.start!.as_of,
    startValue: minor(s.start!.value)!,
    endDate: s.end!.as_of,
    endValue: minor(s.end!.value)!,
  });
  const known = (s: State) => s.reasons.size === 0;
  const reconstructionOf = (s: State): Reconstruction =>
    !known(s) || s.reconstructionBlockers.size
      ? 'unavailable'
      : s.reconstructionReasons.size
        ? 'partial'
        : 'full';
  const valueAt = (productId: string, date: string) => {
    const v = states.get(productId)?.valuations.get(date);
    return v ? minor(v.value) : null;
  };

  // Podklady grafu RFIN-43: jen skutečné snímky (rozpor = mezera), toky a náklady už započtené výše.
  const productSeries = (s: State, flowsComplete: boolean) => {
    const summary = s.costSummary;
    return {
      points: [
        ...valuationRows
          .filter((v) => v.product_id === s.product.id && v.as_of >= (s.start?.as_of ?? from))
          .map((v): SeriesPoint =>
            isOpenConflict(v.conflicting_sources, v.unreviewed_sources)
              ? { date: v.as_of, valueMinor: null, gap: true, reason: 'snapshot_conflict' }
              : { date: v.as_of, valueMinor: minor(v.value)!, gap: false },
          ),
        ...unusableRows
          .filter((v) => v.product_id === s.product.id && v.as_of >= (s.start?.as_of ?? from))
          .map((v): SeriesPoint => ({
            date: v.as_of,
            valueMinor: null,
            gap: true,
            reason: v.state === 'missing' ? 'snapshot_missing' : 'snapshot_invalid',
          })),
      ].sort((a, b) => a.date.localeCompare(b.date)),
      flowsComplete,
      flows: flowsComplete ? seriesFlows(s.flows) : [],
      costs: {
        window: summary ? { from: summary.from, to: summary.to } : null,
        actual: summary?.actual ?? [],
        estimates: summary?.estimates ?? [],
        coverage: summary?.coverage ?? null,
        countedActual: (summary?.records ?? [])
          .filter(
            (r) => r.certainty === 'actual' && r.status === 'counted' && r.amountMinor !== null,
          )
          .map((r): SeriesCost => ({
            date: r.periodTo,
            amountMinor: r.amountMinor!,
            currency: r.currency,
            feeType: r.feeType,
          })),
      },
    };
  };

  const productResults = [...states.values()].map((s) => {
    const ok = known(s);
    const reconstruction = reconstructionOf(s);
    const series: Series | null = ok ? { windows: [windowOf(s)], flows: s.flows, valueAt } : null;
    const after = series ? evaluate(series, 'after') : null;
    const before = series && reconstruction !== 'unavailable' ? evaluate(series, 'before') : null;
    const startMinor = s.start ? minor(s.start.value) : null,
      endMinor = s.end ? minor(s.end.value) : null;
    return {
      productId: s.product.id,
      name: s.product.name,
      currency: s.product.currency,
      closedAt: s.product.closed_at,
      status: ok ? ('known' as const) : ('incomplete' as const),
      reasons: [...s.reasons],
      warnings: [...s.warnings],
      period: {
        requestedFrom: from,
        requestedTo: to,
        valuationFrom: s.start?.as_of ?? null,
        valuationTo: s.end?.as_of ?? null,
        days: s.start && s.end ? daysBetween(s.start.as_of, s.end.as_of) : null,
        matchesRequestedFrom: s.start?.as_of === from,
        matchesRequestedTo: s.end?.as_of === to,
        flowsWindow: 'after_start_valuation_through_end_valuation',
      },
      values: {
        startMinor,
        endMinor,
        valueChangeMinor:
          startMinor !== null && endMinor !== null ? exactSum([endMinor, -startMinor]) : null,
        valueChangeIsReturn: false,
      },
      flows: components(s.flows),
      sources: {
        startValuationId: s.start?.id ?? null,
        endValuationId: s.end?.id ?? null,
        twrValuationIds:
          after?.twr.status === 'ok'
            ? after.twr.valuationDates.map((d) => s.valuations.get(d)?.id ?? null)
            : [],
        recordedFlowCount: s.flowIds.size,
        unverifiedOrIncompleteFlowCount: s.ineligibleFlows,
        countedCostRecordCount: s.costRecordCount,
      },
      afterFees: {
        gainMinor: after?.gainMinor ?? null,
        xirr: after?.xirr ?? UNAVAILABLE_XIRR,
        twr: after?.twr ?? UNAVAILABLE_TWR,
      },
      beforeFees: {
        reconstruction,
        reasons: [...s.reconstructionBlockers, ...s.reconstructionReasons],
        feeTypesWithoutDocumentedCost: s.feeTypesWithoutDocumentedCost,
        costCoverage: s.costCoverage,
        gainMinor: before?.gainMinor ?? null,
        xirr: before?.xirr ?? UNAVAILABLE_XIRR,
        twr: before?.twr ?? UNAVAILABLE_TWR,
      },
      estimatedCostsNotIncluded: s.estimates,
      ...(input.includeSeries ? { series: productSeries(s, ok) } : {}),
    };
  });

  const aggregate = (
    group: State[],
    convert: ((amount: number, currency: string, date: string) => number | null) | null,
  ) => {
    const incomplete = group.filter((s) => !known(s)).map((s) => s.product.id);
    const reconstruction = worst(group.map(reconstructionOf));
    const base = {
      productIds: group.map((s) => s.product.id),
      valuationFromRange: null as [string, string] | null,
      valuationToRange: null as [string, string] | null,
      valuationsSimultaneous: false,
    };
    if (incomplete.length || !group.length)
      return {
        ...base,
        status: 'incomplete' as const,
        reasons: ['product_incomplete'],
        incompleteProductIds: incomplete,
        missingRates: [] as { currency: string; date: string }[],
        values: null,
        flows: null,
        afterFees: { gainMinor: null, xirr: UNAVAILABLE_XIRR, twr: UNAVAILABLE_TWR },
        beforeFees: {
          reconstruction: 'unavailable' as Reconstruction,
          gainMinor: null,
          xirr: UNAVAILABLE_XIRR,
          twr: UNAVAILABLE_TWR,
        },
      };
    const rawWindows = group.map(windowOf);
    const rawFlows = boundaryFlows(
      rawWindows,
      group.flatMap((s) => s.flows),
    );
    const missingRates = new Map<string, { currency: string; date: string }>();
    const currencyOf = new Map(group.map((s) => [s.product.id, s.product.currency]));
    const conv = (amount: number, productId: string, date: string) => {
      if (!convert) return amount;
      const currency = currencyOf.get(productId)!;
      const value = convert(amount, currency, date);
      if (value === null) missingRates.set(`${currency}|${date}`, { currency, date });
      return value ?? 0;
    };
    const windows = rawWindows.map((w) => ({
      ...w,
      startValue: conv(w.startValue, w.productId, w.startDate),
      endValue: conv(w.endValue, w.productId, w.endDate),
    }));
    const flows = rawFlows.map((f) => ({ ...f, amount: conv(f.amount, f.productId, f.date) }));
    const series: Series = {
      windows,
      flows,
      valueAt: (productId, date) => {
        const v = valueAt(productId, date);
        if (v === null || !convert) return v;
        return convert(v, currencyOf.get(productId)!, date);
      },
    };
    const sortedStarts = windows.map((w) => w.startDate).sort(),
      sortedEnds = windows.map((w) => w.endDate).sort();
    const frame = {
      ...base,
      valuationFromRange: [sortedStarts[0]!, sortedStarts.at(-1)!] as [string, string],
      valuationToRange: [sortedEnds[0]!, sortedEnds.at(-1)!] as [string, string],
      valuationsSimultaneous:
        sortedStarts[0] === sortedStarts.at(-1) && sortedEnds[0] === sortedEnds.at(-1),
    };
    if (missingRates.size)
      return {
        ...frame,
        status: 'incomplete' as const,
        reasons: ['missing_fx_rate'],
        incompleteProductIds: [],
        missingRates: [...missingRates.values()].slice(0, 50),
        values: null,
        flows: null,
        afterFees: { gainMinor: null, xirr: UNAVAILABLE_XIRR, twr: UNAVAILABLE_TWR },
        beforeFees: {
          reconstruction: 'unavailable' as Reconstruction,
          gainMinor: null,
          xirr: UNAVAILABLE_XIRR,
          twr: UNAVAILABLE_TWR,
        },
      };
    const after = evaluate(series, 'after');
    const before = reconstruction !== 'unavailable' ? evaluate(series, 'before') : null;
    return {
      ...frame,
      status: 'known' as const,
      reasons: [] as string[],
      incompleteProductIds: [] as string[],
      missingRates: [] as { currency: string; date: string }[],
      values: {
        startMinor: exactSum(windows.map((w) => w.startValue)),
        endMinor: exactSum(windows.map((w) => w.endValue)),
        valueChangeIsReturn: false,
      },
      flows: components(flows),
      ...(input.includeSeries && !convert ? { seriesFlows: seriesFlows(rawFlows) } : {}),
      afterFees: after,
      beforeFees: {
        reconstruction,
        gainMinor: before?.gainMinor ?? null,
        xirr: before?.xirr ?? UNAVAILABLE_XIRR,
        twr: before?.twr ?? UNAVAILABLE_TWR,
      },
    };
  };

  const all = [...states.values()];
  const currencies = [...new Set(all.map((s) => s.product.currency))].sort();
  const byCurrency = currencies.map((currency) => ({
    currency,
    ...aggregate(
      all.filter((s) => s.product.currency === currency),
      null,
    ),
  }));

  let combinedCzk = null;
  if (all.length && (currencies.length > 1 || currencies[0] !== 'CZK')) {
    const dates = all.flatMap((s) =>
      s.start && s.end
        ? [s.start.as_of, s.end.as_of, ...s.flows.map((f) => f.date), ...s.valuations.keys()]
        : [],
    );
    const foreign = currencies.filter((c) => c !== 'CZK');
    const sortedDates = [...dates].sort();
    const rates =
      foreign.length && sortedDates.length
        ? // Kurzy ČNB jsou veřejná data bez tenant_id; podmínka na rodinu jen splní kontrakt TenantScope.
          (
            await scope
              .prepare(
                `SELECT currency, rate_date, czk_per_unit FROM fx_rates
                 WHERE currency IN (SELECT value FROM json_each(?2)) AND rate_date >= ?3 AND rate_date <= ?4
                   AND EXISTS (SELECT 1 FROM memberships WHERE tenant_id = ?1)`,
                JSON.stringify(foreign),
                addDays(sortedDates[0]!, -MAX_RATE_AGE_DAYS),
                sortedDates.at(-1)!,
              )
              .all<FxRate>()
          ).results
        : [];
    const usedRates = new Map<string, { currency: string; rateDate: string; czkPerUnit: number }>();
    combinedCzk = {
      currency: 'CZK',
      convertedFrom: currencies,
      method: 'cnb_rate_at_each_flow_and_valuation_date',
      ...aggregate(all, (amount, currency, date) => {
        if (currency === 'CZK') return amount;
        const rate = rateAt(rates, currency, date);
        if (!rate) return null;
        usedRates.set(`${currency}|${rate.rateDate}`, { currency, ...rate });
        return Number(toCzk(BigInt(amount), currency, rate.czkPerUnit));
      }),
      ratesUsed: [] as { currency: string; rateDate: string; czkPerUnit: number }[],
    };
    combinedCzk.ratesUsed = [...usedRates.values()]
      .sort((a, b) => a.currency.localeCompare(b.currency) || a.rateDate.localeCompare(b.rateDate))
      .slice(0, 200);
  }

  const annuity =
    input.annuityPercent === undefined
      ? null
      : currencies.map((currency) => {
          const withValue = all.filter((s) => s.product.currency === currency && s.end);
          return {
            ...annuityScenario(
              exactSum(withValue.map((s) => minor(s.end!.value)!)),
              currency,
              input.annuityPercent!,
              input.annuityWithholdingPercent,
            ),
            valuationDates: [...new Set(withValue.map((s) => s.end!.as_of))].sort(),
            productsWithoutValuation: all
              .filter((s) => s.product.currency === currency && !s.end)
              .map((s) => s.product.id),
          };
        });

  return {
    from,
    to,
    productIds: ids,
    currencyFilter: input.currency ?? null,
    products: productResults,
    portfolio: { byCurrency, combinedCzk },
    annuityScenario: annuity,
    methodology: {
      boundary: 'selected_products',
      startValuation: `last_selected_valid_valuation_within_${START_LOOKBACK_DAYS}_days_before_from_else_first_in_period`,
      endValuation: 'last_selected_valid_valuation_until_to',
      flowsWindow: 'after_start_valuation_through_end_valuation',
      eligibleFlows: 'verified_complete_without_bank_conflict',
      dayCount: 'ACT/365',
      xirrInterval: XIRR_INTERVAL,
      xirrSolver: 'grid_bracketing_newton_bisection',
      twr: 'valuation_required_on_each_principal_flow_date',
      afterFees: 'documented_values_flows_and_actual_costs_paid_outside',
      beforeFees: 'actual_documented_fees_added_back_taxes_kept',
      currency: 'product_currency_czk_only_via_cnb_rate_per_date',
    },
    historyCoverageVerified: false,
    estimatesIncludedInResults: false,
    isInvestmentAdvice: false,
  };
}
