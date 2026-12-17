import {
  byColumn,
  type Column,
  firstMatch,
  money,
  parseDate,
  StatementFormatError,
} from './common';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement, ParsedValuation } from './types';

const DATE = String.raw`(\d{1,2}\.\d{1,2}\.\d{4})`;
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const SECTION = /^Běžný účet v ([A-Z]{3})\b/;

/** Sloupce tabulky pozic podle záhlaví (tři řádky, hodnoty zarovnané vpravo pod popiskem). */
function positionColumns(header: Line[]): Column[] {
  // Starší výpisy (do roku 2025) mají místo „Ocenění“ sloupce „Tržní cena“.
  const value = header.some((l) => l.cells.some((c) => c.text.startsWith('Ocenění')))
    ? 'Ocenění'
    : 'Tržní cena';
  const priceCell = header[1]?.cells.find((c) => c.text === value);
  if (!priceCell) throw new StatementFormatError(`V záhlaví pozic chybí sloupec ${value}`);
  const at = (label: string, shift = 10) => {
    for (const line of header) {
      const cell = line.cells.find((c) => c.text.startsWith(label));
      if (cell) return cell.x - shift;
    }
    throw new StatementFormatError(`V záhlaví pozic chybí sloupec ${label}`);
  };
  return [
    { name: 'isin', from: 0 },
    { name: 'name', from: at('Název', 3) },
    { name: 'nominal', from: at('Nominal') },
    { name: 'units', from: at('Počet kusů') },
    { name: 'blocked', from: at('Blokovaný') },
    { name: 'average', from: at('Prům') },
    { name: 'price', from: priceCell.x - 10 },
    { name: 'value', from: at(value) },
    { name: 'unrealized', from: at('Nerealizovaný') },
    { name: 'realized', from: at('Realizovaný') },
  ].sort((a, b) => a.from - b.from);
}

/**
 * Patria Finance: stav evidenčního účtu vlastníka. Každý běžný účet (měna) dává vlastní snímek:
 * pozice ve sloupci „Ocenění celkem“ a peněžní zůstatek; nic se nepřepočítává. Vypořádané
 * transakce z druhé části výpisu se jako pohyby nečtou.
 */
export function parsePatria(lines: Line[]): ParsedStatement {
  const account = firstMatch(lines, /^Číslo evidenčního účtu\s*:\s*(\d+)/);
  if (!account) throw new StatementFormatError('Chybí číslo evidenčního účtu');
  const stateAt = lines.findIndex((l) => l.text.startsWith('STAV EVIDENČNÍHO ÚČTU'));
  const day = firstMatch(lines.slice(stateAt), new RegExp(`^Provozn. den\\s*:\\s*${DATE}`));
  if (stateAt < 0 || !day) {
    throw new StatementFormatError(
      'Výpis Patria bez stavu evidenčního účtu neumím přečíst; nahrajte stav evidenčního účtu',
    );
  }
  const asOf = parseDate(day[1]!);
  const period = firstMatch(lines, new RegExp(`^Rozhodn. obdob.\\s*:\\s*${DATE}\\s*-\\s*${DATE}`));

  const valuations: ParsedValuation[] = [];
  let current: ParsedValuation | null = null;
  let header: Line[] = [];
  let columns: Column[] | null = null;
  const stateEnd = lines.findIndex(
    (l, i) => i > stateAt && l.text.startsWith('VÝPIS Z EVIDENČNÍHO'),
  );
  const state = lines.slice(stateAt + 1, stateEnd < 0 ? undefined : stateEnd);
  for (const line of state) {
    const section = SECTION.exec(line.text);
    if (section) {
      current = { asOf, currency: section[1]!, value: 0, cash: null, costs: null, holdings: [] };
      header = [];
      columns = null;
      continue;
    }
    if (!current) continue;
    if (!columns && (line.text.startsWith('Blokovaný') || line.text.startsWith('ISIN'))) {
      header.push(line);
      if (header.length === 2) columns = positionColumns(header);
      continue;
    }
    const first = line.cells[0]?.text.trim() ?? '';
    const second = line.cells[1]?.text.trim() ?? '';
    if (first === current.currency && second === 'Zůstatek') {
      current.cash = money(line.cells.at(-1)?.text, `zůstatek ${current.currency}`);
    } else if (first === 'Celkem') {
      current.value = money(line.cells.at(-1)?.text, `celkem ${current.currency}`);
      valuations.push(current);
      current = null;
    } else if (ISIN.test(first)) {
      if (!columns) throw new StatementFormatError('Chybí záhlaví tabulky pozic');
      const row = byColumn(line, columns);
      const holding: ParsedHolding = {
        name: row.name ?? first,
        isin: first,
        units: row.units?.replace(/\s/g, '') ?? null,
        price: row.price?.replace(/\s|[A-Z]$/g, '') || null,
        priceDate: null,
        value: money(row.value, `ocenění ${first}`),
      };
      current.holdings.push(holding);
    }
  }
  if (current) throw new StatementFormatError(`Chybí součet účtu v ${current.currency}`);
  if (valuations.length === 0) throw new StatementFormatError('Ve výpisu Patria chybí běžné účty');

  return {
    bank: 'patria',
    official: true,
    accountNumber: `${account[1]}/PATRIA`,
    currency: valuations[0]!.currency,
    statementNo: null,
    periodFrom: period ? parseDate(period[1]!) : null,
    periodTo: asOf,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    valuations,
  };
}
