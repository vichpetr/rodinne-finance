import { moneyAfterCell, parseAccount, parseDate, StatementFormatError } from './common';
import type { Line } from './pdf';
import type { ParsedStatement } from './types';

function cellAfter(lines: Line[], label: string): string | null {
  for (const line of lines) {
    const i = line.cells.findIndex((c) => c.text.trim() === label);
    if (i >= 0) return line.cells[i + 1]?.text.trim() ?? null;
  }
  return null;
}

/** Banka CREDITAS: měsíční výpis běžného a spořicího účtu. */
export function parseCreditas(lines: Line[]): ParsedStatement {
  const accountNumber = parseAccount(cellAfter(lines, 'Číslo účtu:') ?? undefined);
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const period = /^(\d{1,2}\.\d{1,2}\.\d{4})\s*-\s*(\d{1,2}\.\d{1,2}\.\d{4})$/.exec(
    cellAfter(lines, 'Období výpisu:') ?? '',
  );
  const statementNo = cellAfter(lines, 'Číslo výpisu:')?.replace(/\s/g, '') ?? null;
  const empty = lines.some((l) => /nebyly zpracovány žádné transakce/.test(l.text));
  if (!empty) {
    throw new StatementFormatError('Výpis Creditas s pohyby zatím neumím přečíst');
  }
  return {
    bank: 'creditas',
    official: true,
    accountNumber,
    currency: cellAfter(lines, 'Měna:') ?? 'CZK',
    statementNo,
    periodFrom: period ? parseDate(period[1]!) : null,
    periodTo: period ? parseDate(period[2]!) : null,
    openingBalance: moneyAfterCell(cellAfter(lines, 'Počáteční zůstatek:')),
    closingBalance: moneyAfterCell(cellAfter(lines, 'Konečný zůstatek:')),
    transactions: [],
  };
}
