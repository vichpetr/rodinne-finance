import { clean, joinText, StatementFormatError } from './common';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement, ParsedTransaction } from './types';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const SYMBOLS: Record<string, string> = { USD: 'US\\$', EUR: '€', GBP: '£' };
const MONEY = String.raw`-?(?:US\$|€|£)[\d,]+(?:\.\d+)?`;
const ROW = /^(\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}:\d{2}:\d{2}) GMT ?(.*)$/;
const TYPES =
  /^(?:([A-Z][A-Z0-9.]*?) ?)?(Trade - [A-Za-z]+|Cash top-up|Cash withdrawal|Custody fee reversal|Custody fee|Dividend tax \(correction\)|Dividend tax|Dividend|Stock split|Transfer from .+? to Revolut Securities Europe UAB|[A-Z][a-z]+(?: [a-z]+)*)(.*)$/;

export function englishDate(day: string, month: string, year: string): string {
  const m = MONTHS.indexOf(month);
  if (m < 0) throw new StatementFormatError(`Nečitelné datum: ${day} ${month} ${year}`);
  return `${year}-${String(m + 1).padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/** Částka v anglickém zápisu: „US$1,341.62“, „-US$0.01“, „€0“. */
export function englishMoney(value: string): number | null {
  const m = /^(-?)(?:US\$|€|£)?([\d,]+)(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!m) return null;
  const cents = Number(m[2]!.replace(/,/g, '')) * 100 + Number((m[3] ?? '0').padEnd(2, '0'));
  return m[1] === '-' ? -cents : cents;
}

function amount(value: string | undefined, what: string): number {
  const n = value === undefined ? null : englishMoney(value);
  if (n === null) throw new StatementFormatError(`Nečitelná částka (${what}): ${value ?? '–'}`);
  return n;
}

function period(lines: Line[]): [string, string] {
  const m =
    /Period (\d{2}) ([A-Z][a-z]{2}) (\d{4}) - (\d{2}) ([A-Z][a-z]{2}) (\d{4})/.exec(
      lines.find((l) => /Period \d{2} /.test(l.text))?.text ?? '',
    ) ?? null;
  if (!m) throw new StatementFormatError('Chybí období výpisu');
  return [englishDate(m[1]!, m[2]!, m[3]!), englishDate(m[4]!, m[5]!, m[6]!)];
}

function accountNumber(lines: Line[]): string {
  const m = /Account number (\d+)\b/.exec(
    lines.find(
      (l) => /(^|\s)Account number \d/.test(l.text) && !/[A-Z]{3} Account number/.test(l.text),
    )?.text ?? '',
  );
  if (!m) throw new StatementFormatError('Chybí číslo investičního účtu');
  return m[1]!;
}

interface Section {
  currency: string;
  lines: Line[];
}

/** Oddíly výpisu po měnách: od „USD Account summary“ po další měnu. */
function sections(lines: Line[]): Section[] {
  const out: Section[] = [];
  for (const line of lines) {
    const m = /^([A-Z]{3}) Account summary$/.exec(line.text);
    if (m) out.push({ currency: m[1]!, lines: [] });
    else out.at(-1)?.lines.push(line);
  }
  return out;
}

function summaryRow(section: Section, label: RegExp): [number, number] {
  const line = section.lines.find((l) => label.test(l.text));
  const values = line?.text.match(new RegExp(MONEY, 'g')) ?? [];
  if (values.length < 2) throw new StatementFormatError(`Chybí souhrn účtu (${section.currency})`);
  return [amount(values[0], 'počáteční'), amount(values[1], 'konečný')];
}

function holdings(section: Section): ParsedHolding[] {
  const sym = SYMBOLS[section.currency] ?? section.currency;
  const row = new RegExp(
    `^(\\S+) (.+?) ([A-Z]{2}[A-Z0-9]{9}\\d) ([\\d.,]+) ${sym}([\\d,.]+) (${sym}[\\d,.]+) [\\d.]+%$`,
  );
  const out: ParsedHolding[] = [];
  let inTable = false;
  for (const line of section.lines) {
    if (/Portfolio breakdown$/.test(line.text)) inTable = true;
    else if (inTable && line.text.startsWith('Positions Value')) break;
    else if (inTable && !line.text.startsWith('Symbol')) {
      const m = row.exec(line.text);
      if (!m) throw new StatementFormatError(`Nečitelná pozice: ${line.text}`);
      out.push({
        name: m[2]!,
        isin: m[3]!,
        units: m[4]!,
        price: m[5]!,
        priceDate: null,
        value: amount(m[6], `pozice ${m[1]}`),
      });
    }
  }
  return out;
}

function movements(section: Section): ParsedTransaction[] {
  const out: ParsedTransaction[] = [];
  let inTable = false;
  for (const line of section.lines) {
    if (/ Transactions$/.test(line.text)) {
      inTable = true;
      continue;
    }
    if (!inTable) continue;
    if (line.text === 'Glossary') break;
    const row = ROW.exec(line.text);
    if (!row) continue;
    const parsed = TYPES.exec(row[5]!.trim());
    if (!parsed) throw new StatementFormatError(`Nečitelný pohyb: ${line.text}`);
    const [, symbol, type, rest] = parsed as unknown as [
      string,
      string | undefined,
      string,
      string,
    ];
    const moneys = rest.match(new RegExp(MONEY, 'g')) ?? [];
    const trade = type.startsWith('Trade');
    const side = trade ? /(Buy|Sell)/.exec(rest)?.[1] : undefined;
    if (trade && (!side || moneys.length < 4)) {
      throw new StatementFormatError(`Nečitelný obchod: ${line.text}`);
    }
    if (moneys.length < 3) throw new StatementFormatError(`Pohyb bez částky: ${line.text}`);
    const value = amount(moneys.at(-3), `pohyb ${row[1]} ${row[2]} ${row[3]}`);
    // Akciový split a převod akcií mezi společnostmi Revolutu peníze nehýbou. Převod hotovosti
    // při přechodu účtu na Revolut Securities Europe jen přenáší zůstatek starého účtu, jehož
    // odchod výpis neuvádí; započtený by zůstatek zdvojil.
    if (value === 0 || type.startsWith('Transfer from ')) continue;
    const fees = moneys.slice(-2).filter((m) => englishMoney(m) !== 0);
    const quantity = /^\s*(\d+(?:\.\d+)?)/.exec(rest)?.[1];
    out.push({
      bookedAt: englishDate(row[1]!, row[2]!, row[3]!),
      valueAt: null,
      amount: side === 'Buy' ? -Math.abs(value) : trade ? Math.abs(value) : value,
      currency: section.currency,
      counterpartyAccount: null,
      counterpartyName: null,
      message: joinText([
        symbol,
        side
          ? `${side === 'Buy' ? 'nákup' : 'prodej'} ${quantity ?? '?'} ks za ${moneys.at(-4)}`
          : undefined,
        fees.length > 0 ? `poplatky ${fees.join(' + ')}` : undefined,
      ]),
      vs: null,
      ks: null,
      ss: null,
      kind: clean(type),
      bankCategory: null,
      // Čas pohybu je na sekundy, takže odliší i stejné obchody téhož dne.
      bankTxId: `${row[3]}-${row[2]}-${row[1]}T${row[4]}:${symbol ?? ''}:${type}`,
    });
  }
  return out;
}

/**
 * Revolut Securities: výpis akciového účtu („Account Statement“) za celé období. Každá měna je
 * samostatná peněžní složka; bere se ta jediná, která má zůstatek nebo pohyby. Snímek tvoří
 * pozice a hotovost ke konci období, pohyby jsou peněžní pohyby (dobití, výběry, obchody,
 * dividendy, poplatky). Split ani převod akcií peníze nehýbou, proto se vynechávají.
 */
export function parseRevolutTrading(lines: Line[]): ParsedStatement {
  const number = accountNumber(lines);
  const [from, to] = period(lines);
  const used = sections(lines)
    .map((s) => ({ s, cash: summaryRow(s, /^Cash value\*? /), total: summaryRow(s, /^Total /) }))
    .map((x) => ({ ...x, tx: movements(x.s) }))
    .filter((x) => x.tx.length > 0 || x.total[0] !== 0 || x.total[1] !== 0);
  if (used.length === 0) throw new StatementFormatError('Výpis nemá žádnou měnu s pohyby');
  if (used.length > 1) {
    throw new StatementFormatError(
      `Výpis má pohyby ve více měnách (${used.map((u) => u.s.currency).join(', ')}), to zatím neumím`,
    );
  }
  const { s, cash, total, tx } = used[0]!;
  return {
    bank: 'revolut',
    official: true,
    accountNumber: `${number}-${s.currency}/REVOLUT`,
    currency: s.currency,
    statementNo: null,
    periodFrom: from,
    periodTo: to,
    openingBalance: cash[0],
    closingBalance: cash[1],
    transactions: tx,
    valuations: [
      {
        asOf: to,
        currency: s.currency,
        value: total[1],
        cash: cash[1],
        costs: null,
        holdings: holdings(s),
      },
    ],
  };
}

/** Výpis zisků a ztrát z prodejů: jen shrnutí k investičnímu účtu, bez pohybů a hodnot. */
export function parseRevolutPnl(lines: Line[]): ParsedStatement {
  const number = accountNumber(lines);
  const [from, to] = period(lines);
  const currency = /([A-Z]{3}) Profit and Loss Statement$/.exec(
    lines.find((l) => / Profit and Loss Statement$/.test(l.text))?.text ?? '',
  )?.[1];
  const pick = (label: string) =>
    lines
      .map((l) => new RegExp(`${label} (${MONEY})`).exec(l.text)?.[1])
      .find((v) => v !== undefined);
  const parts = [
    pick('Gross Proceeds') && `výnosy z prodejů ${pick('Gross Proceeds')}`,
    pick('Gross PnL') && `hrubý zisk ${pick('Gross PnL')}`,
    pick('Net other income') && `ostatní příjmy (dividendy) ${pick('Net other income')}`,
  ].filter((p): p is string => typeof p === 'string');
  return {
    bank: 'revolut',
    official: true,
    accountNumber: `${number}-${currency ?? 'USD'}/REVOLUT`,
    currency: currency ?? 'USD',
    statementNo: null,
    periodFrom: from,
    periodTo: to,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    summary: `Zisky a ztráty${parts.length > 0 ? `: ${parts.join(', ')}` : ''}`,
  };
}
