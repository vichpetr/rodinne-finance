import {
  counterpartyKey,
  DAY_TOLERANCE,
  dayNumber,
  INTERVAL_MONTHS,
  INTERVALS,
  shiftMonths,
  type Interval,
} from '../recurrence/detect';

/**
 * Očekávané platby a párování předplatných (RFIN-32) bez přístupu k datům. Očekávání se vždy počítá
 * z definice, nikdy se neukládá a není to zaplacený pohyb. Kontrakt v docs/subscriptions.md.
 */
export const FREQUENCIES = INTERVALS;
export type Frequency = Interval;
export type Status = 'active' | 'paused' | 'ended';
export type Pause = { from: string; to: string | null };
export type Price = { id: string; validFrom: string; amount: number; currency: string };
export type Terms = {
  frequency: Frequency;
  validFrom: string;
  validTo: string | null;
  status: Status;
  pauses: Pause[];
  prices: Price[];
};
export type Expectation = {
  period: string;
  amount: number | null;
  currency: string | null;
  priceId: string | null;
};

/** Nejvýš tolik období v jednom výpočtu (20 let měsíčně). */
export const MAX_PERIODS = 240;
const MAX_STEPS = 2400;
const DAY_MS = 86_400_000;

export function addDays(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * DAY_MS).toISOString().slice(0, 10);
}

export function periodDate(terms: Pick<Terms, 'frequency' | 'validFrom'>, index: number): string {
  // Vždy od první splatnosti, aby se konec měsíce neztrácel postupným ořezáváním.
  return shiftMonths(terms.validFrom, index * INTERVAL_MONTHS[terms.frequency]);
}

/** Splatnost je očekávaná uvnitř platnosti a mimo přerušení; ukončené bez data konce nic neočekává. */
export function isExpected(terms: Terms, date: string): boolean {
  if (date < terms.validFrom) return false;
  if (terms.validTo !== null && date > terms.validTo) return false;
  if (terms.status === 'ended' && terms.validTo === null) return false;
  if (terms.status === 'paused' && !terms.pauses.some((p) => p.to === null)) return false;
  return !terms.pauses.some((p) => date >= p.from && (p.to === null || date < p.to));
}

export function priceAt(prices: Price[], date: string): Price | null {
  let best: Price | null = null;
  for (const p of prices)
    if (p.validFrom <= date && (!best || p.validFrom > best.validFrom)) best = p;
  return best;
}

/** Očekávaná období se splatností v intervalu [from, to], nejvýš posledních MAX_PERIODS (pro zobrazení). */
export function expectations(terms: Terms, from: string, to: string): Expectation[] {
  return allExpectations(terms, from, to, MAX_STEPS).slice(-MAX_PERIODS);
}

/** Všechna očekávaná období v [from, to] bez omezení počtu; pro peněžní součty (vyúčtování). */
export function allExpectations(
  terms: Terms,
  from: string,
  to: string,
  maxSteps = Infinity,
): Expectation[] {
  const out: Expectation[] = [];
  for (let i = 0; i < maxSteps; i++) {
    const period = periodDate(terms, i);
    if (period > to) break;
    if (period < from || !isExpected(terms, period)) continue;
    const price = priceAt(terms.prices, period);
    out.push({
      period,
      amount: price?.amount ?? null,
      currency: price?.currency ?? null,
      priceId: price?.id ?? null,
    });
  }
  return out;
}

/** Nejbližší další očekávaná splatnost po dni `after`; přerušené či ukončené předplatné žádnou nemá. */
export function nextDue(terms: Terms, after: string): Expectation | null {
  if (terms.status !== 'active') return null;
  for (let i = 0; i < MAX_STEPS; i++) {
    const period = periodDate(terms, i);
    if (terms.validTo !== null && period > terms.validTo) return null;
    if (period <= after || !isExpected(terms, period)) continue;
    const price = priceAt(terms.prices, period);
    return {
      period,
      amount: price?.amount ?? null,
      currency: price?.currency ?? null,
      priceId: price?.id ?? null,
    };
  }
  return null;
}

/** Je datum splatností některého období (bez ohledu na přerušení)? */
export function isPeriod(terms: Terms, date: string): boolean {
  for (let i = 0; i < MAX_STEPS; i++) {
    const period = periodDate(terms, i);
    if (period === date) return true;
    if (period > date) return false;
  }
  return false;
}

export function matchWindow(period: string, frequency: Frequency): [string, string] {
  const tolerance = DAY_TOLERANCE[frequency];
  return [addDays(period, -tolerance), addDays(period, tolerance)];
}

/** Ruční párování: pohyb nejvýš jedno celé období před nebo po splatnosti. */
export function manualWindow(period: string, frequency: Frequency): [string, string] {
  const months = INTERVAL_MONTHS[frequency];
  return [shiftMonths(period, -months), shiftMonths(period, months)];
}

export type Identity = { counterpartyKey: string | null; vs: string | null };
export type Move = {
  id: string;
  tenantId: string;
  accountId: string;
  bookedAt: string;
  amount: number;
  currency: string;
  counterpartyAccount: string | null;
  counterpartyName: string | null;
  vs: string | null;
  type: string | null;
  seriesId?: string | null;
};
export type Claim = {
  id: string;
  subscriptionId: string;
  period: string;
  transactionTenantId: string;
  transactionId: string;
  bookedAt: string;
  amount: number;
  currency: string;
};

export const SKIPPED_TYPES = new Set(['internal_transfer', 'tenant_transfer']);

export function normalizeVs(vs: string | null | undefined): string | null {
  const trimmed = (vs ?? '').trim().replace(/^0+/, '');
  return trimmed || null;
}

/** Odchozí skutečný pohyb se spolehlivou protistranou předplatného (a jeho VS, je-li zadaný). */
export function fitsIdentity(move: Move, identity: Identity): boolean {
  if (!identity.counterpartyKey || move.amount >= 0 || SKIPPED_TYPES.has(move.type ?? ''))
    return false;
  if (counterpartyKey(move.counterpartyAccount, move.counterpartyName) !== identity.counterpartyKey)
    return false;
  return identity.vs === null || normalizeVs(move.vs) === normalizeVs(identity.vs);
}

export type AmountCheck = {
  /**
   * ok = sedí; differs = jiná částka ve stejné měně (možná změna ceny); fx_unknown = jiná měna, kurz se
   * neodhaduje a nejde o změnu ceny; no_price = pro období není zadaná cena; none = nic k porovnání.
   */
  state: 'ok' | 'differs' | 'fx_unknown' | 'no_price' | 'none';
  expectedMinor: number | null;
  actualMinor: number | null;
  differenceMinor: number | null;
  currency: string | null;
  actualCurrency: string | null;
};

export function amountCheck(
  expected: Expectation,
  paid: { amount: number; currency: string }[],
): AmountCheck {
  const base = {
    expectedMinor: expected.amount,
    currency: expected.currency,
    actualMinor: null,
    differenceMinor: null,
    actualCurrency: null,
  };
  if (!paid.length) return { ...base, state: 'none' };
  const currencies = new Set(paid.map((p) => p.currency));
  const actualCurrency = currencies.size === 1 ? paid[0]!.currency : null;
  const actualMinor = actualCurrency === null ? null : paid.reduce((sum, p) => sum - p.amount, 0);
  const actual = { ...base, actualMinor, actualCurrency };
  if (expected.amount === null || expected.currency === null)
    return { ...actual, state: 'no_price' };
  if (actualCurrency !== expected.currency) return { ...actual, state: 'fx_unknown' };
  const differenceMinor = actualMinor! - expected.amount;
  return { ...actual, differenceMinor, state: differenceMinor === 0 ? 'ok' : 'differs' };
}

export type PeriodState = 'paid' | 'unique' | 'ambiguous' | 'review' | 'pending' | 'missing';
export type PeriodResult = {
  period: string;
  expected: Expectation;
  state: PeriodState;
  payments: Claim[];
  /** Kandidáti ve stejné měně jako očekávaná cena (nebo bez ceny). */
  candidates: Move[];
  /** Kandidáti v jiné měně: jen ke kontrole, nikdy hromadně. */
  otherCurrency: Move[];
  check: AmountCheck;
};
export type Reconcilable = {
  id: string;
  frequency: Frequency;
  identity: Identity;
  expectations: Expectation[];
  /** Platící rodina a účet; null = účet nelze číst, kandidáti se nehledají. */
  source: { tenantId: string; accountId: string } | null;
};

const moveKey = (tenantId: string, id: string) => `${tenantId}\u0000${id}`;

/**
 * Spáruje očekávaná období se skutečnými pohyby. Pohyb už započtený kdekoli se znovu nenabízí;
 * pohyb, který sedí do více období nebo předplatných, je nejednoznačný a nikdy se nepřiřadí sám.
 */
export function reconcile(
  subscriptions: Reconcilable[],
  moves: Move[],
  claims: Claim[],
  today: string,
): Map<string, PeriodResult[]> {
  const claimed = new Set(claims.map((c) => moveKey(c.transactionTenantId, c.transactionId)));
  const free = moves.filter((m) => !claimed.has(moveKey(m.tenantId, m.id)));
  const uses = new Map<string, number>();
  const draft = new Map<string, PeriodResult[]>();
  for (const sub of subscriptions) {
    const results: PeriodResult[] = [];
    for (const expected of sub.expectations) {
      const payments = claims.filter(
        (c) => c.subscriptionId === sub.id && c.period === expected.period,
      );
      if (payments.length) {
        results.push({
          period: expected.period,
          expected,
          state: 'paid',
          payments,
          candidates: [],
          otherCurrency: [],
          check: amountCheck(expected, payments),
        });
        continue;
      }
      const [start, end] = matchWindow(expected.period, sub.frequency);
      const source = sub.source;
      const fitting = source
        ? free.filter((m) => {
            const day = m.bookedAt.slice(0, 10);
            return (
              m.tenantId === source.tenantId &&
              m.accountId === source.accountId &&
              day >= start &&
              day <= end &&
              fitsIdentity(m, sub.identity)
            );
          })
        : [];
      const candidates = fitting.filter(
        (m) => expected.currency === null || m.currency === expected.currency,
      );
      const otherCurrency = fitting.filter((m) => !candidates.includes(m));
      for (const m of candidates)
        uses.set(moveKey(m.tenantId, m.id), (uses.get(moveKey(m.tenantId, m.id)) ?? 0) + 1);
      results.push({
        period: expected.period,
        expected,
        state: end >= today ? 'pending' : 'missing',
        payments: [],
        candidates,
        otherCurrency,
        check: amountCheck(expected, []),
      });
    }
    draft.set(sub.id, results);
  }
  for (const results of draft.values())
    for (const r of results) {
      if (r.state === 'paid') continue;
      if (
        r.candidates.length === 1 &&
        uses.get(moveKey(r.candidates[0]!.tenantId, r.candidates[0]!.id)) === 1
      ) {
        r.state = 'unique';
        r.check = amountCheck(r.expected, r.candidates);
      } else if (r.candidates.length) r.state = 'ambiguous';
      else if (r.otherCurrency.length) r.state = 'review';
    }
  return draft;
}

export type Share = {
  id: string;
  validFrom: string;
  validTo: string | null;
  numerator: number | null;
  denominator: number | null;
};

/** První den, kdy součet poměrných podílů přesáhne celek (přesně, bez zaokrouhlení), jinak null. */
export function shareOverflow(shares: Share[]): string | null {
  const ratios = shares.filter((s) => s.numerator !== null && s.denominator !== null);
  for (const day of [...new Set(ratios.map((s) => s.validFrom))].sort()) {
    let num = 0n,
      den = 1n;
    for (const s of ratios) {
      if (s.validFrom > day || (s.validTo !== null && s.validTo < day)) continue;
      num = num * BigInt(s.denominator!) + BigInt(s.numerator!) * den;
      den *= BigInt(s.denominator!);
    }
    if (num > den) return day;
  }
  return null;
}

/** Poměrná část ceny v nejmenších jednotkách; `exact` = dělí se beze zbytku. */
export function ratioAmount(
  amount: number,
  numerator: number,
  denominator: number,
): { minor: number; exact: boolean } {
  const total = BigInt(amount) * BigInt(numerator);
  return {
    minor: Number(total / BigInt(denominator)),
    exact: total % BigInt(denominator) === 0n,
  };
}
