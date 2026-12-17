import {
  byColumn,
  clean,
  columnsFrom,
  currencyOf,
  emptyTx,
  firstMatch,
  isDate,
  joinText,
  money,
  parseAccount,
  parseDate,
  recordsByStart,
  StatementFormatError,
  tableLines,
} from './common';
import { isFioTradingStatement, parseFioTrading } from './fio-trading';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

/** Fio "Pohyby na účtu" printed from internet banking (not an official statement). */
export function parseFio(lines: Line[]): ParsedStatement {
  if (isFioTradingStatement(lines)) return parseFioTrading(lines);
  const accountNumber = parseAccount(firstMatch(lines, /Pohyby na účtu\s+([\d-]+\/\d{4})/)?.[1]);
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const period = firstMatch(lines, /Období:\s*(\d{2}\.\d{2}\.\d{4})\s*-\s*(\d{2}\.\d{2}\.\d{4})/);

  const balanceIdx = lines.findIndex((l) => l.text.startsWith('Stav k:'));
  let opening: number | null = null;
  let closing: number | null = null;
  let currency = 'CZK';
  if (balanceIdx >= 0 && lines[balanceIdx + 1]) {
    const head = lines[balanceIdx]!;
    const stavX = head.cells.filter((c) => c.text === 'Stav k:').map((c) => c.x);
    const sumsX = head.cells.find((c) => c.text.startsWith('Suma'))?.x ?? Infinity;
    const values = byColumn(lines[balanceIdx + 1]!, [
      { name: 'opening', from: (stavX[0] ?? 0) - 3 },
      { name: 'closing', from: (stavX[1] ?? Infinity) - 3 },
      { name: 'sums', from: sumsX - 3 },
    ]);
    currency = currencyOf(values.opening ?? '') ?? currency;
    opening = values.opening ? money(values.opening, 'počáteční stav') : null;
    closing = values.closing ? money(values.closing, 'konečný stav') : null;
  }

  const table = tableLines(lines, {
    header: (l) => l.text.startsWith('Akce') && l.text.includes('Protiúčet'),
    stop: () => false,
    footerY: 20,
  });
  const columns = columnsFrom(table.header, [
    { name: 'action', label: 'Akce' },
    { name: 'date', label: 'Datum' },
    { name: 'amount', label: 'Částka', shift: 15 },
    { name: 'currency', label: 'Protiúčet', shift: 30 },
    { name: 'party', label: 'Protiúčet' },
    { name: 'message', label: 'Zpráva pro příjemce' },
    { name: 'note', label: 'Poznámka' },
    { name: 'kind', label: 'Typ' },
  ]);

  const transactions: ParsedTransaction[] = [];
  for (const record of recordsByStart(table.lines, (l) => isDate(byColumn(l, columns).date))) {
    const rows = record.map((l) => byColumn(l, columns));
    const first = rows[0]!;
    const col = (name: string, sep = ' ') =>
      joinText(
        rows.map((r) => r[name]),
        sep,
      );
    const message = col('message');
    const note = col('note');

    const tx = emptyTx();
    tx.bookedAt = parseDate(first.date!);
    tx.amount = money(first.amount, 'částka');
    tx.currency = clean(first.currency) ?? currency;
    tx.counterpartyAccount = parseAccount(col('party', '') ?? undefined);
    tx.message = message && note && message !== note ? `${message} | ${note}` : (message ?? note);
    tx.kind = col('kind');
    transactions.push(tx);
  }

  return {
    bank: 'fio',
    official: false,
    accountNumber,
    currency,
    statementNo: null,
    periodFrom: period ? parseDate(period[1]!) : null,
    periodTo: period ? parseDate(period[2]!) : null,
    openingBalance: opening,
    closingBalance: closing,
    transactions,
  };
}
