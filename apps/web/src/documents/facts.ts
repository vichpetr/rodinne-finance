import { calendarDate } from '../mcp/read-common';

export type PaymentKind = 'full' | 'partial' | 'summary' | 'refund';
export type FactsSource = 'isdoc' | 'spd' | 'ui' | 'mcp';

/** Údaje dokladu s doloženým původem; null = údaj chybí, issue říká proč. */
export type DocumentFacts = {
  source: FactsSource | null;
  ref: string | null;
  amount: number | null;
  currency: string | null;
  date: string | null;
  vs: string | null;
  kind: PaymentKind;
  issue: string | null;
  /** Položky z ISDOC; null = rozpis není nebo není úplný. */
  items?: DocumentItemInput[] | null;
};

export const NO_FACTS = (issue: string): DocumentFacts => ({
  source: null,
  ref: null,
  amount: null,
  currency: null,
  date: null,
  vs: null,
  kind: 'full',
  issue: issue.slice(0, 300),
});

/**
 * Variabilní symbol jako číslo bez úvodních nul. `undefined` = neplatný zápis (ne číslice nebo víc než
 * 10 číslic), null = chybí. Porovnává se jen celý symbol, nikdy podřetězec.
 */
export function normalizeVs(raw: string | null | undefined): string | null | undefined {
  if (raw === null || raw === undefined) return null;
  const value = raw.replace(/[\s\u00a0]/g, '');
  if (!value) return null;
  if (!/^\d{1,10}$/.test(value)) return undefined;
  const trimmed = value.replace(/^0+/, '');
  return trimmed || null;
}

/** Desetinné číslo s tečkou (nebo čárkou) na nejmenší jednotky měny se 2 desetinnými místy. */
export function decimalToMinor(raw: string, comma = false): number | null {
  const value = raw.trim().replace(/[\s\u00a0]/g, '');
  const pattern = comma ? /^(-?)(\d{1,13})(?:[.,](\d+))?$/ : /^(-?)(\d{1,13})(?:\.(\d+))?$/;
  const m = pattern.exec(value);
  if (!m) return null;
  const decimals = (m[3] ?? '').replace(/0+$/, '');
  if (decimals.length > 2) return null;
  const minor = Number(m[2]) * 100 + Number(decimals.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) return null;
  return m[1] === '-' ? -minor : minor;
}

const ISDOC_NS = 'http://isdoc.cz/namespace/2013';
const tag = (name: string) => `(?:[A-Za-z_][\\w.-]*:)?${name}`;

function block(xml: string, name: string): string | null {
  const m = new RegExp(`<${tag(name)}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag(name)}\\s*>`).exec(xml);
  return m ? m[1]! : null;
}
function text(xml: string, name: string): string | null {
  const inner = block(xml, name);
  if (inner === null || /</.test(inner)) return null;
  return inner.trim();
}
/** Atributy počátečních značek elementu, s uvozovkami i apostrofy. */
function startTags(xml: string, name: string): Map<string, string>[] {
  return [...xml.matchAll(new RegExp(`<${tag(name)}((?:\\s[^>]*)?)/?>`, 'g'))].map(
    (m) =>
      new Map(
        [...m[1]!.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((a) => [
          a[1]!.replace(/^[\w.-]+:/, ''),
          (a[2] ?? a[3] ?? '').trim(),
        ]),
      ),
  );
}
const count = (xml: string, name: string) =>
  (xml.match(new RegExp(`<${tag(name)}[\\s>/]`, 'g')) ?? []).length;

/** Rozpozná ISDOC (fakturu ve formátu XML) podle kořene a jmenného prostoru. */
export function isIsdoc(content: string): boolean {
  return new RegExp(
    `<${tag('Invoice')}\\s[^>]*xmlns(?::[\\w.-]+)?\\s*=\\s*(["'])\\s*${ISDOC_NS.replace(/[.]/g, '\\.')}\\s*\\1`,
  ).test(content.slice(0, 4096));
}

/**
 * Údaje k úhradě z ISDOC. Podporované typy: 1 faktura, 4 zálohová faktura; 2 (opravný doklad) je refundace.
 * Zálohy, odpočty a víc plateb jsou souhrnná/dílčí platba. Doklad v cizí měně se neodvozuje.
 */
export function parseIsdoc(xml: string, ref: string): DocumentFacts {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return NO_FACTS('ISDOC obsahuje nepovolenou deklaraci DTD.');
  const body = xml.replace(/<!--[\s\S]*?-->/g, '');
  if (!isIsdoc(body)) return NO_FACTS('Příloha není ISDOC faktura.');
  const type = text(body, 'DocumentType');
  const kind: PaymentKind | null =
    type === '1' || type === '4' ? 'full' : type === '2' ? 'refund' : null;
  if (!kind) return NO_FACTS(`Nepodporovaný typ dokladu ISDOC (${type ?? 'chybí'}).`);
  const date = text(body, 'IssueDate');
  const local = text(body, 'LocalCurrencyCode');
  const foreign = text(body, 'ForeignCurrencyCode');
  if (foreign && foreign !== local)
    return NO_FACTS('Doklad je v cizí měně; částku k úhradě nelze bezpečně odvodit.');
  const totals = block(body, 'LegalMonetaryTotal');
  const payable = totals !== null ? text(totals, 'PayableAmount') : null;
  const amount = payable !== null ? decimalToMinor(payable) : null;
  const deposits = totals !== null ? decimalToMinor(text(totals, 'PaidDepositsAmount') ?? '0') : 0;
  const claimed =
    totals !== null ? decimalToMinor(text(totals, 'AlreadyClaimedTaxInclusiveAmount') ?? '0') : 0;
  const payments = count(body, 'Payment');
  const means = block(body, 'PaymentMeans');
  const vsRaw = means !== null ? text(means, 'VariableSymbol') : null;
  const vs = normalizeVs(vsRaw);
  const issues: string[] = [];
  if (!date || !calendarDate(date)) issues.push('chybí datum vystavení');
  if (!local || !/^[A-Z]{3}$/.test(local)) issues.push('chybí měna');
  if (amount === null) issues.push('chybí částka k úhradě');
  else if (kind === 'full' && amount <= 0) issues.push('doklad nemá kladnou částku k úhradě');
  if (vs === undefined) issues.push('neplatný variabilní symbol');
  if (deposits === null || claimed === null) issues.push('neplatný údaj o zálohách');
  if (issues.length) return NO_FACTS(`ISDOC: ${issues.join(', ')}.`);
  const summary = (deposits ?? 0) > 0 || (claimed ?? 0) > 0;
  const partial =
    payments > 1 ||
    startTags(means ?? '', 'Payment').some((a) =>
      ['true', '1'].includes((a.get('partialPayment') ?? '').toLowerCase()),
    );
  return {
    source: 'isdoc',
    ref,
    items: parseIsdocItems(xml),
    amount: Math.abs(amount!),
    currency: local!,
    date: date!,
    vs: vs ?? null,
    kind:
      kind === 'refund' || amount! < 0
        ? 'refund'
        : summary
          ? 'summary'
          : partial
            ? 'partial'
            : 'full',
    issue: null,
  };
}

/**
 * Platební řetězec SPD (QR Platba) zapsaný jako text v PDF. Datum je DT (splatnost); bez něj údaje chybí.
 * Víc odlišných řetězců v jednom dokladu se nepovažuje za jednoznačné.
 */
export function parseSpd(content: string, ref = 'SPD v textu PDF'): DocumentFacts | null {
  const found = [...new Set(content.match(/SPD\*1\.0\*[^\s]+/g) ?? [])];
  if (!found.length) return null;
  if (found.length > 1) return NO_FACTS('Doklad obsahuje více různých platebních řetězců SPD.');
  const fields = new Map<string, string>();
  for (const part of found[0]!.split('*').slice(2)) {
    const at = part.indexOf(':');
    if (at > 0 && !fields.has(part.slice(0, at))) fields.set(part.slice(0, at), part.slice(at + 1));
  }
  const amount = fields.has('AM') ? decimalToMinor(fields.get('AM')!) : null;
  const currency = fields.get('CC') ?? null;
  const dt = fields.get('DT');
  const date =
    dt && /^\d{8}$/.test(dt) ? `${dt.slice(0, 4)}-${dt.slice(4, 6)}-${dt.slice(6)}` : null;
  const vs = normalizeVs(fields.get('X-VS'));
  const issues: string[] = [];
  if (amount === null || amount <= 0) issues.push('chybí částka');
  if (!currency || !/^[A-Z]{3}$/.test(currency)) issues.push('chybí měna');
  if (!date || !calendarDate(date)) issues.push('chybí datum splatnosti');
  if (vs === undefined) issues.push('neplatný variabilní symbol');
  if (issues.length) return NO_FACTS(`SPD: ${issues.join(', ')}.`);
  return {
    source: 'spd',
    ref,
    amount: amount!,
    currency: currency!,
    date: date!,
    vs: vs ?? null,
    kind: 'full',
    issue: null,
  };
}

export const complete = (f: DocumentFacts) =>
  f.amount !== null && f.currency !== null && f.date !== null && f.issue === null;

export type ItemKind = 'item' | 'discount' | 'tip' | 'delivery' | 'fee' | 'deposit';
/** Položka dokladu: částka včetně DPH v nejmenších jednotkách, sleva záporná; neznámé DPH je null. */
export type DocumentItemInput = {
  name: string;
  quantity: string | null;
  unit: string | null;
  total: number;
  vatRate: string | null;
  vatAmount: number | null;
  kind: ItemKind;
};
export const MAX_ITEMS = 400;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
/** Textový obsah elementu: předdefinované a číselné entity a CDATA; jiný obsah (vnořené značky) je null. */
function xmlText(inner: string): string | null {
  let out = '';
  const parts = inner.split(/<!\[CDATA\[([\s\S]*?)\]\]>/);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (i % 2) {
      out += part;
      continue;
    }
    if (/[<>]/.test(part)) return null;
    let bad = false;
    out += part.replace(/&([^;\s&]{1,10});/g, (_, ref: string) => {
      const code = /^#x[0-9a-f]{1,6}$/i.test(ref)
        ? parseInt(ref.slice(2), 16)
        : /^#\d{1,7}$/.test(ref)
          ? Number(ref.slice(1))
          : null;
      if (code !== null && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff))
        return String.fromCodePoint(code);
      if (Object.hasOwn(ENTITIES, ref)) return ENTITIES[ref]!;
      bad = true;
      return '';
    });
    if (bad || /&/.test(part.replace(/&([^;\s&]{1,10});/g, ''))) return null;
  }
  return out;
}

function decimalText(raw: string | null): string | null {
  if (raw === null) return null;
  const value = raw.trim();
  if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(value)) return null;
  return value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

/**
 * Řádky faktury ISDOC (InvoiceLine) jako položky. Vrací null, když chybí nebo když některý řádek nejde přečíst
 * celý (název, částka s DPH): neúplný rozpis by vypadal jako úplný. Cizí měna se neodvozuje (jako u součtů).
 */
export function parseIsdocItems(xml: string): DocumentItemInput[] | null {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) return null;
  const body = xml.replace(/<!--[\s\S]*?-->/g, '');
  if (!isIsdoc(body)) return null;
  const foreign = text(body, 'ForeignCurrencyCode');
  if (foreign && foreign !== text(body, 'LocalCurrencyCode')) return null;
  const lines = block(body, 'InvoiceLines');
  if (lines === null) return null;
  const found = [
    ...lines.matchAll(
      new RegExp(
        `<${tag('InvoiceLine')}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag('InvoiceLine')}\\s*>`,
        'g',
      ),
    ),
  ].map((m) => m[1]!);
  if (!found.length || found.length > MAX_ITEMS) return null;
  const items: DocumentItemInput[] = [];
  for (const line of found) {
    const item = block(line, 'Item');
    const description = item !== null ? block(item, 'Description') : null;
    const name = (description !== null ? xmlText(description) : null)
      ?.replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    const inclusive = text(line, 'LineExtensionAmountTaxInclusive');
    const total = inclusive !== null ? decimalToMinor(inclusive) : null;
    if (!name || total === null) return null;
    const tax = text(line, 'LineExtensionTaxAmount');
    const category = block(line, 'ClassifiedTaxCategory');
    const rate = category !== null ? decimalText(text(category, 'Percent')) : null;
    const percent = rate !== null && rate.length <= 6 && Number(rate) <= 100 ? rate : null;
    const unit = startTags(line, 'InvoicedQuantity')[0]?.get('unitCode') ?? null;
    items.push({
      name,
      quantity: decimalText(text(line, 'InvoicedQuantity')),
      unit: unit && unit.length <= 20 ? unit : null,
      total,
      vatRate: percent,
      vatAmount: tax !== null ? decimalToMinor(tax) : null,
      kind: total < 0 ? 'discount' : 'item',
    });
  }
  return items;
}
