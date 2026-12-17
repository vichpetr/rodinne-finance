import {
  byColumn,
  columnsFrom,
  firstMatch,
  money,
  parseDate,
  StatementFormatError,
} from './common';
import type { Line } from './pdf';
import type { ParsedHolding, ParsedStatement } from './types';

const DATE = String.raw`(\d{1,2}\.\d{1,2}\.\d{4})`;
const ISIN = /^[A-Z]{2}[A-Z0-9]{9}\d$/;
const HOLDINGS_STATEMENT = 'Výpis z majetkového účtu vlastníka';
/** Řádky zalomeného názvu cenného papíru jsou hustěji než nadpisy skupin nad ním. */
const NAME_LINE_GAP = 10;
const NAME_X = 140;

/** Dokumenty RB Portfolio Management a custody report RB (majetkový účet / portfolio). */
export function isRbPortfolioDocument(lines: Line[]): boolean {
  return lines.some(
    (l) =>
      l.text === 'Portfolio Management' ||
      l.text.startsWith('VÝPIS Z MAJETKOVÉHO ÚČTU / PORTFOLIO'),
  );
}

/**
 * Raiffeisenbank Portfolio Management: výpis z majetkového účtu vlastníka (stav k datu „Údaje ke
 * dni“, hodnoty v měně „Údaje v měně“). Ostatní dokumenty (výkonnost, transakce, custody report
 * s jiným identifikátorem smlouvy) se neimportují.
 */
export function parseRbPortfolio(lines: Line[]): ParsedStatement {
  const title = firstMatch(lines, /^Název výpisu:\s*(.+)$/)?.[1]?.trim();
  if (title !== HOLDINGS_STATEMENT) {
    throw new StatementFormatError(
      `Tento typ dokumentu RB Portfolio Management (${title ?? 'custody report'}) se neimportuje; nahrajte „${HOLDINGS_STATEMENT}“`,
    );
  }
  const account = firstMatch(lines, /^Číslo portfoliového účtu:\s*(\d+)$/);
  if (!account) throw new StatementFormatError('Chybí číslo portfoliového účtu');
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
