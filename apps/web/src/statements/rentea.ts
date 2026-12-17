import { firstMatch, money, parseDate, StatementFormatError } from './common';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement } from './types';

const DATE = String.raw`(\d{1,2}\.\d{1,2}\.\d{4})`;
const KC = /Kč\*?$/;

const moneyCells = (line: Line) => line.cells.filter((c) => KC.test(c.text.trim()));
const lastMoney = (line: Line | undefined, what: string) =>
  money(line ? moneyCells(line).at(-1)?.text.replace(/\*$/, '') : undefined, what);

/** Řádky tabulky od záhlaví po řádek „… celkem“ (nebo konec strany). */
function rowsAfter(lines: Line[], header: (l: Line) => boolean, end: RegExp): Line[] {
  const start = lines.findIndex(header);
  if (start < 0) return [];
  const out: Line[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.page !== lines[start]!.page || end.test(line.text)) break;
    out.push(line);
  }
  return out;
}

const fundCode = (line: Line) => /^[A-Z]{2,6}$/.exec(line.cells[0]?.text.trim() ?? '')?.[0];

/**
 * Rentea penzijní společnost: roční výpis z doplňkového penzijního spoření. Snímek je stav
 * osobního penzijního účtu ke konci období: účastnické fondy (majetkový podúčet) a peněžní
 * podúčet. Příspěvky účastníka a státu se jako pohyby nečtou.
 */
export function parseRentea(lines: Line[]): ParsedStatement {
  const contract = firstMatch(lines, /Číslo smlouvy:\s*(\d+)/);
  if (!contract) throw new StatementFormatError('Chybí číslo smlouvy');
  const period = firstMatch(lines, new RegExp(`^${DATE}\\s*-\\s*${DATE}$`));

  const state = firstMatch(lines, new RegExp(`^Ke dni ${DATE} je stav Vašeho účtu`));
  if (!state) throw new StatementFormatError('Výpis Rentea bez stavu účtu neumím přečíst');
  const asOf = parseDate(state[1]!);
  const value = lastMoney(
    lines.find((l) => l.text.startsWith('Ke dni ')),
    'stav účtu',
  );
  const total = lastMoney(
    lines.find((l) => l.text.startsWith('Osobní penzijní účet ') && moneyCells(l).length > 0),
    'osobní penzijní účet',
  );
  if (total !== value) throw new StatementFormatError('Stav účtu nesedí s osobním penzijním účtem');
  const cash = lastMoney(
    lines.find((l) => /^Peněžní podúčet celkem /.test(l.text)) ??
      lines.find((l) => /^Peněžní podúčet [\d-]/.test(l.text)),
    'peněžní podúčet',
  );

  const names = new Map<string, string>();
  const legend = lines.find((l) => /^[A-Z]{2,6} = /.test(l.text))?.text ?? '';
  for (const m of legend.matchAll(/([A-Z]{2,6}) = ([^;]+)/g)) names.set(m[1]!, m[2]!.trim());

  const units = new Map<string, { units: string; value: number }>();
  for (const line of rowsAfter(
    lines,
    (l) => l.text.includes('POČET PENZIJNÍCH JEDNOTEK'),
    /^PŘEHLED POHYBŮ/,
  )) {
    const code = fundCode(line);
    // Fond, jednotky na začátku, změna, na konci, pak hodnoty v Kč.
    if (code && line.cells.length >= 7) {
      units.set(code, {
        units: line.cells[3]!.text.replace(/\s/g, ''),
        value: lastMoney(line, `jednotky ${code}`),
      });
    }
  }

  const priceHeader = lines.find((l) => new RegExp(`^FONDY ${DATE} ${DATE}`).test(l.text));
  const priceDate = priceHeader?.text.match(new RegExp(DATE, 'g'))?.at(-1);
  const prices = new Map<string, string>();
  for (const line of rowsAfter(lines, (l) => l === priceHeader, /^PJ = /)) {
    const code = fundCode(line);
    const price = line.cells[3]?.text.trim();
    if (code && price && KC.test(price)) prices.set(code, price.replace(/\s|Kč/g, ''));
  }

  const holdings: ParsedHolding[] = [];
  for (const line of rowsAfter(
    lines,
    (l) => l.text.startsWith('STAV MAJETKOVÉHO PODÚČTU') && moneyCells(l).length === 0,
    /^Majetkový podúčet celkem/,
  )) {
    const code = fundCode(line);
    if (!code || moneyCells(line).length < 2) continue;
    const fundValue = lastMoney(line, `fond ${code}`);
    if (fundValue === 0) continue;
    const fundUnits = units.get(code);
    if (fundUnits && fundUnits.value !== fundValue) {
      throw new StatementFormatError(
        `Hodnota fondu ${code} nesedí s přehledem penzijních jednotek`,
      );
    }
    holdings.push({
      name: names.has(code) ? `${names.get(code)} (${code})` : code,
      isin: null,
      units: fundUnits?.units ?? null,
      price: prices.get(code) ?? null,
      priceDate: prices.has(code) && priceDate ? parseDate(priceDate) : null,
      value: fundValue,
    });
  }
  if (holdings.length === 0 && value !== cash) {
    throw new StatementFormatError('Ve výpisu Rentea chybí stav účastnických fondů');
  }

  // Úplata za správu a zhodnocení majetku fondu; „-“ znamená, že se za fond nic neúčtovalo.
  const fees = rowsAfter(lines, (l) => l.text.includes('ÚPLATA ZA SPRÁVU MAJETKU'), /^Údaje o /)
    .filter((l) => fundCode(l))
    .flatMap((l) => moneyCells(l).map((c) => money(c.text, 'úplata')));

  return {
    bank: 'rentea',
    official: true,
    accountNumber: `${contract[1]}/RENTEA`,
    currency: 'CZK',
    statementNo: null,
    periodFrom: period ? parseDate(period[1]!) : null,
    periodTo: asOf,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    valuations: [
      {
        asOf,
        currency: 'CZK',
        value,
        cash,
        costs: fees.length ? fees.reduce((s, f) => s + f, 0) : null,
        holdings,
      },
    ],
  };
}
