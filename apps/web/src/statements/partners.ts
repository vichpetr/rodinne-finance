import {
  byColumn,
  columnsFrom,
  currencyOf,
  emptyTx,
  firstMatch,
  isDate,
  joinText,
  money,
  moneyAfter,
  parseAccount,
  parseDate,
  recordsByGap,
  StatementFormatError,
  tableLines,
} from './common';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

const DATE = '(\\d{1,2}\\.\\s*\\d{1,2}\\.\\s*\\d{4})';
const TX_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parsePartners(lines: Line[]): ParsedStatement {
  const accountNumber = parseAccount(firstMatch(lines, /Číslo účtu:\s*([\d-]+\/\d{4})/)?.[1]);
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const from = firstMatch(lines, new RegExp(`Od data:\\s*${DATE}`))?.[1];
  const to = firstMatch(lines, new RegExp(`Do data:\\s*${DATE}`))?.[1];
  const currency = firstMatch(lines, /Měna:\s*([A-Z]{3})/)?.[1] ?? 'CZK';

  const table = tableLines(lines, {
    header: (l) => l.text.startsWith('Provedení') && l.text.includes('Částka'),
    skip: (l) => /^(Typ|Zaúčtování Číslo účtu)/.test(l.text),
    stop: (l) => /^Vaše peníze jsou chráněny/.test(l.text),
    footerY: 75,
  });
  const columns = columnsFrom(table.header, [
    { name: 'date', label: 'Provedení' },
    { name: 'mid', label: 'ID transakce' },
    { name: 'details', label: 'Detaily' },
    { name: 'amount', label: 'Částka', shift: 50 },
  ]);

  const transactions: ParsedTransaction[] = [];
  for (const record of recordsByGap(table.lines, 10)) {
    const rows = record.map((l) => byColumn(l, columns));
    const dates = rows.map((r) => r.date).filter((d): d is string => isDate(d));
    const mid = rows.map((r) => r.mid).filter((m): m is string => m !== undefined);
    const details = rows.map((r) => r.details).filter((d): d is string => d !== undefined);
    const amount = rows.map((r) => r.amount).find((a) => a !== undefined);
    if (dates.length === 0) throw new StatementFormatError('Pohyb bez data zaúčtování');

    const tx = emptyTx();
    tx.bookedAt = parseDate(dates[0]!);
    tx.valueAt = dates[1] ? parseDate(dates[1]) : null;
    tx.amount = money(amount, 'částka');
    tx.currency = currencyOf(amount ?? '') ?? currency;
    for (const text of mid) {
      if (TX_ID.test(text)) tx.bankTxId = text;
      else if (parseAccount(text)) tx.counterpartyAccount = parseAccount(text);
      else if (!tx.kind) tx.kind = text;
      else tx.message = joinText([tx.message ?? undefined, text]);
    }
    tx.counterpartyName = details[0] ?? null;
    tx.message = joinText([tx.message ?? undefined, ...details.slice(1)]);
    transactions.push(tx);
  }

  return {
    bank: 'partners',
    official: true,
    accountNumber,
    currency,
    statementNo: null,
    periodFrom: from ? parseDate(from) : null,
    periodTo: to ? parseDate(to) : null,
    openingBalance: moneyAfter(lines, /Počáteční zůstatek:/),
    closingBalance: moneyAfter(lines, /Konečný zůstatek:/),
    transactions,
  };
}
