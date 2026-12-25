import { addDays, convertMinor, type FxRate } from '../networth/compute';
import type { TenantScope } from '../tenancy';
import { minorDigits } from './money';

/** Jeden titul v rozpisu produktového snímku (`valuations.positions`, RFIN-96). */
export type Position = {
  name: string;
  ticker?: string | null;
  isin?: string | null;
  quantity?: string | null;
  unit?: string | null;
  price?: string | null;
  priceCurrency?: string | null;
  valueMinor?: number | null;
  currency?: string | null;
};

const DECIMAL = /^\d+(?:\.\d+)?$/;
/** Množství × cena v nejmenších jednotkách měny ceny; mimo přesný desetinný zápis `null`. */
export function multiplyMinor(quantity: string, price: string, currency: string): number | null {
  if (!DECIMAL.test(quantity) || !DECIMAL.test(price)) return null;
  const parts = [quantity, price].map((t) => t.split('.') as [string, string?]);
  const scale = parts.reduce((n, [, frac]) => n + (frac?.length ?? 0), 0);
  const raw = parts.reduce((n, [int, frac]) => n * BigInt(int + (frac ?? '')), 1n);
  const divisor = 10n ** BigInt(scale);
  const value = (raw * 10n ** BigInt(minorDigits(currency)) * 2n + divisor) / (divisor * 2n);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

/** Hodnota titulu: doložená, jinak kusy × cena (`derived`), jinak neznámá. */
export function positionValue(
  p: Position,
): { valueMinor: number; currency: string; derived: boolean } | null {
  if (p.valueMinor != null && p.currency)
    return { valueMinor: p.valueMinor, currency: p.currency, derived: false };
  if (!p.quantity || !p.price || !p.priceCurrency) return null;
  const value = multiplyMinor(p.quantity, p.price, p.priceCurrency);
  return value === null ? null : { valueMinor: value, currency: p.priceCurrency, derived: true };
}

export type SnapshotDetail = {
  valuationId: string;
  productId: string;
  asOf: string;
  valueMinor: number | null;
  currency: string;
  source: 'product' | 'statement';
  sourceRef: string | null;
  positions: Position[];
};

type DetailRow = {
  id: string;
  product_id: string;
  product_name: string;
  isin: string | null;
  ticker: string | null;
  as_of: string;
  value: number | null;
  currency: string;
  quantity: string | null;
  price: string | null;
  price_currency: string | null;
  unit: string | null;
  positions: string | null;
  source_ref: string | null;
  detail_source: string | null;
};
const DETAIL_COLUMNS = `v.id, v.product_id, p.name AS product_name, p.isin, p.ticker, v.as_of, v.value, v.currency,
  v.quantity, v.price, v.price_currency, v.unit, v.positions, v.source_ref, v.detail_source`;
const HAS_DETAIL = '(v.positions IS NOT NULL OR v.quantity IS NOT NULL OR v.price IS NOT NULL)';

function detailOf(r: DetailRow): SnapshotDetail {
  return {
    valuationId: r.id,
    productId: r.product_id,
    asOf: r.as_of,
    valueMinor: r.value,
    currency: r.currency,
    source: 'product',
    sourceRef: r.detail_source ?? r.source_ref,
    positions: r.positions
      ? (JSON.parse(r.positions) as Position[])
      : [
          {
            name: r.product_name,
            isin: r.isin,
            ticker: r.ticker,
            quantity: r.quantity,
            unit: r.unit,
            price: r.price,
            priceCurrency: r.price_currency,
            valueMinor: r.value,
            currency: r.currency,
          },
        ],
  };
}

/** Vybrané snímky jednoho produktu s kusy, cenou nebo rozpisem titulů, od nejnovějšího. */
export async function productDetails(
  scope: TenantScope,
  productId: string,
  to: string,
): Promise<SnapshotDetail[]> {
  scope.require('investments', 'read');
  const rows = await scope
    .prepare(
      `SELECT ${DETAIL_COLUMNS} FROM valuations v
        JOIN investment_products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
        WHERE v.tenant_id = ?1 AND v.product_id = ?2 AND v.selected = 1 AND v.state = 'valid' AND v.as_of <= ?3 AND ${HAS_DETAIL}
        ORDER BY v.as_of DESC, v.id LIMIT 60`,
      productId,
      to,
    )
    .all<DetailRow>();
  return rows.results.map(detailOf);
}

/**
 * Poslední známý rozpis každého produktu k datu: nejdřív produktový snímek, jinak pozice posledního výpisu
 * účtu, který patří jedinému neuzavřenému produktu (u sdíleného účtu nejde pozice produktu přiřadit).
 */
export async function latestDetails(
  scope: TenantScope,
  productIds: string[],
  to: string,
): Promise<Map<string, SnapshotDetail>> {
  scope.require('investments', 'read');
  const out = new Map<string, SnapshotDetail>();
  if (!productIds.length) return out;
  const own = await scope
    .prepare(
      `SELECT ${DETAIL_COLUMNS} FROM json_each(?2) i
        CROSS JOIN investment_products p ON p.tenant_id = ?1 AND p.id = i.value
        CROSS JOIN valuations v ON v.tenant_id = ?1 AND v.product_id = p.id AND v.currency = p.currency
          AND v.selected = 1 AND v.state = 'valid' AND ${HAS_DETAIL}
          AND v.as_of = (SELECT max(v.as_of) FROM valuations v WHERE v.tenant_id = ?1 AND v.product_id = p.id
            AND v.currency = p.currency AND v.selected = 1 AND v.state = 'valid' AND v.as_of <= ?3 AND ${HAS_DETAIL})`,
      JSON.stringify(productIds),
      to,
    )
    .all<DetailRow>();
  for (const r of own.results) out.set(r.product_id, detailOf(r));
  const rest = productIds.filter((id) => !out.has(id));
  if (!rest.length) return out;
  const held = await scope
    .prepare(
      `SELECT p.id AS product_id, v.id, v.as_of, v.value, v.currency, h.name, h.isin, h.units, h.price, h.value AS holding_value
        FROM json_each(?2) i
        CROSS JOIN investment_products p ON p.tenant_id = ?1 AND p.id = i.value AND p.account_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM investment_products other WHERE other.tenant_id = ?1
            AND other.account_id = p.account_id AND other.id != p.id AND (other.closed_at IS NULL OR other.closed_at > ?3))
        CROSS JOIN valuations v ON v.id = (SELECT a.id FROM valuations a WHERE a.tenant_id = ?1 AND a.account_id = p.account_id
          AND a.as_of <= ?3 AND a.currency = p.currency
          AND EXISTS (SELECT 1 FROM valuation_holdings x WHERE x.tenant_id = ?1 AND x.valuation_id = a.id)
          ORDER BY a.as_of DESC, a.id LIMIT 1) AND v.tenant_id = ?1
        CROSS JOIN valuation_holdings h ON h.tenant_id = ?1 AND h.valuation_id = v.id
        ORDER BY p.id, h.position LIMIT 1000`,
      JSON.stringify(rest),
      to,
    )
    .all<{
      product_id: string;
      id: string;
      as_of: string;
      value: number;
      currency: string;
      name: string;
      isin: string | null;
      units: string | null;
      price: string | null;
      holding_value: number;
    }>();
  for (const r of held.results) {
    const detail = out.get(r.product_id) ?? {
      valuationId: r.id,
      productId: r.product_id,
      asOf: r.as_of,
      valueMinor: r.value,
      currency: r.currency,
      source: 'statement' as const,
      sourceRef: null,
      positions: [],
    };
    // Kusy a cena z výpisu jsou neinterpretovaný text parseru: jen k zobrazení, hodnota je doložená.
    detail.positions.push({
      name: r.name,
      isin: r.isin,
      quantity: r.units,
      price: r.price,
      valueMinor: r.holding_value,
      currency: r.currency,
    });
    out.set(r.product_id, detail);
  }
  return out;
}

export type HeldTitle = {
  key: string;
  name: string;
  isin: string | null;
  ticker: string | null;
  productIds: string[];
  /** Hodnota v cílové měně; `null` = neznámá nebo bez kurzu. */
  valueMinor: number | null;
  share: number | null;
  derived: boolean;
  oldestDate: string;
  /** Produkt bez rozpisu stojí v přehledu jako jeden titul. */
  wholeProduct: boolean;
};
export type Holdings = {
  currency: string;
  titles: HeldTitle[];
  totalMinor: number;
  /** Část hodnoty rozepsaných produktů, kterou tituly nepokrývají (hotovost, nerozepsané). */
  uncoveredMinor: number;
  unknown: number;
  largest: number | null;
  topFive: number | null;
  /** 1 / součet čtverců podílů: kolika stejně velkým titulům portfolio odpovídá. */
  effectiveCount: number | null;
};

/** Starší rozpis (roční výpis má rok a kus) už o dnešním složení nevypovídá. */
const MAX_DETAIL_AGE_DAYS = 400;
/** Tituly napříč produkty: stejný ISIN se sečte, produkt bez aktuálního rozpisu je jeden titul. */
export function holdingsOverview(
  products: {
    productId: string;
    name: string;
    currency: string;
    valueMinor: number | null;
    date: string | null;
  }[],
  details: ReadonlyMap<string, SnapshotDetail>,
  currency: string,
  rates: FxRate[],
): Holdings {
  const titles = new Map<string, HeldTitle>();
  let uncoveredMinor = 0;
  const convert = (minor: number, from: string, date: string) => {
    const c = convertMinor(BigInt(minor), from, currency, date, rates);
    return c ? Number(c.amount) : null;
  };
  const add = (
    key: string,
    base: Pick<HeldTitle, 'name' | 'isin' | 'ticker' | 'derived' | 'wholeProduct'>,
    productId: string,
    value: number | null,
    date: string,
  ) => {
    const t = titles.get(key);
    if (!t) {
      titles.set(key, {
        key,
        ...base,
        productIds: [productId],
        valueMinor: value,
        share: null,
        oldestDate: date,
      });
      return;
    }
    if (!t.productIds.includes(productId)) t.productIds.push(productId);
    t.valueMinor = t.valueMinor === null || value === null ? null : t.valueMinor + value;
    t.derived ||= base.derived;
    t.ticker ??= base.ticker;
    if (date < t.oldestDate) t.oldestDate = date;
  };
  for (const p of products) {
    const d = details.get(p.productId);
    if (!d || (p.date && d.asOf < addDays(p.date, -MAX_DETAIL_AGE_DAYS))) {
      if (p.valueMinor === null || !p.date) continue;
      add(
        `product:${p.productId}`,
        { name: p.name, isin: null, ticker: null, derived: false, wholeProduct: true },
        p.productId,
        convert(p.valueMinor, p.currency, p.date),
        p.date,
      );
      continue;
    }
    let covered: number | null = 0;
    d.positions.forEach((pos) => {
      const v = positionValue(pos);
      const value = v ? convert(v.valueMinor, v.currency, d.asOf) : null;
      covered = covered === null || value === null ? null : covered + value;
      add(
        pos.isin ? `isin:${pos.isin}` : `${p.productId}:${pos.ticker ?? pos.name}`,
        {
          name: pos.name,
          isin: pos.isin ?? null,
          ticker: pos.ticker ?? null,
          derived: v?.derived ?? false,
          wholeProduct: false,
        },
        p.productId,
        value,
        d.asOf,
      );
    });
    const whole = d.valueMinor === null ? null : convert(d.valueMinor, d.currency, d.asOf);
    if (whole !== null && covered !== null && whole > covered) uncoveredMinor += whole - covered;
  }
  const list = [...titles.values()];
  const totalMinor = list.reduce((n, t) => n + (t.valueMinor ?? 0), uncoveredMinor);
  for (const t of list)
    t.share = t.valueMinor === null || totalMinor <= 0 ? null : t.valueMinor / totalMinor;
  list.sort(
    (a, b) => (b.valueMinor ?? -1) - (a.valueMinor ?? -1) || a.name.localeCompare(b.name, 'cs'),
  );
  const unknown = list.filter((t) => t.valueMinor === null).length;
  const shares = list.map((t) => t.share ?? 0);
  // Neznámá hodnota titulu by podíly ostatních nadhodnotila, koncentrace je pak neznámá.
  const usable = !unknown && totalMinor > 0;
  const squares = shares.reduce((n, s) => n + s * s, 0);
  return {
    currency,
    titles: list,
    totalMinor,
    uncoveredMinor,
    unknown,
    largest: usable ? (shares[0] ?? null) : null,
    topFive: usable ? shares.slice(0, 5).reduce((n, s) => n + s, 0) : null,
    effectiveCount: usable && squares > 0 ? 1 / squares : null,
  };
}

export type PriceChange = { from: string; to: string; first: string; last: string; change: number };
/** Změna ceny za kus mezi prvním a posledním bodem v téže měně (bez dividend, není to výnos). */
export function priceChange(
  points: { date: string; price: string; currency: string }[],
): PriceChange | null {
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date));
  const last = sorted.at(-1);
  const first = last && sorted.find((p) => p.currency === last.currency && DECIMAL.test(p.price));
  if (!last || !first || first === last || !DECIMAL.test(last.price) || !Number(first.price))
    return null;
  return {
    from: first.date,
    to: last.date,
    first: first.price,
    last: last.price,
    change: Number(last.price) / Number(first.price) - 1,
  };
}
