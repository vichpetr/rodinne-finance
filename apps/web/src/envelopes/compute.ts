import { addMonths, monthsBetween } from '../reports';

const monthIndex = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));

/** Čistý výpočet obálek (RFIN-34) bez přístupu k datům. Peníze jsou celé haléře jako bigint. */

export const ENVELOPE_KINDS = ['reserve', 'goal'] as const;
export type EnvelopeKind = (typeof ENVELOPE_KINDS)[number];
export const RESERVE_MONTHS = [3, 4, 5] as const;
/** Zůstatek starší než tolik dní před dneškem je „starý“. */
export const STALE_BALANCE_DAYS = 45;
/** Okno skutečných výdajů pro výpočet rezervy: tolik posledních ukončených kalendářních měsíců. */
export const RESERVE_WINDOW_MONTHS = 12;
/** Účty, které smí krýt obálku: skutečné peníze na bankovním účtu, ne úvěr, karta, investice ani hotovost. */
export const COVERING_KINDS = ['savings', 'current', 'other'] as const;

/** Podíl zaokrouhlený nahoru na celé haléře (cíl se nepodstřelí). */
export function ceilDiv(value: bigint, divisor: bigint): bigint {
  if (divisor <= 0n) throw new RangeError('Dělitel musí být kladný.');
  if (value <= 0n) return 0n;
  return (value + divisor - 1n) / divisor;
}

/**
 * Měsíční termíny příspěvků: 1. den každého měsíce, který je po dnešku (dnešek se nepočítá) a nejpozději
 * v cílový den. Cíl dnes nebo v minulosti, i cíl dříve než 1. den příštího měsíce, nemá žádný termín.
 */
export function monthlyTerms(
  today: string,
  targetDate: string,
): { first: string; last: string; count: number } | null {
  const first = `${addMonths(today.slice(0, 7), 1)}-01`;
  if (targetDate < first) return null;
  const last = `${targetDate.slice(0, 7)}-01`;
  return { first, last, count: monthIndex(last) - monthIndex(first) + 1 };
}

export type GoalPlan =
  | { state: 'no_target' }
  | { state: 'reached'; remaining: 0n; surplus: bigint }
  | { state: 'no_date'; remaining: bigint }
  /** Žádný měsíční termín nezbývá: zbytek je potřeba vyčlenit jednorázově (`overdue` = cíl už minul). */
  | { state: 'due'; remaining: bigint; overdue: boolean }
  | {
      state: 'saving';
      remaining: bigint;
      terms: number;
      firstTerm: string;
      lastTerm: string;
      contribution: bigint;
      /** Kolik haléřů navíc dají všechny příspěvky po zaokrouhlení nahoru (méně než počet termínů). */
      overshoot: bigint;
    };

/** Zbývající částka a potřebný měsíční příspěvek; nikdy nedělí nulou ani nevrací záporný příspěvek. */
export function goalPlan(
  target: number | null,
  allocated: bigint,
  targetDate: string | null,
  today: string,
): GoalPlan {
  if (target === null) return { state: 'no_target' };
  const goal = BigInt(target);
  if (allocated >= goal) return { state: 'reached', remaining: 0n, surplus: allocated - goal };
  const remaining = goal - allocated;
  if (targetDate === null) return { state: 'no_date', remaining };
  const terms = monthlyTerms(today, targetDate);
  if (!terms) return { state: 'due', remaining, overdue: targetDate < today };
  const contribution = ceilDiv(remaining, BigInt(terms.count));
  return {
    state: 'saving',
    remaining,
    terms: terms.count,
    firstTerm: terms.first,
    lastTerm: terms.last,
    contribution,
    overshoot: contribution * BigInt(terms.count) - remaining,
  };
}

export type Verification = 'verified' | 'unverified' | 'missing';

export type BalanceEvidence = {
  accountId: string;
  currency: string;
  /** Konečný zůstatek posledního výpisu se zůstatkem (nejmenší jednotky měny účtu), nebo null. */
  balance: number | null;
  asOf: string | null;
  verification: Verification;
  /** Pohyby účtu zaúčtované po datu zůstatku; zůstatek je nezahrnuje. */
  later: number;
};

export type AccountCoverage = {
  evidence: BalanceEvidence;
  allocated: bigint;
  stale: boolean;
  /**
   * covered = doložený zůstatek pokryje všechna přidělení; short = nepokryje (shortfall > 0);
   * unknown = zůstatek chybí, takže krytí nejde posoudit.
   */
  state: 'covered' | 'short' | 'unknown';
  shortfall: bigint;
  /** Doložený zůstatek, který žádná obálka nedrží (nikdy záporný). */
  free: bigint | null;
};

export function isStale(asOf: string | null, today: string, days = STALE_BALANCE_DAYS): boolean {
  if (asOf === null) return true;
  const limit = new Date(`${today}T00:00:00Z`);
  limit.setUTCDate(limit.getUTCDate() - days);
  return asOf.slice(0, 10) < limit.toISOString().slice(0, 10);
}

export function accountCoverage(
  evidence: BalanceEvidence,
  allocations: number[],
  today: string,
): AccountCoverage {
  const allocated = allocations.reduce((s, a) => s + BigInt(a), 0n);
  const stale = isStale(evidence.asOf, today);
  if (evidence.balance === null)
    return { evidence, allocated, stale, state: 'unknown', shortfall: 0n, free: null };
  const balance = BigInt(evidence.balance);
  const shortfall = allocated > balance ? allocated - balance : 0n;
  return {
    evidence,
    allocated,
    stale,
    state: shortfall > 0n ? 'short' : 'covered',
    shortfall,
    free: balance > allocated ? balance - allocated : 0n,
  };
}

/** Souhrnné krytí obálky ze všech jejích účtů: nejhorší stav vyhrává. */
export function envelopeCoverage(accounts: AccountCoverage[]): {
  state: 'none' | 'covered' | 'short' | 'unknown';
  stale: boolean;
  unverified: boolean;
} {
  if (!accounts.length) return { state: 'none', stale: false, unverified: false };
  const state = accounts.some((a) => a.state === 'short')
    ? 'short'
    : accounts.some((a) => a.state === 'unknown')
      ? 'unknown'
      : 'covered';
  return {
    state,
    stale: accounts.some((a) => a.stale),
    unverified: accounts.some((a) => a.evidence.verification !== 'verified'),
  };
}

export type ExpenseMonth = {
  month: string;
  /** Všechny pohyby měsíce v `LEDGER_SQL` (i převody); 0 = o měsíci nejsou data. */
  movements: number;
  /** Pohyby bez určeného typu. */
  untyped: number;
  /** Součet známých Kč hodnot výdajů (podepsaně: výdaj záporně, vratka kladně). */
  expenseCzk: number;
  /** Výdaje bez přepočtu do Kč. */
  missingFx: number;
};

export type ReserveBasis = {
  from: string;
  to: string;
  months: number;
  /** Skutečné výdaje okna v Kč (kladně, po vratkách); u neúplných dat jen známý mezisoučet. */
  expenses: bigint;
  emptyMonths: string[];
  untyped: number;
  missingFx: number;
  complete: boolean;
};

/** Okno posledních ukončených měsíců před měsícem `today`. */
export function reserveWindow(today: string): { from: string; to: string } {
  const to = addMonths(today.slice(0, 7), -1);
  return { from: addMonths(to, -(RESERVE_WINDOW_MONTHS - 1)), to };
}

export function reserveBasis(
  window: { from: string; to: string },
  rows: ExpenseMonth[],
): ReserveBasis {
  const months = monthsBetween(window.from, window.to);
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  let expenses = 0n,
    untyped = 0,
    missingFx = 0;
  const emptyMonths: string[] = [];
  for (const m of months) {
    const r = byMonth.get(m);
    if (!r || !r.movements) {
      emptyMonths.push(m);
      continue;
    }
    expenses -= BigInt(r.expenseCzk);
    untyped += r.untyped;
    missingFx += r.missingFx;
  }
  return {
    from: window.from,
    to: window.to,
    months: months.length,
    expenses,
    emptyMonths,
    untyped,
    missingFx,
    complete: !emptyMonths.length && !untyped && !missingFx && expenses > 0n,
  };
}

/** Vypočtená cílová částka rezervy: průměr měsíčních výdajů × násobek, nahoru na haléře; jen z úplných dat. */
export function reserveTarget(basis: ReserveBasis, multiple: number): bigint | null {
  if (!basis.complete) return null;
  return ceilDiv(basis.expenses * BigInt(multiple), BigInt(basis.months));
}
