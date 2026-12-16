import type { Row } from '../changes';
import { calendarDate, clipOutput, outputFits } from '../mcp/read-common';
import { maskAccounts } from '../mcp/mask';
import { ToolError } from '../mcp/tools';
import { ownData } from '../mcp/write-validation';
import { TenantAccessError, type TenantScope } from '../tenancy';
import { decimal, investmentError, proposeInvestment, requireInvestmentOwner } from './domain';
import { minorDigits } from './money';
import { ASSET_TYPES } from './schema';

export const MAX_IMPORT_ROWS = 5000;
const MAX_ALIASES = 500;
const MAX_CONTROL_TOTALS = 2000;
const SNAPSHOTS_PER_SET = 20;
const MAX_EXISTING = 50000;

export type ImportRow = {
  source: { file: string; sheet?: string | null; cell: string };
  date?: string | null;
  product?: string | null;
  productId?: string | null;
  personId?: string | null;
  assetType?: string | null;
  currency?: string | null;
  value: string;
  quantity?: string | null;
  unit?: string | null;
  price?: string | null;
  priceCurrency?: string | null;
};
export type ControlTotal = {
  date: string;
  currency: string;
  total: string;
  source?: string | null;
};
export type HistoryImportInput = {
  rows: ImportRow[];
  aliases?: Record<string, string>;
  controlTotals?: ControlTotal[];
  maxListed?: number;
  reason?: string;
  maxSets?: number;
};
export type KnownProduct = {
  id: string;
  assetType: string;
  personId: string | null;
  aliases: { name: string; from: string; to?: string | null }[];
};
/** Uložený snímek (`changeSetId` null) nebo vložení snímku v čekajícím návrhu. */
export type ExistingSnapshot = {
  valuationId: string;
  changeSetId: string | null;
  productId: string;
  asOf: string;
  currency: string;
  state: string;
  valueMinor: number | null;
  quantity: string | null;
  price: string | null;
  priceCurrency: string | null;
  unit: string | null;
  origin: string | null;
  sourceRef: string | null;
  sourceDate: string | null;
  chosen: boolean;
};

export type RejectReason =
  | 'date_missing'
  | 'date_incomplete'
  | 'date_not_iso'
  | 'date_invalid'
  | 'product_missing'
  | 'product_unknown'
  | 'product_ambiguous'
  | 'product_id_unknown'
  | 'person_mismatch'
  | 'asset_type_mismatch'
  | 'asset_type_invalid'
  | 'currency_missing'
  | 'currency_invalid'
  | 'currency_mismatch'
  | 'value_empty'
  | 'value_dash'
  | 'formula_error'
  | 'value_unparseable'
  | 'value_ambiguous'
  | 'value_negative'
  | 'value_too_precise'
  | 'value_too_large'
  | 'quantity_invalid'
  | 'price_invalid'
  | 'unit_missing'
  | 'price_currency_missing';
/** Důvody, které vyžadují rozhodnutí člověka (identita, období, rozpor s evidencí), ne opravu buňky. */
const REVIEW: ReadonlySet<RejectReason> = new Set([
  'date_incomplete',
  'date_not_iso',
  'product_unknown',
  'product_ambiguous',
  'product_id_unknown',
  'person_mismatch',
  'asset_type_mismatch',
  'currency_mismatch',
]);

type Status = 'accepted' | 'duplicate' | 'conflict' | 'rejected';
type Detail = {
  quantity: string | null;
  price: string | null;
  priceCurrency: string | null;
  unit: string | null;
};
type Normalized = Detail & {
  index: number;
  source: string;
  alias: string | null;
  productId: string;
  date: string;
  currency: string;
  valueMinor: number;
};
type RowReport = {
  index: number;
  source: string;
  status: Status;
  reason: string;
  review?: boolean;
  alias?: string | null;
  productId?: string;
  date?: string;
  currency?: string;
  valueMinor?: number;
  quantity?: string | null;
  unit?: string | null;
  price?: string | null;
  priceCurrency?: string | null;
  duplicateOf?: number;
  existing?: ReturnType<typeof existingView>[];
  existingCount?: number;
  otherRows?: { index: number; source: string; valueMinor: number; quantity: string | null }[];
  otherRowCount?: number;
};

const fail = (reason: RejectReason) => ({ ok: false as const, reason });
const SYMBOLS: Record<string, string> = { kč: 'CZK', '€': 'EUR', $: 'USD', '£': 'GBP' };
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
const TOKEN = '(?:[Kk][Čč]|€|\\$|£|[A-Z]{3})';
const PREFIX = new RegExp(`^(${TOKEN})\\s*(.*)$`);
const SUFFIX = new RegExp(`^(.*?)\\s*(${TOKEN})$`);
const currencyToken = (token: string) =>
  SYMBOLS[token.toLowerCase()] ?? (CURRENCIES.has(token) ? token : null);

export type ParsedNumber = {
  ok: true;
  int: string;
  frac: string;
  negative: boolean;
  currency: string | null;
};
/**
 * Text buňky v českém formátu: mezery (i nezlomitelné) jako oddělovač tisíců, desetinná čárka,
 * „Kč“/„€“/ISO kód před nebo za číslem, „,-“ za celou částkou. Tečka je desetinná jen tam,
 * kde nemůže být oddělovačem tisíců („1.234“ je nejednoznačné).
 */
export function parseCzechNumber(raw: string): ParsedNumber | { ok: false; reason: RejectReason } {
  let text = raw
    .normalize('NFC')
    .replace(/[\u00a0\u2007\u2009\u202f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return fail('value_empty');
  if (text.startsWith('#')) return fail('formula_error');
  if (/^[-‐‑‒–—−]+$/.test(text)) return fail('value_dash');
  let currency: string | null = null;
  const suffix = SUFFIX.exec(text);
  if (suffix && /\d|[-–—]$/.test(suffix[1]!)) {
    currency = currencyToken(suffix[2]!);
    if (!currency) return fail('value_unparseable');
    text = suffix[1]!.trim();
  }
  const prefix = PREFIX.exec(text);
  if (prefix) {
    if (currency) return fail('value_unparseable');
    currency = currencyToken(prefix[1]!);
    if (!currency) return fail('value_unparseable');
    text = prefix[2]!.trim();
  }
  let negative = false;
  const parenthesized = /^\((.*)\)$/.exec(text);
  if (parenthesized) {
    negative = true;
    text = parenthesized[1]!.trim();
  }
  if (/^[-−]/.test(text)) {
    negative = true;
    text = text.slice(1).trim();
  } else if (text.startsWith('+')) text = text.slice(1).trim();
  text = text.replace(/,[-–—]$/, '');
  let int: string, frac: string;
  let m: RegExpExecArray | null;
  if ((m = /^(\d{1,3}(?: \d{3})+)(?:,(\d+))?$/.exec(text)))
    [int, frac] = [m[1]!.replaceAll(' ', ''), m[2] ?? ''];
  else if ((m = /^(\d+)(?:,(\d+))?$/.exec(text))) [int, frac] = [m[1]!, m[2] ?? ''];
  else if ((m = /^(\d{1,3}(?:\.\d{3})+),(\d+)$/.exec(text)))
    [int, frac] = [m[1]!.replaceAll('.', ''), m[2]!];
  else if (/^\d{1,3}\.\d{3}$/.test(text)) return fail('value_ambiguous');
  else if ((m = /^(\d+)\.(\d+)$/.exec(text))) [int, frac] = [m[1]!, m[2]!];
  else if ((m = /^(\d{1,3}(?:\.\d{3}){2,})$/.exec(text)))
    [int, frac] = [m[1]!.replaceAll('.', ''), ''];
  else return fail('value_unparseable');
  return {
    ok: true,
    int: int.replace(/^0+(?=\d)/, ''),
    frac: frac.replace(/0+$/, ''),
    negative,
    currency,
  };
}

/** Přesně na celé nejmenší jednotky měny; víc desetinných míst se nezaokrouhluje, ale odmítne. */
export function toMinorUnits(
  parsed: ParsedNumber,
  currency: string,
): { ok: true; value: number } | { ok: false; reason: RejectReason } {
  const digits = minorDigits(currency);
  if (parsed.frac.length > digits) return fail('value_too_precise');
  const value =
    BigInt(parsed.int) * 10n ** BigInt(digits) + BigInt(parsed.frac.padEnd(digits, '0') || '0');
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return fail('value_too_large');
  return { ok: true, value: Number(parsed.negative ? -value : value) };
}

const toDecimal = (parsed: ParsedNumber) => {
  try {
    return decimal(parsed.frac ? `${parsed.int}.${parsed.frac}` : parsed.int);
  } catch {
    return null;
  }
};

export function aliasKey(value: string): string {
  return value.normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('cs-CZ');
}

function importDate(
  raw: string | null | undefined,
): { ok: true; date: string } | ReturnType<typeof fail> {
  const text = (raw ?? '').trim();
  if (!text) return fail('date_missing');
  if (/^\d{4}-\d{2}-\d{2}$/.test(text))
    return calendarDate(text) ? { ok: true, date: text } : fail('date_invalid');
  if (/^\d{1,2}\.\s?\d{1,2}\.\s?\d{4}$/.test(text)) return fail('date_not_iso');
  return fail('date_incomplete');
}

function sourceText(source: ImportRow['source']): string {
  return [source.file, source.sheet, source.cell]
    .map((part) => (part ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' / ');
}

function currencyCode(value: string | null | undefined): string | null | false {
  const text = (value ?? '').trim();
  if (!text) return null;
  const code = currencyToken(text) ?? text.toUpperCase();
  return CURRENCIES.has(code) ? code : false;
}

function checkInput(input: HistoryImportInput) {
  if (!ownData(input) || !input || !Array.isArray(input.rows)) throw investmentError();
  if (!input.rows.length || input.rows.length > MAX_IMPORT_ROWS)
    throw new ToolError(`Import přijímá 1–${MAX_IMPORT_ROWS} řádků; větší podklad rozdělte.`);
  if (Object.keys(input.aliases ?? {}).length > MAX_ALIASES)
    throw new ToolError(`Mapa aliasů má nejvýš ${MAX_ALIASES} položek.`);
  if ((input.controlTotals ?? []).length > MAX_CONTROL_TOTALS)
    throw new ToolError(`Kontrolních součtů je nejvýš ${MAX_CONTROL_TOTALS}.`);
  const maxListed = input.maxListed ?? 50;
  if (!Number.isInteger(maxListed) || maxListed < 0 || maxListed > 500)
    throw new ToolError('maxListed musí být 0–500.');
  return maxListed;
}

/**
 * Produkt jen podle potvrzené identity: přesné ID, alias z mapy vstupu (vlastník ji potvrzuje
 * schválením návrhu, alias je ve zdrojovém odkazu snímku) nebo datovaný alias produktu, který
 * vlastník dřív schválil v `set_product`. Více různých kandidátů je nejednoznačnost.
 */
function resolveProduct(
  row: ImportRow,
  date: string,
  products: Map<string, KnownProduct>,
  inputAliases: Map<string, Set<string>>,
): { ok: true; product: KnownProduct } | ReturnType<typeof fail> {
  const candidates = new Set<string>();
  const explicitId = row.productId?.trim();
  if (explicitId) {
    if (!products.has(explicitId)) return fail('product_id_unknown');
    candidates.add(explicitId);
  }
  const alias = row.product?.trim();
  if (alias) {
    const key = aliasKey(alias);
    const fromAliases = new Set<string>(inputAliases.get(key) ?? []);
    for (const id of fromAliases) if (!products.has(id)) return fail('product_id_unknown');
    for (const p of products.values())
      for (const a of p.aliases)
        if (aliasKey(a.name) === key && a.from <= date && (!a.to || a.to >= date))
          fromAliases.add(p.id);
    if (!fromAliases.size && !explicitId) return fail('product_unknown');
    for (const id of fromAliases) candidates.add(id);
  }
  if (!explicitId && !alias) return fail('product_missing');
  if (candidates.size !== 1) return fail('product_ambiguous');
  return { ok: true, product: products.get([...candidates][0]!)! };
}

function normalizeRow(
  row: ImportRow,
  index: number,
  products: Map<string, KnownProduct>,
  inputAliases: Map<string, Set<string>>,
):
  { ok: true; row: Normalized } | { ok: false; reason: RejectReason; partial: Partial<RowReport> } {
  const source = sourceText(row.source);
  const alias = row.product?.trim() || null;
  const partial: Partial<RowReport> = { alias };
  const no = (reason: RejectReason) => ({ ok: false as const, reason, partial });
  const date = importDate(row.date);
  if (!date.ok) return no(date.reason);
  partial.date = date.date;
  const resolved = resolveProduct(row, date.date, products, inputAliases);
  if (!resolved.ok) return no(resolved.reason);
  const product = resolved.product;
  partial.productId = product.id;
  if (row.personId && row.personId !== product.personId) return no('person_mismatch');
  if (row.assetType) {
    if (!(ASSET_TYPES as readonly string[]).includes(row.assetType))
      return no('asset_type_invalid');
    if (row.assetType !== product.assetType) return no('asset_type_mismatch');
  }
  const parsed = parseCzechNumber(String(row.value ?? ''));
  if (!parsed.ok) return no(parsed.reason);
  const declared = currencyCode(row.currency);
  if (declared === false) return no('currency_invalid');
  if (declared && parsed.currency && declared !== parsed.currency) return no('currency_mismatch');
  const currency = declared || parsed.currency;
  if (!currency) return no('currency_missing');
  partial.currency = currency;
  if (parsed.negative) return no('value_negative');
  const value = toMinorUnits(parsed, currency);
  if (!value.ok) return no(value.reason);
  partial.valueMinor = value.value;
  const detail: Detail = { quantity: null, price: null, priceCurrency: null, unit: null };
  if (row.quantity != null && row.quantity.trim()) {
    const q = parseCzechNumber(row.quantity);
    const text = q.ok && !q.negative && !q.currency ? toDecimal(q) : null;
    if (text === null) return no('quantity_invalid');
    detail.quantity = text;
  }
  if (row.price != null && row.price.trim()) {
    const p = parseCzechNumber(row.price);
    const text = p.ok && !p.negative ? toDecimal(p) : null;
    if (!p.ok || text === null) return no('price_invalid');
    const declaredPrice = currencyCode(row.priceCurrency);
    if (declaredPrice === false) return no('currency_invalid');
    if (declaredPrice && p.currency && declaredPrice !== p.currency) return no('currency_mismatch');
    detail.price = text;
    detail.priceCurrency = declaredPrice || p.currency;
    if (!detail.priceCurrency) return no('price_currency_missing');
  }
  detail.unit = row.unit?.trim() || null;
  if ((detail.quantity !== null || detail.price !== null) && !detail.unit)
    return no('unit_missing');
  Object.assign(partial, detail);
  return {
    ok: true,
    row: {
      index,
      source,
      alias,
      productId: product.id,
      date: date.date,
      currency,
      valueMinor: value.value,
      ...detail,
    },
  };
}

function existingView(e: ExistingSnapshot) {
  return {
    valuationId: e.valuationId,
    pendingChangeSetId: e.changeSetId,
    origin: e.origin,
    sourceRef: e.sourceRef,
    sourceDate: e.sourceDate,
    state: e.state,
    valueMinor: e.valueMinor,
    quantity: e.quantity,
    price: e.price,
    priceCurrency: e.priceCurrency,
    unit: e.unit,
    chosen: e.chosen,
  };
}
const signature = (r: Normalized) =>
  JSON.stringify([r.valueMinor, r.quantity, r.price, r.priceCurrency, r.unit]);
/** Stejná hodnota; podrobnosti (množství, cena, jednotka) porovná jen ty, které řádek uvádí. */
const sameEvidence = (r: Normalized, e: ExistingSnapshot) =>
  e.state === 'valid' &&
  e.valueMinor === r.valueMinor &&
  (['quantity', 'price', 'priceCurrency', 'unit'] as const).every(
    (k) => r[k] === null || r[k] === e[k],
  );
const bucketKey = (productId: string, date: string, currency: string) =>
  JSON.stringify([productId, date, currency]);

export type Prepared = {
  maxListed: number;
  products: Map<string, KnownProduct>;
  reports: RowReport[];
  normalized: Normalized[];
};

export function prepareRows(input: HistoryImportInput, productList: KnownProduct[]): Prepared {
  const maxListed = checkInput(input);
  const products = new Map(productList.map((p) => [p.id, p]));
  const inputAliases = new Map<string, Set<string>>();
  for (const [name, id] of Object.entries(input.aliases ?? {})) {
    if (typeof id !== 'string' || !name.trim()) throw investmentError();
    const key = aliasKey(name);
    inputAliases.set(key, (inputAliases.get(key) ?? new Set()).add(id.trim()));
  }
  const reports: RowReport[] = [];
  const normalized: Normalized[] = [];
  input.rows.forEach((row, index) => {
    if (!row || typeof row !== 'object' || !row.source) throw investmentError();
    const result = normalizeRow(row, index, products, inputAliases);
    if (result.ok) normalized.push(result.row);
    else
      reports.push({
        index,
        source: sourceText(row.source),
        status: 'rejected',
        reason: result.reason,
        review: REVIEW.has(result.reason),
        ...result.partial,
      });
  });
  return { maxListed, products, reports, normalized };
}

export function bucketKeys(prepared: Prepared): [string, string, string][] {
  const keys = new Map<string, [string, string, string]>();
  for (const r of prepared.normalized)
    keys.set(bucketKey(r.productId, r.date, r.currency), [r.productId, r.date, r.currency]);
  return [...keys.values()];
}

/** Čistá klasifikace: porovná normalizované řádky mezi sebou a s evidencí téže rodiny. */
export function classifyRows(
  prepared: Prepared,
  existingRows: ExistingSnapshot[],
  controlTotals: ControlTotal[] = [],
) {
  const reports = [...prepared.reports];
  const existing = new Map<string, ExistingSnapshot[]>();
  for (const e of existingRows) {
    const key = bucketKey(e.productId, e.asOf, e.currency);
    existing.set(key, [...(existing.get(key) ?? []), e]);
  }
  const groups = new Map<string, Normalized[]>();
  for (const r of prepared.normalized) {
    const key = bucketKey(r.productId, r.date, r.currency);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const accepted: Normalized[] = [];
  const counted: Normalized[] = [];
  const view = (r: Normalized, status: Status, reason: string, extra: Partial<RowReport> = {}) =>
    reports.push({
      index: r.index,
      source: r.source,
      status,
      reason,
      alias: r.alias,
      productId: r.productId,
      date: r.date,
      currency: r.currency,
      valueMinor: r.valueMinor,
      quantity: r.quantity,
      unit: r.unit,
      price: r.price,
      priceCurrency: r.priceCurrency,
      ...extra,
    });
  for (const [key, rows] of groups) {
    const known = existing.get(key) ?? [];
    const knownView = known.slice(0, 3).map(existingView);
    const knownExtra = { existing: knownView, existingCount: known.length };
    if (new Set(rows.map(signature)).size > 1) {
      for (const r of rows)
        view(r, 'conflict', 'input_conflict', {
          otherRows: rows
            .filter((o) => o !== r)
            .slice(0, 3)
            .map((o) => ({
              index: o.index,
              source: o.source,
              valueMinor: o.valueMinor,
              quantity: o.quantity,
            })),
          otherRowCount: rows.length - 1,
          ...(known.length ? knownExtra : {}),
        });
      continue;
    }
    // Zástupce se volí podle zdroje, ne pořadí řádků: přeházený vstup dá stejný návrh.
    const ordered = [...rows].sort((a, b) =>
      a.source < b.source ? -1 : a.source > b.source ? 1 : a.index - b.index,
    );
    const representative = ordered[0]!;
    counted.push(representative);
    const match = known.find((e) => sameEvidence(representative, e));
    if (match) {
      for (const r of rows)
        view(
          r,
          'duplicate',
          match.changeSetId ? 'pending_same_value' : 'existing_same_value',
          knownExtra,
        );
    } else if (known.length) {
      counted.pop();
      const pendingOnly = known.every((e) => e.changeSetId);
      for (const r of rows)
        view(
          r,
          'conflict',
          pendingOnly
            ? 'pending_different_value'
            : known.some((e) => e.state === 'valid' && e.valueMinor === r.valueMinor)
              ? 'existing_detail_differs'
              : 'existing_different_value',
          knownExtra,
        );
    } else {
      accepted.push(representative);
      view(representative, 'accepted', 'new');
      for (const r of ordered.slice(1))
        view(r, 'duplicate', 'input_duplicate', { duplicateOf: representative.index });
    }
  }
  reports.sort((a, b) => a.index - b.index);

  const totals = new Map<string, bigint>();
  for (const r of counted) {
    const key = JSON.stringify([r.date, r.currency]);
    totals.set(key, (totals.get(key) ?? 0n) + BigInt(r.valueMinor));
  }
  const explain = (date: string, currency: string) =>
    reports
      .filter(
        (r) =>
          (r.status === 'conflict' || r.status === 'rejected') &&
          r.date === date &&
          (r.currency === currency || r.currency === undefined),
      )
      .map((r) => ({ index: r.index, status: r.status, reason: r.reason }));
  const controls = controlTotals.map((c) => {
    const date = importDate(c.date);
    const currency = currencyCode(c.currency);
    const parsed = parseCzechNumber(String(c.total ?? ''));
    const base = { date: c.date, currency: c.currency, source: c.source ?? null };
    if (!date.ok || !currency)
      return {
        ...base,
        status: 'invalid_control',
        reason: date.ok ? 'currency_invalid' : date.reason,
      };
    if (!parsed.ok || parsed.negative || (parsed.currency && parsed.currency !== currency))
      return {
        ...base,
        status: 'invalid_control',
        reason: parsed.ok ? 'value_unparseable' : parsed.reason,
      };
    const control = toMinorUnits(parsed, currency);
    if (!control.ok) return { ...base, status: 'invalid_control', reason: control.reason };
    const computed = totals.get(JSON.stringify([date.date, currency])) ?? 0n;
    const difference = BigInt(control.value) - computed;
    return {
      ...base,
      currency,
      status: difference === 0n ? 'match' : 'mismatch',
      controlMinor: control.value,
      computedMinor: Number(computed),
      differenceMinor: Number(difference),
      // Rozdíl se jen vysvětluje řádky ke kontrole, nikdy se nedorovnává.
      ...(difference === 0n
        ? {}
        : (() => {
            const rows = explain(date.date, currency);
            return { unexplainedRowCount: rows.length, unexplainedRows: rows.slice(0, 10) };
          })()),
    };
  });
  const limited = <T>(items: T[]) => ({
    count: items.length,
    items: items.slice(0, prepared.maxListed),
    truncated: items.length > prepared.maxListed,
  });
  const computed = [...totals.entries()]
    .map(([key, sum]) => {
      const [date, currency] = JSON.parse(key) as [string, string];
      return { date, currency, totalMinor: Number(sum) };
    })
    .sort((a, b) => (a.date + a.currency < b.date + b.currency ? -1 : 1));
  const byStatus = (status: Status) => reports.filter((r) => r.status === status);
  const list = (status: Status) => byStatus(status).slice(0, prepared.maxListed);
  const undated = reports.filter((r) => r.status === 'rejected' && !r.date);
  return {
    accepted,
    report: {
      summary: {
        rows: reports.length,
        accepted: byStatus('accepted').length,
        duplicate: byStatus('duplicate').length,
        conflict: byStatus('conflict').length,
        rejected: byStatus('rejected').length,
        needsReview: reports.filter((r) => r.review || r.status === 'conflict').length,
        newSnapshots: accepted.length,
      },
      accepted: list('accepted'),
      duplicate: list('duplicate'),
      conflict: list('conflict'),
      rejected: list('rejected'),
      listsTruncated: (['accepted', 'duplicate', 'conflict', 'rejected'] as const).some(
        (s) => byStatus(s).length > prepared.maxListed,
      ),
      computedTotals: limited(computed),
      // Shodné kontrolní součty jen počtem; vypisují se rozdíly a neplatné kontroly.
      controlTotals: {
        match: controls.filter((c) => c.status === 'match').length,
        mismatch: controls.filter((c) => c.status === 'mismatch').length,
        invalid: controls.filter((c) => c.status === 'invalid_control').length,
        ...limited(controls.filter((c) => c.status !== 'match')),
      },
      rowsWithoutExactDate: undated.length,
      totalsBasis:
        'Součet po datu a měně z přijatých a duplicitních hodnot, každý produkt/den/měna jednou. Konflikty a odmítnuté řádky se nezapočítají a rozdíl proti kontrolnímu součtu se nedorovnává.',
      valueChangeIsProfit: false,
      historyCoverageVerified: false,
    },
  };
}

export function classifyHistoryImport(
  input: HistoryImportInput,
  products: KnownProduct[],
  existing: ExistingSnapshot[],
) {
  return classifyRows(prepareRows(input, products), existing, input.controlTotals ?? []);
}

async function load(scope: TenantScope, input: HistoryImportInput) {
  const productRows = await scope
    .prepare(
      'SELECT id,asset_type,person_id,aliases FROM investment_products WHERE tenant_id=?1 ORDER BY id LIMIT 5001',
    )
    .all<Row>();
  if (productRows.results.length > 5000) throw investmentError();
  const products = productRows.results.map((p) => ({
    id: String(p.id),
    assetType: String(p.asset_type),
    personId: p.person_id === null ? null : String(p.person_id),
    aliases: (JSON.parse(String(p.aliases ?? '[]')) as KnownProduct['aliases']).filter(
      (a) => a && typeof a.name === 'string' && typeof a.from === 'string',
    ),
  }));
  const prepared = prepareRows(input, products);
  const keys = bucketKeys(prepared);
  const wanted = new Set(keys.map((k) => JSON.stringify(k)));
  const existing: ExistingSnapshot[] = [];
  if (keys.length) {
    const [stored, pending] = await scope.batch([
      scope.prepare(
        `SELECT v.id,v.product_id,v.as_of,v.currency,v.state,v.value,v.quantity,v.price,v.price_currency,v.unit,v.source,v.source_ref,v.source_date,v.selected FROM json_each(?2) j CROSS JOIN valuations v ON v.tenant_id=?1 AND v.product_id=json_extract(j.value,'$[0]') AND v.as_of=json_extract(j.value,'$[1]') AND v.currency=json_extract(j.value,'$[2]') ORDER BY v.id LIMIT ${MAX_EXISTING + 1}`,
        JSON.stringify(keys),
      ),
      scope.prepare(
        `SELECT c.id AS change_set_id,json_extract(j.value,'$.values.id') AS id,json_extract(j.value,'$.values.product_id') AS product_id,json_extract(j.value,'$.values.as_of') AS as_of,json_extract(j.value,'$.values.currency') AS currency,json_extract(j.value,'$.values.state') AS state,json_extract(j.value,'$.values.value') AS value,json_extract(j.value,'$.values.quantity') AS quantity,json_extract(j.value,'$.values.price') AS price,json_extract(j.value,'$.values.price_currency') AS price_currency,json_extract(j.value,'$.values.unit') AS unit,json_extract(j.value,'$.values.source') AS source,json_extract(j.value,'$.values.source_ref') AS source_ref,json_extract(j.value,'$.values.source_date') AS source_date FROM change_sets c, json_each(c.operations) j WHERE c.tenant_id=?1 AND c.status='proposed' AND json_extract(j.value,'$.entity')='valuations' AND json_extract(j.value,'$.action')='insert' AND json_extract(j.value,'$.values.product_id') IS NOT NULL ORDER BY c.id LIMIT ${MAX_EXISTING + 1}`,
      ),
    ]);
    const rows = [
      ...(stored!.results as Row[]).map((r): Row => ({ ...r, change_set_id: null })),
      ...(pending!.results as Row[]),
    ];
    if (stored!.results.length > MAX_EXISTING || pending!.results.length > MAX_EXISTING)
      throw new ToolError('Porovnání překračuje 50 000 existujících snímků; rozdělte import.');
    for (const r of rows) {
      const key = JSON.stringify([r.product_id, r.as_of, r.currency]);
      if (!wanted.has(key)) continue;
      existing.push({
        valuationId: String(r.id),
        changeSetId: r.change_set_id === null ? null : String(r.change_set_id),
        productId: String(r.product_id),
        asOf: String(r.as_of),
        currency: String(r.currency),
        state: String(r.state),
        valueMinor: r.value === null ? null : Number(r.value),
        quantity: (r.quantity as string | null) ?? null,
        price: (r.price as string | null) ?? null,
        priceCurrency: (r.price_currency as string | null) ?? null,
        unit: (r.unit as string | null) ?? null,
        origin: (r.source as string | null) ?? null,
        sourceRef: (r.source_ref as string | null) ?? null,
        sourceDate: (r.source_date as string | null) ?? null,
        chosen: Boolean(r.selected),
      });
    }
  }
  return classifyRows(prepared, existing, input.controlTotals ?? []);
}

/** Náhled importu historie: nic nezapisuje. Vlastník a člen s modulem investic, host ne. */
export async function previewHistoryImport(scope: TenantScope, input: HistoryImportInput) {
  scope.require('investments', 'read');
  if (scope.membership.role === 'guest') throw new TenantAccessError();
  return (await load(scope, input)).report;
}

function proposalView(
  tenantId: string,
  created: { changeSetId: string; snapshotCount: number }[],
  proposed: number,
  failed: number[],
  remaining: number,
) {
  return {
    createdSets: created.map((c) => ({
      ...c,
      previewUrl: `/t/${encodeURIComponent(tenantId)}/zmeny/${encodeURIComponent(c.changeSetId)}`,
    })),
    proposedSnapshots: proposed,
    rejectedByValidation: failed.length,
    rejectedRowIndexes: failed.slice(0, 100),
    remainingAccepted: remaining,
    note: created.length
      ? 'Návrhy nic nezapsaly. Každou sadu musí vlastník výslovně schválit (apply_changes nebo Ke schválení); zbývající řádky navrhne další volání.'
      : 'Nevznikla žádná sada: nic nového k zápisu.',
  };
}

/**
 * Přijaté řádky navrhne jako běžné neměnné sady `record_snapshot` (origin sheets, neověřeno)
 * po 20; zapíše je až výslovné schválení každé sady vlastníkem.
 */
export async function proposeHistoryImport(
  scope: TenantScope,
  userId: string,
  input: HistoryImportInput,
) {
  requireInvestmentOwner(scope);
  const maxSets = input.maxSets ?? 10;
  if (!Number.isInteger(maxSets) || maxSets < 1 || maxSets > 50)
    throw new ToolError('maxSets musí být 1–50.');
  const reason = input.reason?.trim() || 'Import historie investic z Google Sheets';
  if (reason.length > 500) throw new ToolError('Důvod má nejvýš 500 znaků.');
  const { accepted, report } = await load(scope, input);
  // Po vytvoření sad už odpověď nesmí selhat na limitu, jinak by klient neznal jejich ID.
  // Proto se před návrhem ověří nejhorší možná odpověď (maxSets sad s nejdelším ID).
  const worstCase = proposalView(
    scope.tenantId,
    Array.from({ length: maxSets }, () => ({
      changeSetId: 'x'.repeat(160),
      snapshotCount: SNAPSHOTS_PER_SET,
    })),
    Number.MAX_SAFE_INTEGER,
    Array.from({ length: 100 }, () => Number.MAX_SAFE_INTEGER),
    Number.MAX_SAFE_INTEGER,
  );
  if (!outputFits(clipOutput(maskAccounts({ ...report, proposal: worstCase }))))
    throw new ToolError(
      'Odpověď by překročila 256 KiB, proto žádná sada nevznikla. Snižte maxListed nebo rozdělte import.',
    );
  const operation = (r: Normalized) => ({
    kind: 'record_snapshot',
    productId: r.productId,
    asOf: r.date,
    currency: r.currency,
    valueMinor: r.valueMinor,
    state: 'valid',
    sourceRef: `Google Sheets: ${r.source}${r.alias ? ` (produkt podle aliasu „${r.alias}“)` : ''}`,
    sourceDate: r.date,
    origin: 'sheets',
    verification: 'unverified',
    quantity: r.quantity,
    price: r.price,
    priceCurrency: r.priceCurrency,
    unit: r.unit,
  });
  const { created, proposed, failed } = await proposeInBatches(accepted, maxSets, (items) =>
    proposeInvestment(scope, userId, { reason, operations: items.map(operation) }),
  );
  return {
    ...report,
    proposal: proposalView(
      scope.tenantId,
      created,
      proposed,
      failed.map((r) => r.index),
      Math.max(0, accepted.length - proposed - failed.length),
    ),
  };
}

// Neúspěšnou dávku dělí napůl (jako bulk.ts), ale nikdy nevytvoří víc než maxSets sad:
// na tom stojí i předběžná kontrola velikosti odpovědi.
export async function proposeInBatches<T>(
  items: T[],
  maxSets: number,
  propose: (batch: T[]) => Promise<string>,
) {
  const limit = maxSets * SNAPSHOTS_PER_SET;
  const created: { changeSetId: string; snapshotCount: number }[] = [];
  const failed: T[] = [];
  let proposed = 0;
  let attempts = 0;
  const maxAttempts = maxSets + 40;
  const canPropose = () => proposed < limit && attempts < maxAttempts && created.length < maxSets;
  const run = async (batch: T[]): Promise<void> => {
    const part = batch.slice(0, limit - proposed);
    if (!part.length || !canPropose()) return;
    attempts++;
    try {
      const id = await propose(part);
      created.push({ changeSetId: id, snapshotCount: part.length });
      proposed += part.length;
    } catch {
      if (part.length === 1) {
        failed.push(part[0]!);
        return;
      }
      const half = Math.ceil(part.length / 2);
      await run(part.slice(0, half));
      await run(part.slice(half));
    }
  };
  for (let i = 0; i < items.length && canPropose(); i += SNAPSHOTS_PER_SET)
    await run(items.slice(i, i + SNAPSHOTS_PER_SET));
  return { created, proposed, failed };
}
