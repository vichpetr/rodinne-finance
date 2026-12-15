/**
 * Předvolby období pro filtry (RFIN-67). Čisté funkce nad místními daty Europe/Prague ve tvaru
 * `YYYY-MM-DD` (režim `day`) nebo `YYYY-MM` (režim `month`); „dnes“ dodává server.
 */
export type PeriodMode = 'day' | 'month';
export type PeriodPreset = { key: string; label: string; from: string; to: string };

export const MONTHS = [
  'leden',
  'únor',
  'březen',
  'duben',
  'květen',
  'červen',
  'červenec',
  'srpen',
  'září',
  'říjen',
  'listopad',
  'prosinec',
];

const pad = (n: number, len = 2) => String(n).padStart(len, '0');
const ym = (y: number, m: number) => `${pad(y, 4)}-${pad(m)}`;

function daysIn(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Měsíc posunutý o `delta` (může přejít přes rok). */
function shiftMonth(y: number, m: number, delta: number): [number, number] {
  const i = y * 12 + (m - 1) + delta;
  return [Math.floor(i / 12), (i % 12) + 1];
}

function monthRange(
  [y1, m1]: [number, number],
  [y2, m2]: [number, number],
  mode: PeriodMode,
): { from: string; to: string } {
  return mode === 'month'
    ? { from: ym(y1, m1), to: ym(y2, m2) }
    : { from: `${ym(y1, m1)}-01`, to: `${ym(y2, m2)}-${pad(daysIn(y2, m2))}` };
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/**
 * Předvolby k danému dni. Měsíc, kvartál a rok jsou celé kalendářní; s `capAtCurrentMonth` (měsíční
 * přehledy s průměry) končí kvartál a rok aktuálním měsícem. „Posledních 12 měsíců“ je ve dnech od
 * stejného dne o rok dříve + 1 den do dneška (29. 2. → 28. 2. předchozího roku + 1), v měsících
 * jedenáct předchozích měsíců a aktuální. „Celá doba“ (prázdné meze) jen s `allTime`.
 */
export function periodPresets(
  today: string,
  mode: PeriodMode,
  opts: { allTime?: boolean; capAtCurrentMonth?: boolean } = {},
): PeriodPreset[] {
  const y = Number(today.slice(0, 4)),
    m = Number(today.slice(5, 7));
  const cap = (end: [number, number]): [number, number] => (opts.capAtCurrentMonth ? [y, m] : end);
  const qStart = m - ((m - 1) % 3);
  const [py, pm] = shiftMonth(y, qStart, -3);
  const presets: PeriodPreset[] = [
    { key: 'tento-mesic', label: 'Tento měsíc', ...monthRange([y, m], [y, m], mode) },
    {
      key: 'minuly-mesic',
      label: 'Minulý měsíc',
      ...monthRange(shiftMonth(y, m, -1), shiftMonth(y, m, -1), mode),
    },
    {
      key: 'tento-kvartal',
      label: 'Tento kvartál',
      ...monthRange([y, qStart], cap([y, qStart + 2]), mode),
    },
    {
      key: 'minuly-kvartal',
      label: 'Minulý kvartál',
      ...monthRange([py, pm], [py, pm + 2], mode),
    },
    {
      key: 'posledni-rok', // gitleaks:allow (id předvolby, ne tajemství)
      label: 'Posledních 12 měsíců',
      ...(mode === 'month'
        ? monthRange(shiftMonth(y, m, -11), [y, m], mode)
        : {
            from: addDays(
              `${pad(y - 1, 4)}-${pad(m)}-${pad(Math.min(Number(today.slice(8, 10)), daysIn(y - 1, m)))}`,
              1,
            ),
            to: today,
          }),
    },
    { key: 'letos', label: 'Letos', ...monthRange([y, 1], cap([y, 12]), mode) },
  ];
  if (opts.allTime) presets.push({ key: 'cela-doba', label: 'Celá doba', from: '', to: '' });
  return presets;
}

/** `2024-01-05` → „5. 1. 2024“, `2024-01` → „leden 2024“. */
export function formatPeriodDate(value: string): string {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (d) return `${Number(d[3])}. ${Number(d[2])}. ${Number(d[1])}`;
  const mo = /^(\d{4})-(\d{2})$/.exec(value);
  if (mo) return `${MONTHS[Number(mo[2]) - 1] ?? mo[2]} ${Number(mo[1])}`;
  return value;
}

/** Název zvoleného období: předvolba, jinak „od – do“; prázdné meze = `empty`. */
export function periodLabel(
  from: string,
  to: string,
  presets: PeriodPreset[],
  empty = 'Celá doba',
): string {
  const preset = presets.find((p) => p.from === from && p.to === to);
  if (preset) return preset.label;
  if (!from && !to) return empty;
  if (!to) return `od ${formatPeriodDate(from)}`;
  if (!from) return `do ${formatPeriodDate(to)}`;
  if (from === to) return formatPeriodDate(from);
  return `${formatPeriodDate(from)} – ${formatPeriodDate(to)}`;
}
