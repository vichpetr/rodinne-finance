import { INTERVAL_MONTHS, shiftMonths, type Interval } from './detect';

/**
 * Měsíční náklady (stránka Pravidelné platby) bez přístupu k datům: co v daném kalendářním měsíci pravidelně
 * odchází na cizí účty. Čtvrtletní a roční platba se započte celou částkou do měsíce, kdy odchází; nic se
 * nerozpočítává na měsíce. Částky jsou kladné nejmenší jednotky měny, měny se nesčítají, neznámá částka je null
 * (nikdy nula). Kontrakt v docs/recurrence.md.
 */
export const COST_GROUPS = ['essential', 'savings', 'optional'] as const;
export type CostGroup = (typeof COST_GROUPS)[number];

export type SeriesInput = {
  id: string;
  account_name: string | null;
  currency: string;
  counterparty_name: string | null;
  counterparty_account: string | null;
  counterparty_key: string;
  vs: string | null;
  recurrence: Interval;
  status: 'active' | 'ended';
  last_booked_at: string;
  typical_amount: number;
  amount_changed: number;
  conflicts: number;
  /** Typ a kategorie poslední platby řady. */
  tx_type: string | null;
  category_id: string | null;
  /** Poslední platba je spárovaná jako úhrada předplatného, smlouvy nebo splátka úvěru. */
  linked: number;
};
/** Platba řady (záporná částka) s datem zaúčtování. */
export type SeriesPayment = { series_id: string; booked_at: string; amount: number };

export type ExclusionReason = 'card' | 'own_account' | 'linked' | 'subscription' | 'contract';
export const EXCLUSION_TEXT: Record<ExclusionReason, string> = {
  card: 'platba bez čísla protiúčtu (karta)',
  own_account: 'převod na vlastní účet',
  linked: 'spárovaná úhrada předplatného, smlouvy nebo úvěru',
  subscription: 'je v souhrnu předplatných',
  contract: 'je evidovaná jako smlouva',
};

export type Identity = { counterparty_key: string | null; vs: string | null };

export type SeriesContext = {
  isOwnAccount: (counterparty: string, currency: string) => boolean;
  subscriptions: Identity[];
  contracts: Identity[];
};

export function seriesExclusion(s: SeriesInput, ctx: SeriesContext): ExclusionReason | null {
  if (!s.counterparty_account) return 'card';
  if (
    s.tx_type === 'internal_transfer' ||
    s.tx_type === 'tenant_transfer' ||
    ctx.isOwnAccount(s.counterparty_account, s.currency)
  )
    return 'own_account';
  if (s.linked) return 'linked';
  const same = (i: Identity) =>
    i.counterparty_key === s.counterparty_key && (i.vs === null || i.vs === s.vs);
  if (ctx.subscriptions.some(same)) return 'subscription';
  if (ctx.contracts.some(same)) return 'contract';
  return null;
}

/** Skupina řady podle typu a kategorie poslední platby. */
export function seriesGroup(s: SeriesInput, optional: Set<string>): CostGroup {
  if (s.tx_type === 'investment') return 'savings';
  return s.category_id && optional.has(s.category_id) ? 'optional' : 'essential';
}

export type LineState = 'paid' | 'expected' | 'late';

export type CostLine = {
  source: 'series' | 'subscriptions' | 'contract' | 'loan';
  key: string;
  group: CostGroup;
  /** Kořen kategorie nebo pevný oddíl (předplatná, smlouvy, úvěry), podle něj se řádky seskupí. */
  section: string;
  label: string;
  details: string[];
  frequency: string | null;
  currency: string;
  /** Kladná částka, null = neznámá. */
  amount: number | null;
  state: LineState;
  date: string | null;
  warnings: string[];
};

const monthOf = (date: string) => date.slice(0, 7);

/**
 * Řádek řady v měsíci: zaplacené platby řady v měsíci, jinak (jen probíhající řada, aktuální a budoucí měsíc)
 * další splatnost podle intervalu od poslední platby s obvyklou částkou.
 */
export function seriesLine(
  s: SeriesInput,
  payments: SeriesPayment[],
  month: string,
  today: string,
): { state: LineState; amount: number; date: string } | null {
  const paid = payments.filter((p) => monthOf(p.booked_at) === month);
  if (paid.length)
    return {
      state: 'paid',
      amount: -paid.reduce((sum, p) => sum + p.amount, 0),
      date: paid.map((p) => p.booked_at).sort()[paid.length - 1]!,
    };
  if (s.status !== 'active' || month < monthOf(today)) return null;
  const step = INTERVAL_MONTHS[s.recurrence];
  for (let k = 1; k <= 240; k++) {
    const due = shiftMonths(s.last_booked_at, k * step);
    const m = monthOf(due);
    if (m < month) continue;
    if (m > month) return null;
    return { state: due < today ? 'late' : 'expected', amount: -s.typical_amount, date: due };
  }
  return null;
}

export type GroupTotal = { amounts: Map<string, number>; unknown: number; lines: number };

export function totals(lines: CostLine[]): Record<CostGroup, GroupTotal> {
  const out = Object.fromEntries(
    COST_GROUPS.map((g) => [g, { amounts: new Map<string, number>(), unknown: 0, lines: 0 }]),
  ) as Record<CostGroup, GroupTotal>;
  for (const l of lines) {
    const t = out[l.group];
    t.lines++;
    if (l.amount === null) t.unknown++;
    else t.amounts.set(l.currency, (t.amounts.get(l.currency) ?? 0) + l.amount);
  }
  return out;
}

export function sumTotals(...parts: GroupTotal[]): GroupTotal {
  const out: GroupTotal = { amounts: new Map(), unknown: 0, lines: 0 };
  for (const p of parts) {
    out.unknown += p.unknown;
    out.lines += p.lines;
    for (const [c, a] of p.amounts) out.amounts.set(c, (out.amounts.get(c) ?? 0) + a);
  }
  return out;
}

/** Kategorie mimo nutné náklady včetně podkategorií (dědí se po stromu, mez proti cyklu). */
export function optionalCategories(
  categories: { id: string; parent_id: string | null; optional_cost: number }[],
): Set<string> {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const out = new Set<string>();
  for (const c of categories) {
    let cur: (typeof categories)[number] | undefined = c;
    for (let depth = 0; cur && depth < 50; depth++) {
      if (cur.optional_cost) {
        out.add(c.id);
        break;
      }
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
  }
  return out;
}
