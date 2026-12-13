import type { Line } from './pdf';
import type { ParsedTransaction } from './types';

export class StatementFormatError extends Error {}

export function parseMoney(value: string): number | null {
  const t = value.replace(/CZK|Kč|EUR|USD|GBP/g, '').replace(/[\s\u00a0]/g, '');
  const m = /^([+-]?)(\d+)(?:[.,](\d{1,2}))?$/.exec(t);
  if (!m) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] ?? '0').padEnd(2, '0'));
  return m[1] === '-' ? -cents : cents;
}

export function money(value: string | undefined, what: string): number {
  const parsed = value === undefined ? null : parseMoney(value);
  if (parsed === null)
    throw new StatementFormatError(`Nečitelná částka (${what}): ${value ?? '–'}`);
  return parsed;
}

export function currencyOf(value: string): string | null {
  return /\b(CZK|EUR|USD|GBP)\b/.exec(value)?.[1] ?? (/Kč/.test(value) ? 'CZK' : null);
}

const DATE = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})$/;

export function isDate(value: string | undefined): boolean {
  return value !== undefined && DATE.test(value.trim());
}

export function parseDate(value: string): string {
  const m = DATE.exec(value.trim());
  if (!m) throw new StatementFormatError(`Nečitelné datum: ${value}`);
  return `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
}

export function dateOrNull(value: string | undefined): string | null {
  return value && isDate(value) ? parseDate(value) : null;
}

export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const ACCOUNT = /^(?:(\d{1,6})-)?(\d{2,10})\/(\d{4})$/;

/** Czech account "prefix-number/bank" without spaces and leading zeros, or null. */
export function parseAccount(value: string | undefined): string | null {
  if (!value) return null;
  const m = ACCOUNT.exec(value.replace(/\s/g, ''));
  if (!m) return null;
  const prefix = m[1] ? String(Number(m[1])) : '0';
  const number = String(Number(m[2]));
  return `${prefix === '0' ? '' : `${prefix}-`}${number}/${m[3]}`;
}

export function clean(value: string | null | undefined): string | null {
  const t = (value ?? '').replace(/\s+/g, ' ').trim();
  return t === '' ? null : t;
}

/** Symbol (VS/KS/SS) without leading zeros; zero or empty means no symbol. */
export function symbol(value: string | null | undefined): string | null {
  const t = (value ?? '').replace(/\s/g, '').replace(/^0+/, '');
  return /^\d+$/.test(t) ? t : null;
}

export function emptyTx(): ParsedTransaction {
  return {
    bookedAt: '',
    valueAt: null,
    amount: 0,
    currency: 'CZK',
    counterpartyAccount: null,
    counterpartyName: null,
    message: null,
    vs: null,
    ks: null,
    ss: null,
    kind: null,
    bankCategory: null,
    bankTxId: null,
  };
}

export interface Column {
  name: string;
  from: number;
}

/** Columns from header label positions; `shift` moves a column start left for right-aligned values. */
export function columnsFrom(
  header: Line,
  spec: { name: string; label: string; shift?: number }[],
): Column[] {
  return spec
    .map((s) => {
      const cell = header.cells.find((c) => c.text.startsWith(s.label));
      if (!cell) throw new StatementFormatError(`V záhlaví tabulky chybí sloupec ${s.label}`);
      return { name: s.name, from: cell.x - (s.shift ?? 3) };
    })
    .sort((a, b) => a.from - b.from);
}

/** Texts of a line by column; cells in one column are joined with `sep`. */
export function byColumn(line: Line, columns: Column[], sep = ' '): Record<string, string> {
  const out: Record<string, string> = {};
  for (const cell of line.cells) {
    let col: Column | undefined;
    for (const c of columns) if (cell.x >= c.from) col = c;
    if (!col) continue;
    out[col.name] = out[col.name] === undefined ? cell.text : out[col.name] + sep + cell.text;
  }
  return out;
}

export function textAfter(lines: Line[], label: RegExp): string | null {
  for (const line of lines) {
    const m = label.exec(line.text);
    if (m) return line.text.slice(m.index + m[0].length).trim();
  }
  return null;
}

export function firstMatch(lines: Line[], re: RegExp): RegExpExecArray | null {
  for (const line of lines) {
    const m = re.exec(line.text);
    if (m) return m;
  }
  return null;
}

const MONEY_PREFIX = /^[+-]?\s?\d{1,3}(?:[\s\u00a0]\d{3})*(?:[.,]\d{2})?(?:\s?(?:CZK|Kč|EUR|USD))?/;

/** Money value directly after a label, e.g. "Konečný zůstatek: 1 519,32 CZK". */
export function moneyAfter(lines: Line[], label: RegExp): number | null {
  const rest = textAfter(lines, label);
  if (rest === null) return null;
  const m = MONEY_PREFIX.exec(rest);
  return m ? parseMoney(m[0]) : null;
}

export function moneyAfterCell(value: string | null): number | null {
  return value === null ? null : parseMoney(value);
}

export interface TableOptions {
  /** Line that starts the table on a page (column header). */
  header: (line: Line) => boolean;
  /** Lines to ignore inside the table, e.g. repeated header rows. */
  skip?: (line: Line) => boolean;
  /** Line that ends the table on the page. */
  stop: (line: Line) => boolean;
  /** Lines below this y (page footer) are ignored. */
  footerY: number;
}

/** Table lines of all pages, in order, with the header line of each page. */
export function tableLines(lines: Line[], opts: TableOptions): { header: Line; lines: Line[] } {
  let header: Line | null = null;
  const out: Line[] = [];
  let page = 0;
  let inTable = false;
  for (const line of lines) {
    if (line.page !== page) {
      page = line.page;
      inTable = false;
    }
    if (opts.header(line)) {
      header ??= line;
      inTable = true;
      continue;
    }
    if (!inTable || line.y < opts.footerY) continue;
    if (opts.stop(line)) {
      inTable = false;
      continue;
    }
    if (opts.skip?.(line)) continue;
    out.push(line);
  }
  if (!header) throw new StatementFormatError('Ve výpisu chybí tabulka pohybů');
  return { header, lines: out };
}

/** Splits table lines into records, each starting at a line for which `start` holds. */
export function recordsByStart(lines: Line[], start: (line: Line) => boolean): Line[][] {
  const records: Line[][] = [];
  for (const line of lines) {
    if (start(line)) records.push([line]);
    else records[records.length - 1]?.push(line);
  }
  return records;
}

/** Splits table lines into records separated by a vertical gap larger than `gap`. */
export function recordsByGap(lines: Line[], gap: number): Line[][] {
  const records: Line[][] = [];
  let prev: Line | null = null;
  for (const line of lines) {
    if (!prev || prev.page !== line.page || prev.y - line.y > gap) records.push([line]);
    else records[records.length - 1]!.push(line);
    prev = line;
  }
  return records;
}

export function joinText(parts: (string | undefined)[], sep = ' '): string | null {
  return clean(parts.filter((p) => p !== undefined && p !== '').join(sep));
}
