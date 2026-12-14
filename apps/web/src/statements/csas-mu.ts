import { currencyOf, isDate, money, parseDate, StatementFormatError } from './common';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTrade } from './types';

const ORDER_START = /^\d{2}\.\d{2}\.\d{4} \d{2}:/;
const DATE_PREFIX = /^\d{2}\.\d{2}\.\d{4}/;
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const PERIOD = /Období:\s*(\d{2}\.\d{2}\.\d{4})\s*-\s*(\d{2}\.\d{2}\.\d{4})/;
/** Sloupce tabulky pokynů: datum a typ, produkt, počet kusů, objemy. */
const PRODUCT_X = 140;
const UNITS_X = 335;
const AMOUNT_X = 440;

const cells = (line: Line | undefined, from: number, to = Infinity) =>
  (line?.cells ?? []).filter((c) => c.x >= from && c.x < to).map((c) => c.text.trim());

/** Anglický zápis „1 234.56“. */
const amount = (value: string | undefined, what: string) =>
  money(value?.replace(/\s/g, '').replace('.', ','), what);

function isEnd(line: Line): boolean {
  return /^(Pokračování na další straně|Česká spořitelna, a\.s\.|Přehled obchodů$|VYSVĚTLIVKY$|Podání pokynu)/.test(
    line.text,
  );
}

/** Začátek pokynu: datum a čas podání, pod ním typ pokynu (datum provedení burzovního pokynu má také čas). */
function isStart(lines: Line[], i: number): boolean {
  const left = (l: Line | undefined) => cells(l, 0, PRODUCT_X)[0] ?? '';
  return ORDER_START.test(left(lines[i])) && !DATE_PREFIX.test(left(lines[i + 1]));
}

function orders(lines: Line[]): ParsedTrade[] {
  const out: ParsedTrade[] = [];
  for (let i = 0; i < lines.length; i++) {
    const first = lines[i]!;
    if (!isStart(lines, i)) continue;
    const record = [first];
    for (let j = i + 1; j < lines.length && !isEnd(lines[j]!) && !isStart(lines, j); j++) {
      record.push(lines[j]!);
    }
    const left = record.slice(1).map((l) => cells(l, 0, PRODUCT_X)[0]);
    const product = record.flatMap((l) => cells(l, PRODUCT_X, UNITS_X));
    const executed = left
      .slice(1)
      .map((t) => DATE_PREFIX.exec(t ?? '')?.[0])
      .find((t) => t !== undefined);
    const reference = left.find((t) => t !== undefined && /^\d[\d-]*$/.test(t) && !isDate(t));
    const currency = product.find((t) => /^[A-Z]{3}$/.test(t)) ?? 'CZK';
    out.push({
      date: parseDate(executed ?? cells(first, 0, PRODUCT_X)[0]!.slice(0, 10)),
      kind: left[0] ?? 'Pokyn',
      name: product[0] ?? null,
      isin: product.find((t) => ISIN.test(t)) ?? null,
      units: cells(first, UNITS_X, AMOUNT_X)[0]?.replace(/\s/g, '') ?? null,
      amount: amount(cells(first, AMOUNT_X)[0], `objem pokynu ${product[0] ?? ''}`),
      currency,
      reference: reference ?? null,
    });
  }
  return out;
}

/** Ceny za vedení majetkového účtu (správa): rozhodné datum, splatnost, služba, cena, stav. */
function fees(lines: Line[]): ParsedTrade[] {
  const start = lines.findIndex((l) => l.text.startsWith('SPRÁVA MAJETKOVÉHO ÚČTU'));
  if (start < 0) return [];
  const out: ParsedTrade[] = [];
  for (let i = start + 1; i < lines.length && !isEnd(lines[i]!); i++) {
    const line = lines[i]!;
    const [date, , service, price] = line.cells.map((c) => c.text.trim());
    if (!isDate(date) || !service || !price) continue;
    const next = lines[i + 1];
    out.push({
      date: parseDate(date!),
      kind: service,
      name:
        next?.cells.find((c) => c.x > 150 && !/^[A-Z]{3}$/.test(c.text.trim()))?.text.trim() ??
        null,
      isin: null,
      units: null,
      amount: amount(price, service),
      currency: next?.cells.map((c) => currencyOf(c.text)).find((c) => c !== null) ?? 'CZK',
      reference: line.cells[line.cells.length - 1]!.text.trim(),
    });
  }
  return out;
}

function summarize(trades: ParsedTrade[]): string {
  if (trades.length === 0) return 'Přehled obchodů bez pokynů';
  const byKind = new Map<string, { count: number; sums: Map<string, number> }>();
  for (const t of trades) {
    const entry = byKind.get(t.kind) ?? { count: 0, sums: new Map() };
    entry.count++;
    entry.sums.set(t.currency, (entry.sums.get(t.currency) ?? 0) + t.amount);
    byKind.set(t.kind, entry);
  }
  const parts = [...byKind].map(([kind, { count, sums }]) => {
    const total = [...sums].map(([cur, sum]) => `${(sum / 100).toFixed(2)} ${cur}`).join(', ');
    return `${kind} ${count}× (${total})`;
  });
  return `Přehled obchodů: ${parts.join('; ')}`;
}

/**
 * Česká spořitelna, výpis z majetkového účtu („Přehled obchodů“): provedené pokyny k fondům a ceny
 * za vedení investic. Hodnotu majetku ani peněžní zůstatek neobsahuje; nákupy se platí
 * z bankovního účtu, takže se pokyny neimportují jako pohyby, jen se vrátí k přehledu.
 */
export function parseCsasMu(lines: Line[]): ParsedStatement {
  const account = /Číslo majetkového účtu:\s*(\d+)/.exec(
    lines.find((l) => l.text.includes('Číslo majetkového účtu:'))?.text ?? '',
  );
  if (!account) throw new StatementFormatError('Chybí číslo majetkového účtu');
  const period = PERIOD.exec(lines.find((l) => PERIOD.test(l.text))?.text ?? '');
  const trades = [...orders(lines), ...fees(lines)];
  return {
    bank: 'csas',
    official: true,
    accountNumber: `${account[1]}/CSAS-MU`,
    currency: 'CZK',
    statementNo: null,
    periodFrom: period ? parseDate(period[1]!) : null,
    periodTo: period ? parseDate(period[2]!) : null,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    trades,
    summary: summarize(trades),
  };
}
