import { parseAccount } from '../statements/common';

/**
 * Detekce pravidelných plateb (RFIN-21) bez přístupu k datům. Tolerance a meze jsou pojmenované
 * konstanty; jejich význam popisuje docs/recurrence.md.
 */
export const INTERVALS = ['monthly', 'quarterly', 'yearly'] as const;
export type Interval = (typeof INTERVALS)[number];
export type Recurrence = Interval | 'one_off' | 'irregular';

export const INTERVAL_MONTHS: Record<Interval, number> = { monthly: 1, quarterly: 3, yearly: 12 };
/** Povolená odchylka ve dnech od kalendářně posunutého data předchozí platby. */
export const DAY_TOLERANCE: Record<Interval, number> = { monthly: 5, quarterly: 7, yearly: 10 };
/** Nejmenší počet plateb s podobnou částkou, který interval prokazuje. */
export const MIN_PAYMENTS: Record<Interval, number> = { monthly: 3, quarterly: 3, yearly: 2 };
/** Kolik období smí jedna mezera vynechat (jen u měsíčních plateb jeden měsíc). */
export const MAX_SKIPPED_PERIODS: Record<Interval, number> = {
  monthly: 1,
  quarterly: 0,
  yearly: 0,
};
/** Podíl mezer řady, které smějí obsahovat vynechané období. */
export const MAX_SKIP_SHARE = 0.25;
/** Jiné platby téže skupiny mezi první a poslední platbou řady, nejvýš jako podíl délky řady. */
export const MAX_NOISE_SHARE = 0.25;
/** Podobná částka: rozdíl po sobě jdoucích plateb nejvýš 5 % (aspoň 1 celá jednotka měny). */
export const AMOUNT_TOLERANCE_RATIO = 0.05;
export const AMOUNT_TOLERANCE_MIN = 100;
/** Nejvýš tolik cenových hladin (dvě změny ceny) v jedné řadě. */
export const MAX_AMOUNT_LEVELS = 3;
/** Méně plateb za pokrytý rok znamená jednorázovou platbu (mimo výjimky). */
export const ONE_OFF_BELOW = 3;
/** Hledání řad se v jedné skupině opakuje nejvýš tolikrát (prolínající se řady). */
export const MAX_PASSES = 3;

const DAY_MS = 86_400_000;
const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export function dayNumber(date: string): number {
  return Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) / DAY_MS;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Kalendářní posun o n měsíců. Z posledního dne měsíce vede na poslední den cílového měsíce
 * (31. 1. → 28./29. 2. → 31. 3.), jinak se den ořízne na délku cílového měsíce.
 */
export function shiftMonths(date: string, n: number): string {
  const y = +date.slice(0, 4),
    m = +date.slice(5, 7),
    d = +date.slice(8, 10);
  const index = y * 12 + m - 1 + n;
  const ty = Math.floor(index / 12),
    tm = (index % 12) + 1,
    last = daysInMonth(ty, tm);
  return `${pad(ty, 4)}-${pad(tm)}-${pad(d === daysInMonth(y, m) ? last : Math.min(d, last))}`;
}

const normalizedName = (value: string | null) =>
  value
    ?.normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim() || null;

/**
 * Spolehlivá identita protistrany: číslo protiúčtu, jinak normalizovaný název s aspoň třemi
 * písmeny. Bez identity se pohyb do skupiny nezařadí.
 */
export function counterpartyKey(account: string | null, name: string | null): string | null {
  const raw = (account ?? '').replace(/\s/g, '').toUpperCase();
  if (/[1-9]/.test(raw.split('/')[0] ?? '')) return `account:${parseAccount(raw) ?? raw}`;
  const n = normalizedName(name);
  return n && (n.match(/\p{L}/gu)?.length ?? 0) >= 3 ? `name:${n}` : null;
}

/** Uzavřené roky, ve kterých má účet pohyb v každém měsíci. */
export function coveredYears(dates: string[], today: string): Set<number> {
  const months = new Map<number, Set<number>>();
  for (const d of dates) {
    const y = +d.slice(0, 4);
    if (!months.has(y)) months.set(y, new Set());
    months.get(y)!.add(+d.slice(5, 7));
  }
  const current = +today.slice(0, 4);
  return new Set([...months].filter(([y, m]) => y < current && m.size === 12).map(([y]) => y));
}

export type PaymentMove = { id: string; date: string; amount: number };
type Chain = { moves: PaymentMove[]; skips: number };

function fitsPeriods(from: string, to: string, interval: Interval): number | null {
  const target = dayNumber(to);
  for (let k = 1; k <= 1 + MAX_SKIPPED_PERIODS[interval]; k++)
    if (
      Math.abs(target - dayNumber(shiftMonths(from, k * INTERVAL_MONTHS[interval]))) <=
      DAY_TOLERANCE[interval]
    )
      return k;
  return null;
}

function beyondReach(from: string, to: string, interval: Interval): boolean {
  const reach = (1 + MAX_SKIPPED_PERIODS[interval]) * INTERVAL_MONTHS[interval];
  return dayNumber(to) > dayNumber(shiftMonths(from, reach)) + DAY_TOLERANCE[interval];
}

/**
 * Hladově staví řetězy plateb v intervalu. Platba, která do řetězu časově nesedí a je ještě
 * v jeho dosahu, se odloží; osamělý začátek s odloženými platbami se zahodí a hledá se od
 * první odložené, aby jedna platba navíc nerozbila celou řadu.
 */
function chains(input: PaymentMove[], interval: Interval): Chain[] {
  const moves = [...input];
  const result: Chain[] = [];
  let current: Chain | null = null;
  let aside: number[] = [];
  let i = 0;
  while (i <= moves.length) {
    const b = moves[i];
    if (!current) {
      if (!b) break;
      current = { moves: [b], skips: 0 };
      aside = [];
      i++;
      continue;
    }
    const a = current.moves.at(-1)!;
    if (b) {
      const k = fitsPeriods(a.date, b.date, interval);
      if (k !== null) {
        if (!similarAmount(a.amount, b.amount)) {
          // Dvě smlouvy u téže protistrany ve stejný den: řetěz pokračuje platbou s podobnou částkou,
          // ne tou, která je v pořadí náhodou první.
          for (let j = i + 1; j < moves.length && moves[j]!.date === b.date; j++)
            if (similarAmount(a.amount, moves[j]!.amount)) {
              [moves[i], moves[j]] = [moves[j]!, b];
              break;
            }
        }
        current.moves.push(moves[i]!);
        current.skips += k - 1;
        i++;
        continue;
      }
      if (!beyondReach(a.date, b.date, interval)) {
        aside.push(i++);
        continue;
      }
    }
    if (current.moves.length === 1 && aside.length) {
      i = aside[0]!;
      current = null;
      continue;
    }
    result.push(current);
    current = null;
    if (!b) break;
  }
  return result;
}

export function similarAmount(a: number, b: number): boolean {
  const tolerance = Math.max(
    AMOUNT_TOLERANCE_MIN,
    Math.floor(Math.max(Math.abs(a), Math.abs(b)) * AMOUNT_TOLERANCE_RATIO),
  );
  return Math.abs(a - b) <= tolerance;
}

/** Cenové hladiny: nová hladina začíná, když se částka liší od předchozí platby nad toleranci. */
export function amountLevels(moves: PaymentMove[]): PaymentMove[][] {
  const levels: PaymentMove[][] = [];
  for (const m of moves) {
    const last = levels.at(-1);
    if (last && similarAmount(last.at(-1)!.amount, m.amount)) last.push(m);
    else levels.push([m]);
  }
  return levels;
}

/** Podobná částka: nejvýš tři hladiny, prostřední aspoň po dvou a dost plateb ve vícečlenných hladinách. */
function amountEvidence(moves: PaymentMove[], interval: Interval): PaymentMove[][] | null {
  const levels = amountLevels(moves);
  if (levels.length > MAX_AMOUNT_LEVELS) return null;
  if (levels.slice(1, -1).some((l) => l.length < 2)) return null;
  const supported = levels.filter((l) => l.length >= 2).reduce((n, l) => n + l.length, 0);
  return supported >= MIN_PAYMENTS[interval] ? levels : null;
}

function lowerBound(days: number[], x: number): number {
  let lo = 0,
    hi = days.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (days[mid]! < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Ostatní platby skupiny uvnitř řady: všechny a ty s částkou podobnou některé cenové hladině řady. */
function noiseOf(chain: Chain, remaining: PaymentMove[], days: number[]) {
  const ids = new Set(chain.moves.map((m) => m.id));
  const levels = amountLevels(chain.moves).map((l) => l[0]!.amount);
  const from = lowerBound(days, dayNumber(chain.moves[0]!.date));
  const to = lowerBound(days, dayNumber(chain.moves.at(-1)!.date) + 1);
  let all = 0,
    similar = 0;
  for (let i = from; i < to; i++) {
    const m = remaining[i]!;
    if (ids.has(m.id)) continue;
    all++;
    if (levels.some((a) => similarAmount(a, m.amount))) similar++;
  }
  return { all, similar };
}

export type RegularChain = { interval: Interval; moves: PaymentMove[]; levels: PaymentMove[][] };
export type GroupAnalysis = {
  regular: RegularChain[];
  /** Časově pravidelné, ale částky se neshodují: nic se neurčí. */
  undetermined: Set<string>;
  /** Dvě platby po měsíci/čtvrtletí s podobnou částkou: nejsou důkazem jednorázové platby. */
  partial: Set<string>;
};

/** Pravidelné řady v jedné skupině pohybů (stejná identita, setříděno podle data). */
export function analyseGroup(sorted: PaymentMove[]): GroupAnalysis {
  const regular: RegularChain[] = [];
  const undetermined = new Set<string>();
  const partial = new Set<string>();
  let remaining = sorted.map((m) => ({ ...m, amount: Math.abs(m.amount) }));
  for (const interval of INTERVALS) {
    for (let pass = 0; pass < MAX_PASSES && remaining.length; pass++) {
      const days = remaining.map((m) => dayNumber(m.date));
      const taken = new Set<string>();
      for (const chain of chains(remaining, interval)) {
        const n = chain.moves.length;
        const noise = noiseOf(chain, remaining, days);
        const allowed = Math.floor(n * MAX_NOISE_SHARE);
        const spaced =
          n >= MIN_PAYMENTS[interval] && chain.skips <= Math.floor((n - 1) * MAX_SKIP_SHARE);
        const levels = spaced ? amountEvidence(chain.moves, interval) : null;
        // Payments of a clearly different amount may interleave (another contract); similar ones may not.
        if (spaced && levels && noise.similar <= allowed) {
          regular.push({ interval, moves: chain.moves, levels });
          for (const m of chain.moves) taken.add(m.id);
        } else if (spaced && noise.all <= allowed) {
          for (const m of chain.moves) undetermined.add(m.id);
          for (const m of chain.moves) taken.add(m.id);
        } else if (
          n === 2 &&
          interval !== 'yearly' &&
          chain.skips === 0 &&
          noise.all === 0 &&
          similarAmount(chain.moves[0]!.amount, chain.moves[1]!.amount)
        ) {
          for (const m of chain.moves) partial.add(m.id);
        }
      }
      if (!taken.size) break;
      remaining = remaining.filter((m) => !taken.has(m.id));
    }
  }
  return { regular, undetermined, partial };
}

export type AccountMove = PaymentMove & {
  currency: string;
  counterpartyAccount: string | null;
  counterpartyName: string | null;
  vs: string | null;
  /** Kategorie pohybu je výjimkou z pravidla jednorázových plateb. */
  exempt: boolean;
};

export type DetectedSeries = {
  /** Stabilní klíč řady v rámci účtu: směr, měna, protistrana, VS skupiny a interval. */
  key: string;
  direction: 'in' | 'out';
  currency: string;
  counterpartyKey: string;
  counterpartyName: string | null;
  counterpartyAccount: string | null;
  vs: string | null;
  interval: Interval;
  transactionIds: string[];
  firstBookedAt: string;
  lastBookedAt: string;
  nextExpectedAt: string;
  /** Podepsané částky v nejmenších jednotkách měny. */
  typicalAmount: number;
  lastAmount: number;
  previousAmount: number | null;
  amountChangedAt: string | null;
  /** Poslední platba se liší od doložené částky řady. */
  amountChanged: boolean;
  status: 'active' | 'ended';
};

const median = (moves: PaymentMove[]) => {
  const values = moves.map((m) => m.amount).sort((a, b) => a - b);
  return values[(values.length - 1) >> 1]!;
};

function splitByVs(moves: AccountMove[]): Map<string | null, AccountMove[]> {
  const byVs = new Map<string | null, AccountMove[]>();
  for (const m of moves) {
    const vs = m.vs?.trim() || null;
    if (!byVs.has(vs)) byVs.set(vs, []);
    byVs.get(vs)!.push(m);
  }
  // Rozdělit jen podle stálých symbolů (smlouvy); měnící se symboly (faktury) skupinu nedělí.
  return byVs.size > 1 && byVs.size <= Math.floor(moves.length / 3)
    ? byVs
    : new Map([[null, moves]]);
}

function seriesOf(
  chain: RegularChain,
  group: AccountMove[],
  today: string,
): Omit<DetectedSeries, 'key' | 'counterpartyKey' | 'vs'> {
  const sign = group[0]!.amount < 0 ? -1 : 1;
  const levels = chain.levels;
  const lastLevel = levels.at(-1)!;
  const documented = [...levels].reverse().find((l) => l.length >= 2)!;
  const previous =
    lastLevel.length === 1
      ? documented
      : [...levels.slice(0, -1)].reverse().find((l) => l.length >= 2);
  const ids = new Set(chain.moves.map((m) => m.id));
  const members = group.filter((m) => ids.has(m.id));
  const named = [...members].reverse();
  const last = chain.moves.at(-1)!;
  const months = INTERVAL_MONTHS[chain.interval];
  const reach = shiftMonths(last.date, months * (1 + MAX_SKIPPED_PERIODS[chain.interval]));
  return {
    direction: sign < 0 ? 'out' : 'in',
    currency: group[0]!.currency,
    counterpartyName: named.find((m) => m.counterpartyName)?.counterpartyName ?? null,
    counterpartyAccount: named.find((m) => m.counterpartyAccount)?.counterpartyAccount ?? null,
    interval: chain.interval,
    transactionIds: chain.moves.map((m) => m.id),
    firstBookedAt: chain.moves[0]!.date,
    lastBookedAt: last.date,
    nextExpectedAt: shiftMonths(last.date, months),
    typicalAmount: sign * median(documented),
    lastAmount: sign * last.amount,
    previousAmount: previous ? sign * median(previous) : null,
    amountChangedAt: previous ? lastLevel[0]!.date : null,
    amountChanged: lastLevel.length === 1 && levels.length > 1,
    status:
      dayNumber(today) <= dayNumber(reach) + DAY_TOLERANCE[chain.interval] ? 'active' : 'ended',
  };
}

/**
 * Pravidelnost pohybů jednoho účtu. Skupina = směr, měna a spolehlivá identita protistrany
 * (případně stálý VS). Vrací jen pohyby, o kterých lze rozhodnout; ostatní zůstanou neurčené.
 */
export function detectAccount(
  moves: AccountMove[],
  options: { today: string; covered: Set<number> },
): { decisions: Map<string, Recurrence>; series: DetectedSeries[] } {
  const groups = new Map<string, AccountMove[]>();
  for (const m of moves) {
    const party = counterpartyKey(m.counterpartyAccount, m.counterpartyName);
    if (!party || m.amount === 0) continue;
    const key = JSON.stringify([m.amount < 0 ? 'out' : 'in', m.currency, party]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(m);
  }
  const decisions = new Map<string, Recurrence>();
  const series: DetectedSeries[] = [];
  for (const [groupKey, all] of groups) {
    const [, , party] = JSON.parse(groupKey) as [string, string, string];
    for (const [vs, group] of splitByVs(all)) {
      group.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
      const analysis = analyseGroup(group);
      const found = analysis.regular
        .map((chain) => ({ chain, s: seriesOf(chain, group, options.today) }))
        .sort((a, b) => b.s.lastBookedAt.localeCompare(a.s.lastBookedAt));
      const seen = new Set<string>();
      for (const { chain, s } of found) {
        for (const m of chain.moves) decisions.set(m.id, chain.interval);
        const base = JSON.stringify([s.direction, s.currency, party, vs, chain.interval]);
        const key = seen.has(base) ? `${base}#${chain.moves[0]!.id}` : base;
        seen.add(base);
        series.push({ ...s, key, counterpartyKey: party, vs });
      }
      const free = group.filter((m) => !decisions.has(m.id) && !analysis.undetermined.has(m.id));
      const perYear = new Map<number, number>();
      for (const m of free)
        perYear.set(+m.date.slice(0, 4), (perYear.get(+m.date.slice(0, 4)) ?? 0) + 1);
      for (const m of free) {
        const year = +m.date.slice(0, 4);
        if (!options.covered.has(year) || year >= +options.today.slice(0, 4)) continue;
        if (perYear.get(year)! >= ONE_OFF_BELOW) decisions.set(m.id, 'irregular');
        else if (m.exempt) decisions.set(m.id, 'irregular');
        else if (!analysis.partial.has(m.id)) decisions.set(m.id, 'one_off');
      }
    }
  }
  return { decisions, series };
}
