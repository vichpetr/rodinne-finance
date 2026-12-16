import { addMonths, lastDay } from '../reports';

/**
 * Čistý výpočet čistého jmění a splátkového kalendáře (RFIN-37) bez přístupu k datům. Peníze jsou celé
 * nejmenší jednotky své měny v bigint; různé měny se sčítají jen přes doložený datovaný kurz. Kontrakt
 * v docs/net-worth.md.
 */

export const ASSET_KINDS = ['real_estate', 'vehicle', 'other'] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];
export const LOAN_DIRECTIONS = ['liability', 'receivable'] as const;
export type LoanDirection = (typeof LOAN_DIRECTIONS)[number];
/** Účty, jejichž doložený zůstatek výpisu je aktivem (kreditní karta se zápornou hodnotou). */
export const BANK_KINDS = ['current', 'savings', 'credit_card', 'other', 'cash'] as const;
/** Stáří položky ve dnech, od kterého je „stará“; ocenění majetku a jistina se dokládají řidčeji. */
export const STALE_DAYS = { bank: 45, investment: 45, asset: 400, receivable: 400, liability: 400 };
/** Nejstarší kurz ČNB, který se ještě použije (víkendy, svátky); stejně jako přepočet pohybů. */
export const MAX_RATE_AGE_DAYS = 10;
export const MAX_SCHEDULE_ROWS = 600;

export type ItemClass = 'bank' | 'investment' | 'asset' | 'receivable' | 'liability';
export type ItemSource =
  'statement' | 'product_valuation' | 'account_valuation' | 'asset_value' | 'loan_balance';

export type AccountInput = {
  id: string;
  name: string;
  kind: string;
  currency: string;
  tracked: number;
  opened_at: string | null;
  closed_at: string | null;
};
export type StatementBalance = {
  account_id: string;
  as_of: string;
  balance: number;
  verification: 'verified' | 'unverified';
};
export type ProductInput = {
  id: string;
  name: string;
  currency: string;
  account_id: string | null;
  closed_at: string | null;
};
export type ProductValuation = {
  id: string;
  product_id: string;
  as_of: string;
  currency: string;
  value: number | null;
  state: string;
  selected: number;
  source_ref: string | null;
  verification: string;
  /** Otevřený rozpor zdrojů podle investic (`isOpenConflict`): výběr ho neřeší, dokud nový zdroj nezkontroluje. */
  open_conflict?: boolean;
};
export type AccountValuation = {
  id: string;
  account_id: string;
  as_of: string;
  currency: string;
  value: number;
};
export type AssetInput = {
  id: string;
  name: string;
  kind: AssetKind;
  currency: string;
  owner_person_id: string | null;
  rental_property_id: string | null;
  acquired_on: string | null;
  disposed_on: string | null;
  archived: number;
};
export type AssetValue = {
  id: string;
  asset_id: string;
  as_of: string;
  value: number;
  source_ref: string;
  source_date: string;
  verification: 'verified' | 'unverified';
  document_id: string | null;
};
export type LoanInput = {
  id: string;
  name: string;
  direction: LoanDirection;
  counterparty: string;
  currency: string;
  person_id: string | null;
  account_id: string | null;
  product_id: string | null;
  opened_on: string | null;
  maturity_on: string | null;
  fixation_end_on: string | null;
  original_principal: number | null;
  installment_amount: number | null;
  installment_day: number | null;
  installment_source: string | null;
  rental_property_id: string | null;
  rental_share_numerator: number | null;
  rental_share_denominator: number | null;
  rental_share_evidence: string | null;
  note: string | null;
  closed_on: string | null;
};
export type LoanBalance = {
  id: string;
  loan_id: string;
  as_of: string;
  principal: number;
  source_ref: string;
  source_date: string;
  verification: 'verified' | 'unverified';
  document_id: string | null;
};
export type LoanRate = {
  id: string;
  loan_id: string;
  valid_from: string;
  valid_to: string | null;
  rate: string;
  source_ref: string;
  document_id: string | null;
};
export type LoanPayment = {
  id: string;
  loan_id: string;
  kind: 'regular' | 'extra';
  paid_on: string;
  amount: number;
  transaction_id: string | null;
  account_id: string | null;
  source_ref: string | null;
  principal: number | null;
  interest: number | null;
  fees: number | null;
  split_source_ref: string | null;
  document_id: string | null;
};
export type FxRate = { currency: string; rate_date: string; czk_per_unit: number };

export type NetWorthInput = {
  accounts: AccountInput[];
  statements: StatementBalance[];
  products: ProductInput[];
  productValuations: ProductValuation[];
  accountValuations: AccountValuation[];
  assets: AssetInput[];
  assetValues: AssetValue[];
  loans: LoanInput[];
  balances: LoanBalance[];
  payments: LoanPayment[];
  rates: FxRate[];
  /** Primární měna domácnosti (RFIN-71); bez ní CZK. */
  primaryCurrency?: string;
};

export type Item = {
  class: ItemClass;
  source: ItemSource;
  refId: string;
  name: string;
  currency: string;
  /** null = hodnota k datu není doložená (nikdy nula ani dnešní hodnota zpětně). */
  amount: bigint | null;
  asOf: string | null;
  ageDays: number | null;
  state: 'ok' | 'missing' | 'conflict';
  stale: boolean;
  verification: string | null;
  sourceRef: string | null;
  /** Splátky po datu doložené jistiny (do data výpočtu); jistinu nesnižují. */
  laterPayments?: { count: number; documentedPrincipal: bigint; undocumentedSplit: number };
};
export type Excluded = { class: ItemClass; refId: string; name: string; reason: ExclusionReason };
export type ExclusionReason =
  | 'loan_account'
  | 'investment_account_statement'
  | 'replaced_by_products'
  | 'receivable_in_loans'
  | 'closed'
  | 'not_open'
  | 'untracked';

export const EXCLUSION_TEXT: Record<ExclusionReason, string> = {
  loan_account:
    'úvěrový účet: závazek se bere z doložené jistiny v evidenci úvěrů, ne ze zůstatku výpisu',
  investment_account_statement:
    'investiční účet: hodnota se bere z ocenění (investice), ne ze zůstatku výpisu',
  replaced_by_products:
    'účetní ocenění nahrazují produkty navázané na tento účet (nesčítá se dvakrát)',
  receivable_in_loans: 'produkt eviduje pohledávku z evidence úvěrů (nesčítá se dvakrát)',
  closed: 'k datu uzavřeno nebo prodáno',
  not_open: 'k datu ještě nezaloženo',
  untracked: 'nesledovaný účet',
};

export type CurrencyTotal = {
  currency: string;
  assets: bigint;
  liabilities: bigint;
  net: bigint;
  /** Všechny položky v této měně mají doloženou hodnotu k datu. */
  complete: boolean;
};

export type UsedRate = { currency: string; rateDate: string; czkPerUnit: number };
export type ConvertedTotal = {
  assets: bigint;
  liabilities: bigint;
  net: bigint;
  /** Kurz k datu je doložený pro všechny měny a všechny položky mají hodnotu. */
  complete: boolean;
  rates: UsedRate[];
  missingRates: string[];
};

export type NetWorth = {
  date: string;
  items: Item[];
  excluded: Excluded[];
  currencies: CurrencyTotal[];
  czk: ConvertedTotal;
  /** Totéž v primární měně domácnosti (RFIN-71); u CZK domácnosti shodné s `czk`. */
  primary: ConvertedTotal & { currency: string };
  complete: boolean;
  missing: number;
  conflicts: number;
  stale: number;
};

export function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

/** Nejmenší jednotky měny (CZK 2, JPY 0); neznámý kód má 2. */
export function currencyDigits(currency: string): number {
  try {
    return (
      new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
        .maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

function latest<T extends { as_of: string }>(rows: T[], date: string): T[] {
  let best: string | null = null;
  for (const r of rows) if (r.as_of <= date && (best === null || r.as_of > best)) best = r.as_of;
  return best === null ? [] : rows.filter((r) => r.as_of === best);
}

function ageOf(asOf: string | null, date: string): number | null {
  return asOf === null ? null : dayDiff(asOf, date);
}

const existsAt = (opened: string | null, closed: string | null, date: string) =>
  opened !== null && opened > date
    ? 'not_open'
    : closed !== null && closed <= date
      ? 'closed'
      : null;

function item(base: Omit<Item, 'ageDays' | 'stale'>, date: string): Item {
  const ageDays = ageOf(base.asOf, date);
  return {
    ...base,
    ageDays,
    stale: base.amount !== null && ageDays !== null && ageDays > STALE_DAYS[base.class],
  };
}

/** Kurz ČNB k datu: poslední známý den nejvýš MAX_RATE_AGE_DAYS před datem. */
export function rateAt(
  rates: FxRate[],
  currency: string,
  date: string,
): { rateDate: string; czkPerUnit: number } | null {
  const floor = addDays(date, -MAX_RATE_AGE_DAYS);
  let best: FxRate | null = null;
  for (const r of rates)
    if (
      r.currency === currency &&
      r.rate_date <= date &&
      r.rate_date >= floor &&
      (best === null || r.rate_date > best.rate_date)
    )
      best = r;
  return best ? { rateDate: best.rate_date, czkPerUnit: best.czk_per_unit } : null;
}

/** Přepočet nejmenších jednotek měny na haléře, zaokrouhleno na celé haléře. */
export function toCzk(amount: bigint, currency: string, czkPerUnit: number): bigint {
  if (currency === 'CZK') return amount;
  const scale = 10 ** (2 - currencyDigits(currency));
  const value = Math.round(Number(amount) * czkPerUnit * scale);
  if (!Number.isSafeInteger(value)) throw new RangeError('Přepočet překračuje bezpečný rozsah.');
  return BigInt(value);
}

/**
 * Jediný přepočet mezi měnami (RFIN-71): nejmenší jednotky `from` na nejmenší jednotky `to` kurzem ČNB
 * k datu (`rateAt`, poslední den nejvýš MAX_RATE_AGE_DAYS před datem). Mimo CZK křížově přes Kč za jednotku
 * obou měn. Stejná měna je beze změny; chybí-li kurz kterékoli nohy, výsledek je null (neznámý, nikdy 0).
 * Zaokrouhluje se jednou na konci na celé nejmenší jednotky cílové měny (`Math.round`, polovina nahoru),
 * do Kč přesně jako `toCzk`.
 */
export function convertMinor(
  amount: bigint,
  from: string,
  to: string,
  date: string,
  rates: FxRate[],
): { amount: bigint; rates: UsedRate[] } | null {
  if (from === to) return { amount, rates: [] };
  const fromRate = from === 'CZK' ? null : rateAt(rates, from, date);
  if (from !== 'CZK' && !fromRate) return null;
  const used: UsedRate[] = fromRate ? [{ currency: from, ...fromRate }] : [];
  if (to === 'CZK') return { amount: toCzk(amount, from, fromRate!.czkPerUnit), rates: used };
  const toRate = rateAt(rates, to, date);
  if (!toRate) return null;
  const fromDigits = currencyDigits(from),
    toDigits = currencyDigits(to);
  const value = Math.round(
    (Number(amount) * (fromRate?.czkPerUnit ?? 1) * 10 ** Math.max(0, toDigits - fromDigits)) /
      (toRate.czkPerUnit * 10 ** Math.max(0, fromDigits - toDigits)),
  );
  if (!Number.isSafeInteger(value)) throw new RangeError('Přepočet překračuje bezpečný rozsah.');
  return { amount: BigInt(value), rates: [...used, { currency: to, ...toRate }] };
}

/** Součty po měnách přepočtené do cílové měny k jednomu datu; měna bez kurzu se vyjmenuje, nesčítá. */
function convertTotals(
  totals: CurrencyTotal[],
  target: string,
  date: string,
  rates: FxRate[],
): ConvertedTotal {
  const out: ConvertedTotal = {
    assets: 0n,
    liabilities: 0n,
    net: 0n,
    complete: true,
    rates: [],
    missingRates: [],
  };
  const used = new Map<string, UsedRate>();
  for (const t of totals) {
    if (!t.complete) out.complete = false;
    const assets = convertMinor(t.assets, t.currency, target, date, rates);
    const liabilities = convertMinor(t.liabilities, t.currency, target, date, rates);
    if (!assets || !liabilities) {
      out.complete = false;
      out.missingRates.push(t.currency);
      continue;
    }
    for (const r of assets.rates) used.set(r.currency, r);
    out.assets += assets.amount;
    out.liabilities += liabilities.amount;
  }
  out.rates = [...used.values()];
  out.net = out.assets - out.liabilities;
  return out;
}

function bankItems(input: NetWorthInput, date: string, items: Item[], excluded: Excluded[]) {
  const linkedLoanAccounts = new Set(input.loans.map((l) => l.account_id).filter(Boolean));
  for (const a of input.accounts) {
    if (a.kind === 'investment') {
      excluded.push({
        class: 'bank',
        refId: a.id,
        name: a.name,
        reason: 'investment_account_statement',
      });
      continue;
    }
    if (a.kind === 'loan' || linkedLoanAccounts.has(a.id)) {
      excluded.push({ class: 'bank', refId: a.id, name: a.name, reason: 'loan_account' });
      continue;
    }
    if (!(BANK_KINDS as readonly string[]).includes(a.kind)) continue;
    if (!a.tracked) {
      excluded.push({ class: 'bank', refId: a.id, name: a.name, reason: 'untracked' });
      continue;
    }
    const gone = existsAt(a.opened_at, a.closed_at, date);
    if (gone) {
      excluded.push({ class: 'bank', refId: a.id, name: a.name, reason: gone });
      continue;
    }
    const best = latest(
      input.statements.filter((s) => s.account_id === a.id),
      date,
    )[0];
    items.push(
      item(
        {
          class: 'bank',
          source: 'statement',
          refId: a.id,
          name: a.name,
          currency: a.currency,
          amount: best ? BigInt(best.balance) : null,
          asOf: best?.as_of ?? null,
          state: best ? 'ok' : 'missing',
          verification: best?.verification ?? null,
          sourceRef: null,
        },
        date,
      ),
    );
  }
}

function productItems(input: NetWorthInput, date: string, items: Item[], excluded: Excluded[]) {
  const receivableProducts = new Set(
    input.loans
      .filter((l) => l.product_id && existsAt(l.opened_on, l.closed_on, date) === null)
      .map((l) => l.product_id),
  );
  const productAccounts = new Set<string>();
  for (const p of input.products) {
    if (p.account_id) productAccounts.add(p.account_id);
    if (receivableProducts.has(p.id)) {
      excluded.push({
        class: 'investment',
        refId: p.id,
        name: p.name,
        reason: 'receivable_in_loans',
      });
      continue;
    }
    if (p.closed_at !== null && p.closed_at <= date) {
      excluded.push({ class: 'investment', refId: p.id, name: p.name, reason: 'closed' });
      continue;
    }
    const rows = latest(
      input.productValuations.filter((v) => v.product_id === p.id),
      date,
    );
    const base = {
      class: 'investment' as const,
      source: 'product_valuation' as const,
      refId: p.id,
      name: p.name,
    };
    if (!rows.length) {
      items.push(
        item(
          {
            ...base,
            currency: p.currency,
            amount: null,
            asOf: null,
            state: 'missing',
            verification: null,
            sourceRef: null,
          },
          date,
        ),
      );
      continue;
    }
    const currencies = [...new Set(rows.map((r) => r.currency))];
    const currency = currencies.includes(p.currency)
      ? p.currency
      : currencies.length === 1
        ? currencies[0]!
        : null;
    const candidates = currency ? rows.filter((r) => r.currency === currency) : [];
    const chosen = candidates.some((r) => r.open_conflict)
      ? undefined
      : (candidates.find((r) => r.selected === 1) ??
        (candidates.length &&
        candidates.every(
          (r) => r.state === candidates[0]!.state && r.value === candidates[0]!.value,
        )
          ? candidates[0]
          : undefined));
    const asOf = rows[0]!.as_of;
    if (!chosen) {
      items.push(
        item(
          {
            ...base,
            currency: currency ?? p.currency,
            amount: null,
            asOf,
            state: 'conflict',
            verification: null,
            sourceRef: null,
          },
          date,
        ),
      );
      continue;
    }
    if (chosen.state === 'closed') {
      excluded.push({ class: 'investment', refId: p.id, name: p.name, reason: 'closed' });
      continue;
    }
    const valid = chosen.state === 'valid' && chosen.value !== null;
    items.push(
      item(
        {
          ...base,
          currency: chosen.currency,
          amount: valid ? BigInt(chosen.value!) : null,
          asOf,
          state: valid ? 'ok' : 'missing',
          verification: chosen.verification,
          sourceRef: chosen.source_ref,
        },
        date,
      ),
    );
  }
  for (const a of input.accounts) {
    const own = input.accountValuations.filter((v) => v.account_id === a.id);
    if (a.kind !== 'investment' && !own.length) continue;
    if (productAccounts.has(a.id)) {
      if (own.length)
        excluded.push({
          class: 'investment',
          refId: a.id,
          name: a.name,
          reason: 'replaced_by_products',
        });
      continue;
    }
    const gone = existsAt(a.opened_at, a.closed_at, date);
    if (gone) {
      excluded.push({ class: 'investment', refId: a.id, name: a.name, reason: gone });
      continue;
    }
    const before = own.filter((v) => v.as_of <= date);
    const currencies = [...new Set(before.map((v) => v.currency))];
    const base = {
      class: 'investment' as const,
      source: 'account_valuation' as const,
      refId: a.id,
      name: a.name,
      verification: null,
      sourceRef: null,
    };
    if (!currencies.length) {
      items.push(
        item({ ...base, currency: a.currency, amount: null, asOf: null, state: 'missing' }, date),
      );
      continue;
    }
    for (const currency of currencies.sort()) {
      const rows = latest(
        before.filter((v) => v.currency === currency),
        date,
      );
      const agree = rows.every((r) => r.value === rows[0]!.value);
      items.push(
        item(
          {
            ...base,
            currency,
            amount: agree ? BigInt(rows[0]!.value) : null,
            asOf: rows[0]!.as_of,
            state: agree ? 'ok' : 'conflict',
          },
          date,
        ),
      );
    }
  }
}

function assetItems(input: NetWorthInput, date: string, items: Item[], excluded: Excluded[]) {
  for (const a of input.assets) {
    const gone = existsAt(a.acquired_on, a.disposed_on, date);
    if (gone) {
      excluded.push({ class: 'asset', refId: a.id, name: a.name, reason: gone });
      continue;
    }
    const best = latest(
      input.assetValues.filter((v) => v.asset_id === a.id),
      date,
    )[0];
    items.push(
      item(
        {
          class: 'asset',
          source: 'asset_value',
          refId: a.id,
          name: a.name,
          currency: a.currency,
          amount: best ? BigInt(best.value) : null,
          asOf: best?.as_of ?? null,
          state: best ? 'ok' : 'missing',
          verification: best?.verification ?? null,
          sourceRef: best?.source_ref ?? null,
        },
        date,
      ),
    );
  }
}

function loanItems(input: NetWorthInput, date: string, items: Item[], excluded: Excluded[]) {
  for (const l of input.loans) {
    const cls = l.direction === 'liability' ? 'liability' : 'receivable';
    const gone = existsAt(l.opened_on, l.closed_on, date);
    if (gone) {
      excluded.push({ class: cls, refId: l.id, name: l.name, reason: gone });
      continue;
    }
    const best = latest(
      input.balances.filter((b) => b.loan_id === l.id),
      date,
    )[0];
    const later = input.payments.filter(
      (p) => p.loan_id === l.id && p.paid_on <= date && (!best || p.paid_on > best.as_of),
    );
    items.push(
      item(
        {
          class: cls,
          source: 'loan_balance',
          refId: l.id,
          name: l.name,
          currency: l.currency,
          amount: best ? BigInt(best.principal) : null,
          asOf: best?.as_of ?? null,
          state: best ? 'ok' : 'missing',
          verification: best?.verification ?? null,
          sourceRef: best?.source_ref ?? null,
          laterPayments: {
            count: later.length,
            documentedPrincipal: later.reduce((s, p) => s + BigInt(p.principal ?? 0), 0n),
            undocumentedSplit: later.filter((p) => p.principal === null).length,
          },
        },
        date,
      ),
    );
  }
}

/** Čisté jmění k přesnému datu: jen hodnoty doložené k tomuto datu nebo dříve, s jejich stářím. */
export function netWorthAt(input: NetWorthInput, date: string): NetWorth {
  const items: Item[] = [];
  const excluded: Excluded[] = [];
  bankItems(input, date, items, excluded);
  productItems(input, date, items, excluded);
  assetItems(input, date, items, excluded);
  loanItems(input, date, items, excluded);

  const byCurrency = new Map<string, CurrencyTotal>();
  for (const i of items) {
    const t = byCurrency.get(i.currency) ?? {
      currency: i.currency,
      assets: 0n,
      liabilities: 0n,
      net: 0n,
      complete: true,
    };
    if (i.amount === null) t.complete = false;
    else if (i.class === 'liability') t.liabilities += i.amount;
    else t.assets += i.amount;
    t.net = t.assets - t.liabilities;
    byCurrency.set(i.currency, t);
  }
  const currencies = [...byCurrency.values()].sort((a, b) =>
    a.currency === 'CZK' ? -1 : b.currency === 'CZK' ? 1 : a.currency.localeCompare(b.currency),
  );
  const czk = convertTotals(currencies, 'CZK', date, input.rates);
  const primaryCurrency = input.primaryCurrency ?? 'CZK';
  const primary = {
    currency: primaryCurrency,
    ...(primaryCurrency === 'CZK'
      ? czk
      : convertTotals(currencies, primaryCurrency, date, input.rates)),
  };
  const missing = items.filter((i) => i.state === 'missing').length;
  const conflicts = items.filter((i) => i.state === 'conflict').length;
  return {
    date,
    items,
    excluded,
    currencies,
    czk,
    primary,
    complete: missing === 0 && conflicts === 0,
    missing,
    conflicts,
    stale: items.filter((i) => i.stale).length,
  };
}

/** Konce posledních `months` ukončených měsíců a dnešek (vzestupně). */
export function seriesDates(today: string, months: number): string[] {
  const current = today.slice(0, 7);
  const out: string[] = [];
  for (let i = months; i >= 1; i--) out.push(lastDay(addMonths(current, -i)));
  out.push(today);
  return out;
}

// ---------- Úvěry ----------

const RATE_SCALE = 1_000_000n;

/** Sazba v procentech p. a. jako přesný desetinný text (nejvýš 6 desetinných míst, 0–100). */
export function normalizeRate(text: string): string | null {
  const t = text.trim().replace(',', '.');
  if (!/^\d{1,3}(\.\d{1,6})?$/.test(t)) return null;
  const [int, frac = ''] = t.split('.');
  const normalized = `${BigInt(int!)}${frac.replace(/0+$/, '') ? `.${frac.replace(/0+$/, '')}` : ''}`;
  return parseRate(normalized) > 100n * RATE_SCALE ? null : normalized;
}

/** Sazba v milióntinách procenta. */
export function parseRate(text: string): bigint {
  const [int, frac = ''] = text.split('.');
  return BigInt(int!) * RATE_SCALE + BigInt((frac + '000000').slice(0, 6));
}

/** Zaokrouhlení podílu na celé jednotky, polovina nahoru (jen nezáporné hodnoty). */
function roundDiv(value: bigint, divisor: bigint): bigint {
  return (2n * value + divisor) / (2n * divisor);
}

/** Měsíční úrok z jistiny: jistina × sazba ÷ 100 ÷ 12, zaokrouhleno na nejmenší jednotku. */
export function monthlyInterest(principal: bigint, rate: string): bigint {
  return roundDiv(principal * parseRate(rate), 100n * 12n * RATE_SCALE);
}

export function rateOn(rates: LoanRate[], date: string): LoanRate | null {
  let best: LoanRate | null = null;
  for (const r of rates)
    if (
      r.valid_from <= date &&
      (r.valid_to === null || r.valid_to >= date) &&
      (best === null || r.valid_from > best.valid_from)
    )
      best = r;
  return best;
}

/** Den splatnosti v měsíci, zkrácený na poslední skutečný den měsíce. */
export function dueDate(month: string, day: number): string {
  const last = lastDay(month);
  return Number(last.slice(8)) < day ? last : `${month}-${String(day).padStart(2, '0')}`;
}

export type ScheduleRow = {
  due: string;
  rate: string;
  interest: bigint;
  principal: bigint;
  payment: bigint;
  /** Mimořádná úhrada jistiny s doloženým rozpisem započtená před touto splátkou. */
  extraPrincipal: bigint;
  remaining: bigint;
  status: 'paid' | 'unmatched' | 'planned';
  paidAmount: bigint | null;
  last: boolean;
};

export type ScheduleStop =
  | 'repaid'
  | 'no_balance'
  | 'no_installment'
  | 'no_rate'
  | 'negative_amortization'
  | 'maturity'
  | 'limit';

export type Schedule = {
  anchor: { asOf: string; principal: bigint } | null;
  rows: ScheduleRow[];
  stop: ScheduleStop;
  /** Datum, kde výpočet skončil kvůli chybějícímu údaji. */
  stoppedAt: string | null;
  /** Zbytek jistiny ke splatnosti, který kalendář splátkou nepokryje. */
  balloon: bigint | null;
  ignoredExtras: number;
  assumptions: string[];
};

/**
 * Dopočtený (neověřený) splátkový kalendář od poslední doložené jistiny. Nepřepisuje doložený zůstatek,
 * nevytváří pohyby a zastaví se, jakmile chybí sazba nebo splátka nepokryje úrok.
 */
export function loanSchedule(
  loan: Pick<LoanInput, 'installment_amount' | 'installment_day' | 'maturity_on' | 'currency'>,
  balances: LoanBalance[],
  rates: LoanRate[],
  payments: LoanPayment[],
  today: string,
): Schedule {
  const anchorRow = latest(balances, today)[0];
  const assumptions = [
    'Neověřený dopočet: nepřepisuje doloženou jistinu a nevytváří žádné pohyby.',
    'Úrok splátky = zbývající jistina × roční sazba platná ke dni splatnosti ÷ 12, zaokrouhleno na nejmenší jednotku měny (polovina nahoru); bez denního úročení.',
    'Splátka je evidovaná pravidelná měsíční splátka; jistina = splátka − úrok, poslední splátka = zbytek jistiny + úrok.',
    'Mimořádná úhrada se započte jen s doloženým rozpisem jistiny, před úrokem nejbližší další splátky.',
    'Den splatnosti po konci měsíce se zkrátí na poslední den měsíce.',
  ];
  const empty = (stop: ScheduleStop): Schedule => ({
    anchor: anchorRow ? { asOf: anchorRow.as_of, principal: BigInt(anchorRow.principal) } : null,
    rows: [],
    stop,
    stoppedAt: null,
    balloon: null,
    ignoredExtras: 0,
    assumptions,
  });
  if (!anchorRow) return empty('no_balance');
  if (BigInt(anchorRow.principal) === 0n) return empty('repaid');
  if (loan.installment_amount === null || loan.installment_day === null)
    return empty('no_installment');
  const installment = BigInt(loan.installment_amount);
  const extras = payments
    .filter((p) => p.kind === 'extra' && p.paid_on > anchorRow.as_of)
    .sort((a, b) => a.paid_on.localeCompare(b.paid_on));
  const usable = extras.filter((p) => p.principal !== null);
  const regularByMonth = new Map<string, bigint>();
  for (const p of payments)
    if (p.kind === 'regular' && p.paid_on > anchorRow.as_of)
      regularByMonth.set(
        p.paid_on.slice(0, 7),
        (regularByMonth.get(p.paid_on.slice(0, 7)) ?? 0n) + BigInt(p.amount),
      );

  let remaining = BigInt(anchorRow.principal);
  let month = anchorRow.as_of.slice(0, 7);
  if (dueDate(month, loan.installment_day) <= anchorRow.as_of) month = addMonths(month, 1);
  const rows: ScheduleRow[] = [];
  let extraIndex = 0;
  let stop: ScheduleStop;
  let stoppedAt: string | null = null;
  let balloon: bigint | null = null;
  for (;;) {
    if (rows.length >= MAX_SCHEDULE_ROWS) {
      stop = 'limit';
      break;
    }
    const due = dueDate(month, loan.installment_day);
    if (loan.maturity_on !== null && due > loan.maturity_on) {
      while (extraIndex < usable.length && usable[extraIndex]!.paid_on <= loan.maturity_on) {
        const p = BigInt(usable[extraIndex]!.principal!);
        remaining -= p > remaining ? remaining : p;
        extraIndex++;
      }
      if (remaining === 0n) stop = 'repaid';
      else {
        stop = 'maturity';
        balloon = remaining;
      }
      break;
    }
    let extraPrincipal = 0n;
    while (extraIndex < usable.length && usable[extraIndex]!.paid_on < due) {
      const p = BigInt(usable[extraIndex]!.principal!);
      const applied = p > remaining ? remaining : p;
      extraPrincipal += applied;
      remaining -= applied;
      extraIndex++;
    }
    if (remaining === 0n) {
      stop = 'repaid';
      break;
    }
    const rate = rateOn(rates, due);
    if (!rate) {
      stop = 'no_rate';
      stoppedAt = due;
      break;
    }
    const interest = monthlyInterest(remaining, rate.rate);
    if (interest >= installment) {
      stop = 'negative_amortization';
      stoppedAt = due;
      break;
    }
    let principal = installment - interest;
    let last = false;
    if (principal >= remaining) {
      principal = remaining;
      last = true;
    }
    remaining -= principal;
    const paid = regularByMonth.get(month) ?? null;
    rows.push({
      due,
      rate: rate.rate,
      interest,
      principal,
      payment: principal + interest,
      extraPrincipal,
      remaining,
      status: due > today ? 'planned' : paid !== null ? 'paid' : 'unmatched',
      paidAmount: paid,
      last,
    });
    if (last) {
      stop = 'repaid';
      break;
    }
    if (loan.maturity_on !== null && due >= loan.maturity_on) {
      stop = 'maturity';
      balloon = remaining;
      break;
    }
    month = addMonths(month, 1);
  }
  return {
    anchor: { asOf: anchorRow.as_of, principal: BigInt(anchorRow.principal) },
    rows,
    stop,
    stoppedAt,
    balloon,
    ignoredExtras: extras.length - usable.length,
    assumptions,
  };
}

export type ClosedLoanInterest =
  | { kind: 'documented'; amount: bigint; payments: number }
  | { kind: 'estimate'; amount: bigint; payments: number }
  | { kind: 'unknown'; reason: 'no_payments' | 'no_principal' | 'incomplete' };

/**
 * Úrok za celý uzavřený úvěr (RFIN-64): součet úroků doložených rozpisů, mají-li rozpis všechny evidované platby;
 * jinak odhad „součet splátek − původní jistina“ (zahrnuje i poplatky). Neznámý úrok je unknown, nikdy nula.
 */
export function closedLoanInterest(
  loan: Pick<LoanInput, 'original_principal'>,
  payments: Pick<LoanPayment, 'amount' | 'interest'>[],
): ClosedLoanInterest {
  if (!payments.length) return { kind: 'unknown', reason: 'no_payments' };
  if (payments.every((p) => p.interest !== null))
    return {
      kind: 'documented',
      amount: payments.reduce((s, p) => s + BigInt(p.interest!), 0n),
      payments: payments.length,
    };
  if (loan.original_principal === null) return { kind: 'unknown', reason: 'no_principal' };
  const amount =
    payments.reduce((s, p) => s + BigInt(p.amount), 0n) - BigInt(loan.original_principal);
  return amount < 0n
    ? { kind: 'unknown', reason: 'incomplete' }
    : { kind: 'estimate', amount, payments: payments.length };
}
