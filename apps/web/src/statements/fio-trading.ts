import { firstMatch, money, parseAccount, parseDate, StatementFormatError } from './common';
import type { Line } from './pdf';
import type { ParsedStatement } from './types';

const DATE = String.raw`(\d{1,2}\.\d{1,2}\.\d{4})`;

export function isFioTradingStatement(lines: Line[]): boolean {
  return lines.some((l) => /^Typ účtu:\s*OÚ - Obchodní účet$/.test(l.text));
}

/**
 * Fio banka: výpis z obchodního účtu. Čte se jen peněžní účet (počáteční a konečný stav v jedné
 * měně) a jen výpis bez operací; obchody, vklady a výnosy ani stav investičních nástrojů zatím ne.
 */
export function parseFioTrading(lines: Line[]): ParsedStatement {
  const account = parseAccount(firstMatch(lines, /^Číslo účtu:\s*(\d[\d-]*\/2010)$/)?.[1]);
  if (!account) throw new StatementFormatError('Chybí číslo účtu');
  const period = firstMatch(lines, new RegExp(`^Výpis za období:\\s*${DATE}\\s*[–-]\\s*${DATE}$`));
  if (!period) throw new StatementFormatError('Chybí období výpisu');

  const end = lines.findIndex((l) => l.text === 'Vysvětlivky pojmů');
  const body = end < 0 ? lines : lines.slice(0, end);
  const operations = body.findIndex((l) => l.text === 'Výpis operací');
  if (operations < 0) throw new StatementFormatError('Chybí výpis operací');
  if (!/Nedošlo k žádným operacím/.test(body[operations + 1]?.text ?? '')) {
    throw new StatementFormatError('Výpis Fio obchodního účtu s operacemi zatím neumím přečíst');
  }
  if (body.some((l) => /^Stav (IN|investičních nástrojů)(\s|$)/.test(l.text))) {
    throw new StatementFormatError(
      'Výpis Fio obchodního účtu se stavem investičních nástrojů zatím neumím přečíst',
    );
  }

  const cashAt = body.findIndex((l) => l.text === 'Stav peněžních prostředků');
  const summaryAt = body.findIndex((l) => l.text === 'Souhrn za období');
  if (cashAt < 0 || summaryAt < cashAt) {
    throw new StatementFormatError('Chybí stav peněžních prostředků');
  }
  const rows = body
    .slice(cashAt + 1, summaryAt)
    .filter((l) => /^[A-Z]{3}$/.test(l.cells[0]?.text.trim() ?? ''));
  if (rows.length !== 1) {
    throw new StatementFormatError('Výpis Fio obchodního účtu ve více měnách zatím neumím přečíst');
  }
  const row = rows[0]!;
  const currency = row.cells[0]!.text.trim();

  return {
    bank: 'fio',
    official: true,
    accountNumber: account,
    currency,
    statementNo: firstMatch(lines, /^Spisová značka:\s*(\d+\/\d{4})$/)?.[1] ?? null,
    periodFrom: parseDate(period[1]!),
    periodTo: parseDate(period[2]!),
    openingBalance: money(row.cells[1]?.text, 'počáteční stav'),
    closingBalance: money(row.cells[2]?.text, 'konečný stav'),
    transactions: [],
    summary: 'Obchodní účet Fio: stav peněžních prostředků bez operací',
  };
}
