import { allExpectations, priceAt, type Price, type Terms } from '../subscriptions/schedule';

/**
 * Čistý výpočet rozpočtu pravidelných plateb a výsledku pronajímané nemovitosti (RFIN-27) bez přístupu k datům.
 * Částky jsou celé nejmenší jednotky své měny, součty po měnách v BigInt; různé měny se nikdy nesčítají.
 * Kontrakt v docs/budget.md.
 */
export type MoneyMap = Map<string, bigint>;

export function addMoney(map: MoneyMap, currency: string, amount: number | bigint): void {
  map.set(currency, (map.get(currency) ?? 0n) + BigInt(amount));
}

export function mergeMoney(...maps: MoneyMap[]): MoneyMap {
  const out: MoneyMap = new Map();
  for (const map of maps) for (const [currency, value] of map) addMoney(out, currency, value);
  return out;
}

/**
 * Podíl částky přesným zlomkem, zaokrouhlený na nejbližší jednotku (polovina od nuly). Zbytek je dopočten
 * odečtením, takže podíl + zbytek je vždy původní částka.
 */
export function splitShare(
  amount: number,
  numerator: number,
  denominator: number,
): { part: number; rest: number } {
  if (
    !Number.isSafeInteger(amount) ||
    !Number.isSafeInteger(numerator) ||
    !Number.isSafeInteger(denominator) ||
    numerator <= 0 ||
    numerator > denominator
  )
    throw new RangeError('Neplatný podíl.');
  const total = BigInt(amount) * BigInt(numerator);
  const den = BigInt(denominator);
  let part = total / den;
  const remainder = total % den;
  if (2n * (remainder < 0n ? -remainder : remainder) >= den) part += total < 0n ? -1n : 1n;
  return { part: Number(part), rest: Number(BigInt(amount) - part) };
}

export type Range = { from: string; to: string };

export type SubscriptionBudget = {
  /** Očekávané splatnosti v období (jen období s cenou), po měnách. */
  expected: MoneyMap;
  periods: number;
  unpriced: number;
  /** Z toho se splatností nejpozději dnes. */
  due: MoneyMap;
  duePeriods: number;
  dueUnpriced: number;
  /** Očekávání za 12 měsíců od začátku období. */
  annual: MoneyMap;
  annualPeriods: number;
  annualUnpriced: number;
  /** Cena platná ke dni `priceDate` (null = žádná cena, nikoli nula). */
  price: Price | null;
};

/**
 * Očekávání jedné pravidelné platby: každá splatnost se počítá z definice s cenou platnou k ní, takže roční
 * platba je jednou ročně celou částkou a měsíční se nenásobí dvanácti (žádná dvojí normalizace).
 */
export function subscriptionBudget(
  terms: Terms,
  period: Range,
  annual: Range,
  today: string,
  priceDate: string,
): SubscriptionBudget {
  const out: SubscriptionBudget = {
    expected: new Map(),
    periods: 0,
    unpriced: 0,
    due: new Map(),
    duePeriods: 0,
    dueUnpriced: 0,
    annual: new Map(),
    annualPeriods: 0,
    annualUnpriced: 0,
    price: priceAt(terms.prices, priceDate),
  };
  for (const e of allExpectations(terms, period.from, period.to)) {
    out.periods++;
    const due = e.period <= today;
    if (due) out.duePeriods++;
    if (e.amount === null || e.currency === null) {
      out.unpriced++;
      if (due) out.dueUnpriced++;
      continue;
    }
    addMoney(out.expected, e.currency, e.amount);
    if (due) addMoney(out.due, e.currency, e.amount);
  }
  for (const e of allExpectations(terms, annual.from, annual.to)) {
    out.annualPeriods++;
    if (e.amount === null || e.currency === null) out.annualUnpriced++;
    else addMoney(out.annual, e.currency, e.amount);
  }
  return out;
}

export const RENTAL_ROLES = [
  'rent',
  'association',
  'energy',
  'repairs',
  'other_cost',
  'loan_interest',
  'loan_principal',
  'loan_payment',
] as const;
export type RentalRole = (typeof RENTAL_ROLES)[number];
export const OPERATING_ROLES: readonly RentalRole[] = [
  'rent',
  'association',
  'energy',
  'repairs',
  'other_cost',
];
export const LOAN_ROLES: readonly RentalRole[] = [
  'loan_interest',
  'loan_principal',
  'loan_payment',
];

export type Mapping = {
  id: string;
  property_id: string;
  role: RentalRole;
  category_id: string;
  account_id: string | null;
  share_numerator: number | null;
  share_denominator: number | null;
  share_evidence: string | null;
  valid_from: string;
  valid_to: string | null;
};

export type SourceRow = {
  id: string;
  account_id: string | null;
  booked_at: string;
  currency: string;
  category_id: string | null;
  type: string | null;
  amount: number;
  amount_czk: number | null;
  cash: boolean;
};

export type ExclusionReason =
  'transfer' | 'validity' | 'account' | 'ambiguous' | 'unset' | 'overflow';

export type IncludedRow<R extends SourceRow = SourceRow> = {
  row: R;
  mapping: Mapping;
  part: number;
  rest: number;
  czkPart: number | null;
};
export type ExcludedRow<R extends SourceRow = SourceRow> = {
  row: R;
  reason: ExclusionReason;
  mapping: Mapping | null;
};

export type RoleTotal = {
  amount: MoneyMap;
  czk: bigint;
  czkMissing: number;
  count: number;
  /** set = aspoň jedno mapování s ověřeným podílem; unset = mapování bez podílu; none = bez mapování. */
  status: 'set' | 'unset' | 'none';
};

export type RentalResult<R extends SourceRow = SourceRow> = {
  roles: Record<RentalRole, RoleTotal>;
  operating: MoneyMap;
  loan: MoneyMap;
  cashflow: MoneyMap;
  operatingCzk: { known: bigint; missing: number };
  cashflowCzk: { known: bigint; missing: number };
  included: IncludedRow<R>[];
  excluded: ExcludedRow<R>[];
  /** Zahrnuté splátky bez rozdělení na jistinu a úrok. */
  unsplitLoan: number;
  /** Rozdělení na jistinu a úrok je doložené (aspoň jedna zahrnutá platba úroku nebo jistiny). */
  splitAvailable: boolean;
};

/** Částka v Kč stejně jako `CZK` ve financial-summary: uložený přepočet, jinak CZK přímo, jinak neznámá. */
export function czkAmount(
  row: Pick<SourceRow, 'amount' | 'amount_czk' | 'currency'>,
): number | null {
  return row.amount_czk ?? (row.currency === 'CZK' ? row.amount : null);
}

const TRANSFERS = new Set(['internal_transfer', 'tenant_transfer']);

const applies = (m: Mapping, row: SourceRow) => {
  const day = row.booked_at.slice(0, 10);
  return day >= m.valid_from && (m.valid_to === null || day <= m.valid_to);
};
const accountFits = (m: Mapping, row: SourceRow) =>
  m.account_id === null || m.account_id === row.account_id;

/** Součet podílů jako přesný zlomek > 1? */
function overflows(shares: Mapping[]): boolean {
  let num = 0n,
    den = 1n;
  for (const m of shares) {
    num = num * BigInt(m.share_denominator!) + BigInt(m.share_numerator!) * den;
    den *= BigInt(m.share_denominator!);
  }
  return num > den;
}

/**
 * Výsledek jedné nemovitosti ze zdrojových pohybů. Pohyb se zahrne jen přes jediné platné mapování
 * nemovitosti s ověřeným podílem; převody mezi vlastními účty, nejednoznačná mapování, podíly přes všechny
 * nemovitosti nad celek a mapování bez podílu se vyloučí a uvedou s důvodem.
 */
export function rentalResult<R extends SourceRow>(
  propertyId: string,
  allMappings: Mapping[],
  rows: R[],
): RentalResult<R> {
  const own = allMappings.filter((m) => m.property_id === propertyId);
  const roles = Object.fromEntries(
    RENTAL_ROLES.map((role) => {
      const mapped = own.filter((m) => m.role === role);
      const status: RoleTotal['status'] = !mapped.length
        ? 'none'
        : mapped.some((m) => m.share_numerator !== null)
          ? 'set'
          : 'unset';
      return [role, { amount: new Map(), czk: 0n, czkMissing: 0, count: 0, status }];
    }),
  ) as Record<RentalRole, RoleTotal>;
  const included: IncludedRow<R>[] = [];
  const excluded: ExcludedRow<R>[] = [];
  for (const row of rows) {
    const candidates = own.filter((m) => m.category_id === row.category_id);
    if (!candidates.length) continue;
    if (row.type !== null && TRANSFERS.has(row.type)) {
      excluded.push({ row, reason: 'transfer', mapping: null });
      continue;
    }
    const dated = candidates.filter((m) => applies(m, row));
    const active = dated.filter((m) => accountFits(m, row));
    if (!active.length) {
      excluded.push({ row, reason: dated.length ? 'account' : 'validity', mapping: null });
      continue;
    }
    if (active.length > 1) {
      excluded.push({ row, reason: 'ambiguous', mapping: null });
      continue;
    }
    const mapping = active[0]!;
    if (mapping.share_numerator === null || mapping.share_denominator === null) {
      excluded.push({ row, reason: 'unset', mapping });
      continue;
    }
    const everywhere = allMappings.filter(
      (m) =>
        m.category_id === row.category_id &&
        m.share_numerator !== null &&
        applies(m, row) &&
        accountFits(m, row),
    );
    if (overflows(everywhere)) {
      excluded.push({ row, reason: 'overflow', mapping });
      continue;
    }
    const { part, rest } = splitShare(
      row.amount,
      mapping.share_numerator,
      mapping.share_denominator,
    );
    const czk = czkAmount(row);
    const czkPart =
      czk === null
        ? null
        : splitShare(czk, mapping.share_numerator, mapping.share_denominator).part;
    included.push({ row, mapping, part, rest, czkPart });
    const total = roles[mapping.role];
    addMoney(total.amount, row.currency, part);
    total.count++;
    if (czkPart === null) total.czkMissing++;
    else total.czk += BigInt(czkPart);
  }
  const sum = (list: readonly RentalRole[]) => mergeMoney(...list.map((r) => roles[r].amount));
  const czkOf = (list: readonly RentalRole[]) => ({
    known: list.reduce((s, r) => s + roles[r].czk, 0n),
    missing: list.reduce((s, r) => s + roles[r].czkMissing, 0),
  });
  const operating = sum(OPERATING_ROLES);
  const loan = sum(LOAN_ROLES);
  return {
    roles,
    operating,
    loan,
    cashflow: mergeMoney(operating, loan),
    operatingCzk: czkOf(OPERATING_ROLES),
    cashflowCzk: czkOf(RENTAL_ROLES),
    included,
    excluded,
    unsplitLoan: roles.loan_payment.count,
    splitAvailable: roles.loan_interest.count + roles.loan_principal.count > 0,
  };
}
