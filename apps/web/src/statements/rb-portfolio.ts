import {
  byColumn,
  columnsFrom,
  firstMatch,
  isDate,
  money,
  parseDate,
  StatementFormatError,
} from './common';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement, ParsedValuation } from './types';

const DATE = String.raw`(\d{1,2}\.\s?\d{1,2}\.\s?\d{4})`;
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const HOLDINGS_STATEMENT = 'Výpis z majetkového účtu vlastníka';
const PERFORMANCE = 'Výkonnost portfolia';
const TRANSACTIONS = 'Výpis transakcí';
/** Název, počty kusů a hodnoty jednoho fondu v custody reportu leží do 14 bodů nad i pod ISIN. */
const CUSTODY_ROW_SPAN = 14;
/** Řádky zalomeného názvu cenného papíru jsou hustěji než nadpisy skupin nad ním. */
const NAME_LINE_GAP = 10;
const NAME_X = 140;

/** Dokumenty RB Portfolio Management a custody report RB (majetkový účet / portfolio). */
export function isRbPortfolioDocument(lines: Line[]): boolean {
  return lines.some(
    (l) =>
      l.text === 'Portfolio Management' ||
      l.text.startsWith('VÝPIS Z MAJETKOVÉHO ÚČTU /') ||
      l.text.startsWith('PORTFOLIO POD SPRÁVOU'),
  );
}

/** Text první buňky na některém z řádků pod popiskem (hodnota bývá o řádek níž). */
function valueBelow(lines: Line[], label: string, pattern: RegExp): string | null {
  const at = lines.findIndex((l) => l.text.startsWith(label));
  if (at < 0) return null;
  for (const line of lines.slice(at + 1, at + 3)) {
    const cell = line.cells.find((c) => pattern.test(c.text.trim()));
    if (cell) return cell.text.trim();
  }
  return null;
}

/** Částka s tečkami jako oddělovači tisíců (starší custody reporty: „34.448,85 CZK“). */
const amount = (text: string | undefined, what: string) =>
  money(text?.replace(/\.(?=\d{3}(?:\D|$))/g, ''), what);

/**
 * Custody report RB (výpis z majetkového účtu / portfolio pod správou): stav k „Datum pozice“, účet
 * podle „Identifikace smlouvy“ (číslo smlouvy, ne číslo portfoliového účtu; účet v aplikaci ho má
 * v poli Číslo smlouvy). Hodnota fondu je objem v měně portfolia, nic se nepřepočítává.
 */
function parseRbCustody(lines: Line[]): ParsedStatement {
  const contract = valueBelow(lines, 'Identifikace smlouvy', /^\d+$/);
  if (!contract) throw new StatementFormatError('V custody reportu RB chybí identifikace smlouvy');
  const day = valueBelow(lines, 'Datum pozice', new RegExp(`^${DATE}$`));
  if (!day) throw new StatementFormatError('V custody reportu RB chybí datum pozice');
  const asOf = parseDate(day);
  const totalAt = lines.findIndex((l) => l.text.startsWith('Celkový objem portfolia v měně'));
  const totalCell = lines
    .slice(totalAt, totalAt + 3)
    .flatMap((l) => l.cells)
    .find((c) => /^[\d .,]+ [A-Z]{3}$/.test(c.text.trim()));
  if (totalAt < 0 || !totalCell) {
    throw new StatementFormatError('V custody reportu RB chybí celkový objem portfolia');
  }
  const currency = totalCell.text.trim().slice(-3);
  const value = amount(totalCell.text, 'celkový objem portfolia');

  const holdings: ParsedHolding[] = [];
  const table = lines.slice(0, totalAt);
  for (const line of table) {
    const isin = line.cells[0]?.text.trim() ?? '';
    if (!ISIN.test(isin)) continue;
    const last = line.cells.at(-1)?.text.trim() ?? '';
    if (!last.endsWith(` ${currency}`)) {
      throw new StatementFormatError(`Fond ${isin} nemá objem v měně portfolia`);
    }
    const nameEnd = line.cells.find((c) => /^[A-Z]{3}$/.test(c.text.trim()))?.x ?? Infinity;
    const near = table.filter(
      (l) => l.page === line.page && Math.abs(l.y - line.y) <= CUSTODY_ROW_SPAN,
    );
    const name = near
      .flatMap((l) => l.cells)
      .filter((c) => c.x > line.cells[0]!.x + 40 && c.x < nameEnd && !/^[\d.,\s]+$/.test(c.text))
      .map((c) => c.text.trim());
    const units = near
      .filter((l) => l.y > line.y)
      .flatMap((l) => l.cells)
      .find((c) => /^[\d.\s]+,\d+$/.test(c.text.trim()));
    const price = line.cells.find((c) => / [A-Z]{3}$/.test(c.text.trim()));
    holdings.push({
      name: name.join(' '),
      isin,
      units: units ? units.text.replace(/[\s.]/g, '') : null,
      price: price ? price.text.trim().slice(0, -4).replace(/[\s.]/g, '') : null,
      priceDate: null,
      value: amount(last, `objem ${isin}`),
    });
  }

  return {
    bank: 'rb',
    official: true,
    accountNumber: `${contract}/RBPM`,
    currency,
    statementNo: valueBelow(lines, 'Číslo výpisu', /^\d+$/),
    periodFrom: null,
    periodTo: asOf,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    valuations: [{ asOf, currency, value, cash: null, costs: null, holdings }],
  };
}

/**
 * Výkonnost portfolia RB: objem portfolia ke konci každého roku a ke konci období (řádek YTD) jako
 * snímky jen s celkovou hodnotou. Výkonnost v procentech se nečte, výnos počítá aplikace sama.
 */
function parseRbPerformance(lines: Line[], account: string): ParsedStatement {
  const currency = firstMatch(lines, /^Údaje v měně:\s*([A-Z]{3})$/)?.[1];
  if (!currency) throw new StatementFormatError('Chybí měna údajů výpisu');
  const period = firstMatch(
    lines,
    new RegExp(`^Výkonnost v období:\\s*od\\s*${DATE}\\s*do\\s*${DATE}$`),
  );
  if (!period) throw new StatementFormatError('Chybí období výkonnosti');
  const from = parseDate(period[1]!);
  const to = parseDate(period[2]!);
  const header = lines.find((l) => l.text.startsWith('Rok') && /Objem ke konci/.test(l.text));
  const valueX = header?.cells.find((c) => /Objem ke konci|Portfolio\/Composite/.test(c.text))?.x;
  if (!header || valueX === undefined) throw new StatementFormatError('Chybí tabulka výkonnosti');

  const valuations: ParsedValuation[] = [];
  for (const line of lines.slice(lines.indexOf(header) + 1)) {
    if (line.page !== header.page) break;
    const label = line.cells[0]?.text.trim() ?? '';
    const cell = line.cells.at(-1);
    if (!cell || cell.x < valueX - 20) continue;
    const year = /^\d{4}$/.test(label) ? label : null;
    if (!year && label !== 'YTD') continue;
    const asOf = year && year < to.slice(0, 4) ? `${year}-12-31` : year ? null : to;
    if (!asOf || asOf < from) continue;
    valuations.push({
      asOf,
      currency,
      value: money(cell.text, `objem ke konci ${year ?? 'období'}`),
      cash: null,
      costs: null,
      holdings: [],
    });
  }
  if (valuations.length === 0)
    throw new StatementFormatError('Ve výkonnosti chybí objem portfolia');

  return {
    bank: 'rb',
    official: true,
    accountNumber: account,
    currency,
    statementNo: null,
    periodFrom: from,
    periodTo: to,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    valuations,
  };
}

/**
 * Raiffeisenbank Portfolio Management: výpis z majetkového účtu vlastníka (stav k datu „Údaje ke
 * dni“, hodnoty v měně „Údaje v měně“), výkonnost portfolia (objemy ke konci let) a custody report.
 * Výpis transakcí se zatím neimportuje.
 */
export function parseRbPortfolio(lines: Line[]): ParsedStatement {
  if (lines.some((l) => l.text.startsWith('PORTFOLIO POD SPRÁVOU'))) return parseRbCustody(lines);
  const title = firstMatch(lines, /^Název výpisu:\s*(.+)$/)?.[1]?.trim();
  const account = firstMatch(lines, /^Číslo portfoliového účtu:\s*(\d+)$/);
  if (!account) throw new StatementFormatError('Chybí číslo portfoliového účtu');
  if (title === PERFORMANCE) return parseRbPerformance(lines, `${account[1]}/RBPM`);
  if (title === TRANSACTIONS) {
    const header = lines.findIndex((l) => l.text.startsWith('pořadí') && l.text.includes('ISIN'));
    const rows = lines.slice(header + 1).filter((l) => isDate(l.cells[1]?.text.split(' ')[0]));
    throw new StatementFormatError(
      header >= 0 && rows.length === 0
        ? 'Výpis transakcí RB Portfolio Management neobsahuje v tomto období žádnou transakci, není co nahrát'
        : 'Výpis transakcí RB Portfolio Management s transakcemi zatím neumím přečíst; stav portfolia nahrajte jako „Výpis z majetkového účtu vlastníka“ nebo custody report',
    );
  }
  if (title !== HOLDINGS_STATEMENT) {
    throw new StatementFormatError(
      `Tento typ dokumentu RB Portfolio Management (${title ?? 'neznámý'}) se neimportuje; nahrajte „${HOLDINGS_STATEMENT}“`,
    );
  }
  const currency = firstMatch(lines, /^Údaje v měně:\s*([A-Z]{3})$/)?.[1];
  if (!currency) throw new StatementFormatError('Chybí měna údajů výpisu');
  const day = firstMatch(lines, new RegExp(`^Údaje ke dni:\\s*${DATE}$`));
  if (!day) throw new StatementFormatError('Chybí datum, ke kterému výpis uvádí stav');
  const asOf = parseDate(day[1]!);

  const headerLine = lines.find((l) => l.text.startsWith('název CP') && l.text.includes('ISIN'));
  if (!headerLine) throw new StatementFormatError('Chybí tabulka cenných papírů');
  const columns = columnsFrom(headerLine, [
    { name: 'name', label: 'název CP' },
    { name: 'isin', label: 'ISIN', shift: 20 },
    { name: 'security_currency', label: 'měna CP' },
    { name: 'units', label: 'ks', shift: 40 },
    { name: 'purchase', label: 'nákupní cena/ks', shift: 30 },
    { name: 'price', label: 'tržní cena/ks', shift: 20 },
    { name: 'rest', label: 'AÚV/ks' },
  ]);

  const totalAt = lines.findIndex((l) => l.text.startsWith('Majetkový účet vlastníka celkem:'));
  if (totalAt < 0) throw new StatementFormatError('Chybí celková hodnota majetkového účtu');
  const value = money(lines[totalAt]!.cells.at(-1)?.text, 'majetkový účet celkem');

  const cashAt = lines.findIndex((l) => l.text.startsWith('Stav hotovostních účtů'));
  const cashEnd = lines.findIndex((l, i) => i > cashAt && l.text.startsWith('Reportované hodnoty'));
  if (cashAt >= 0 && cashEnd > cashAt + 1) {
    throw new StatementFormatError('Výpis RB s hotovostními účty zatím neumím přečíst');
  }

  const holdings: ParsedHolding[] = [];
  const table = lines.slice(lines.indexOf(headerLine) + 1, totalAt);
  for (const [i, line] of table.entries()) {
    const row = byColumn(line, columns);
    if (!ISIN.test(row.isin ?? '')) continue;
    const name = [row.name ?? ''];
    for (let j = i + 1; j < table.length; j++) {
      const next = table[j]!;
      if (table[j - 1]!.y - next.y > NAME_LINE_GAP || next.page !== line.page) break;
      if (next.cells.length !== 1 || next.cells[0]!.x >= NAME_X) break;
      name.push(next.cells[0]!.text);
    }
    // Hodnota je předposlední buňka, za ní podíl na portfoliu v %.
    const share = line.cells.at(-1)?.text ?? '';
    if (!/%$/.test(share)) throw new StatementFormatError(`Nečitelný řádek ${row.isin}`);
    holdings.push({
      name: name.join(' ').trim(),
      isin: row.isin!,
      units: row.units?.replace(/\s/g, '') ?? null,
      price: row.price?.replace(/\s/g, '') ?? null,
      priceDate: null,
      value: money(line.cells.at(-2)?.text, `tržní cena ${row.isin}`),
    });
  }

  return {
    bank: 'rb',
    official: true,
    accountNumber: `${account[1]}/RBPM`,
    currency,
    statementNo: null,
    periodFrom: null,
    periodTo: asOf,
    openingBalance: null,
    closingBalance: null,
    transactions: [],
    valuations: [{ asOf, currency, value, cash: null, costs: null, holdings }],
  };
}
