import {
  addDays,
  byColumn,
  clean,
  columnsFrom,
  emptyTx,
  firstMatch,
  isDate,
  joinText,
  money,
  moneyAfter,
  parseAccount,
  parseDate,
  recordsByStart,
  StatementFormatError,
  symbol,
  tableLines,
} from './common';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

export function parseMoneta(lines: Line[]): ParsedStatement {
  const accountNumber = parseAccount(
    firstMatch(lines, /Bankovní spojení:\s*([\d\s/-]+\d{4})/)?.[1],
  );
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const date = firstMatch(lines, /^Výpis ze dne:\s*(\d{2}\.\d{2}\.\d{4})/)?.[1];
  const previous = firstMatch(lines, /Předchozí výpis ze dne:\s*(\d{2}\.\d{2}\.\d{4})/)?.[1];
  const currency = firstMatch(lines, /Označení měny:\s*([A-Z]{3})/)?.[1] ?? 'CZK';

  const table = tableLines(lines, {
    header: (l) => l.text.startsWith('Datum') && l.text.includes('Kreditní obrat'),
    skip: (l) => /^(zpracování \/|Valuta)/.test(l.text),
    stop: (l) => /^(Celkový počet transakcí|výpis pokračuje)/.test(l.text),
    footerY: 70,
  });
  const columns = columnsFrom(table.header, [
    { name: 'date', label: 'Datum' },
    { name: 'party', label: 'Bankovní spojení' },
    { name: 'code', label: 'Kód transakce' },
    { name: 'symbol', label: 'VS', shift: 40 },
    { name: 'debit', label: 'Debetní obrat', shift: 10 },
    { name: 'credit', label: 'Kreditní obrat', shift: 10 },
  ]);

  const transactions: ParsedTransaction[] = [];
  for (const record of recordsByStart(table.lines, (l) => isDate(byColumn(l, columns).date))) {
    const rows = record.map((l) => byColumn(l, columns));
    const first = rows[0]!;
    const tx = emptyTx();
    tx.bookedAt = parseDate(first.date!);
    tx.valueAt = rows[1]?.code && isDate(rows[1].code) ? parseDate(rows[1].code) : null;
    if (first.debit) tx.amount = -Math.abs(money(first.debit, 'debet'));
    else tx.amount = money(first.credit, 'kredit');
    tx.currency = currency;
    tx.counterpartyAccount = parseAccount(first.party);
    tx.counterpartyName = clean(rows[1]?.party);
    tx.bankTxId = clean(first.code);
    tx.vs = symbol(first.symbol);
    tx.ks = symbol(rows[1]?.symbol);
    tx.ss = symbol(rows[2]?.symbol);
    tx.message = joinText(rows.slice(2).map((r) => r.party));
    transactions.push(tx);
  }

  return {
    bank: 'moneta',
    official: true,
    accountNumber,
    currency,
    statementNo: clean(firstMatch(lines, /Číslo výpisu:\s*(\S+)/)?.[1]),
    periodFrom: previous ? addDays(parseDate(previous), 1) : null,
    periodTo: date ? parseDate(date) : null,
    openingBalance: moneyAfter(lines, /Počáteční zůstatek:/),
    closingBalance: moneyAfter(lines, /Konečný zůstatek:/),
    transactions,
  };
}
