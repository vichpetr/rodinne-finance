/**
 * Čistý výpočet pokrytí účtu výpisy (RFIN-28), bez přístupu k datům. Data jsou ISO `YYYY-MM-DD`,
 * intervaly včetně obou krajů. Testy v test/review-coverage.test.ts.
 */

export const FREQUENCIES = ['monthly', 'quarterly', 'yearly'] as const;
export type Frequency = (typeof FREQUENCIES)[number];

export type Interval = { from: string; to: string };

export type Expectation = {
  id: string;
  account_id: string;
  frequency: Frequency;
  tracking_from: string;
  grace_days: number;
};

/** Nejvýš tolik období jednoho účtu se vyhodnotí; víc znamená neúplný výsledek (sledování od roku 2000 měsíčně je ~320). */
export const MAX_PERIODS = 1300;
export const MIN_TRACKING = '2000-01-01';
export const MAX_TRACKING = '2100-12-31';
export const MAX_GRACE_DAYS = 90;

const DAY = 86_400_000;

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

const MONTHS: Record<Frequency, number> = { monthly: 1, quarterly: 3, yearly: 12 };

/** Kalendářní období (měsíc, čtvrtletí, rok), do kterého datum patří. */
export function periodOf(date: string, frequency: Frequency): Interval {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const size = MONTHS[frequency];
  const first = Math.floor((month - 1) / size) * size + 1;
  const from = `${date.slice(0, 4)}-${String(first).padStart(2, '0')}-01`;
  const next =
    first + size > 12
      ? `${String(year + 1).padStart(4, '0')}-01-01`
      : `${date.slice(0, 4)}-${String(first + size).padStart(2, '0')}-01`;
  return { from, to: addDays(next, -1) };
}

/**
 * Části intervalu, které žádný z intervalů nepokrývá. Překrývající se výpisy se slučují jako sjednocení,
 * takže dvakrát pokrytý den nikdy nevyrovná chybějící den jinde (nesčítají se dny).
 */
export function gaps(range: Interval, covers: Interval[]): Interval[] {
  const sorted = covers
    .filter((c) => c.from <= c.to && c.to >= range.from && c.from <= range.to)
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  const out: Interval[] = [];
  let cursor = range.from;
  for (const c of sorted) {
    if (cursor > range.to) break;
    if (c.from > cursor)
      out.push({ from: cursor, to: c.from > range.to ? range.to : addDays(c.from, -1) });
    if (c.to >= cursor) cursor = addDays(c.to, 1);
  }
  if (cursor <= range.to) out.push({ from: cursor, to: range.to });
  return out;
}

export type DuePeriod = {
  /** Celé kalendářní období. */
  period: Interval;
  /** Část období, kterou má výpis pokrýt: od začátku sledování, nejvýš do zrušení účtu. */
  required: Interval;
};

/**
 * Období, za která už měl výpis přijít: začínají nejdřív obdobím se začátkem sledování a končí posledním
 * obdobím, jehož konec + lhůta je před dneškem. Neukončené období ani období ve lhůtě se nehlásí.
 */
export function duePeriods(
  expectation: Pick<Expectation, 'frequency' | 'tracking_from' | 'grace_days'>,
  today: string,
  closedAt: string | null = null,
): { periods: DuePeriod[]; truncated: boolean } {
  const periods: DuePeriod[] = [];
  const closed = closedAt ? closedAt.slice(0, 10) : null;
  let period = periodOf(expectation.tracking_from, expectation.frequency);
  for (;;) {
    if (closed && period.from > closed) break;
    if (addDays(period.to, expectation.grace_days) >= today) break;
    if (periods.length >= MAX_PERIODS) return { periods, truncated: true };
    const from = period.from < expectation.tracking_from ? expectation.tracking_from : period.from;
    const to = closed && closed < period.to ? closed : period.to;
    if (from <= to) periods.push({ period, required: { from, to } });
    period = periodOf(addDays(period.to, 1), expectation.frequency);
  }
  return { periods, truncated: false };
}

export type MissingPeriod = DuePeriod & { gaps: Interval[] };

/** Splatná období, jejichž požadovanou část nahrané výpisy nepokrývají celou. */
export function missingPeriods(
  expectation: Pick<Expectation, 'frequency' | 'tracking_from' | 'grace_days'>,
  statements: Interval[],
  today: string,
  closedAt: string | null = null,
): { missing: MissingPeriod[]; truncated: boolean } {
  const { periods, truncated } = duePeriods(expectation, today, closedAt);
  const missing: MissingPeriod[] = [];
  for (const p of periods) {
    const g = gaps(p.required, statements);
    if (g.length) missing.push({ ...p, gaps: g });
  }
  return { missing, truncated };
}

export const FREQUENCY_LABELS: Record<Frequency, string> = {
  monthly: 'měsíčně',
  quarterly: 'čtvrtletně',
  yearly: 'ročně',
};

/** Čitelný název období: „03/2026“, „1. čtvrtletí 2026“, „rok 2026“. */
export function periodLabel(period: Interval, frequency: Frequency): string {
  const year = period.from.slice(0, 4);
  const month = Number(period.from.slice(5, 7));
  if (frequency === 'monthly') return `${String(month).padStart(2, '0')}/${year}`;
  if (frequency === 'quarterly') return `${(month - 1) / 3 + 1}. čtvrtletí ${year}`;
  return `rok ${year}`;
}
