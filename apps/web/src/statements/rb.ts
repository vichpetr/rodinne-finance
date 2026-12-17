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
  moneyAfter,
  parseAccount,
  parseDate,
  recordsByStart,
  StatementFormatError,
  symbol,
  tableLines,
} from './common';
import type { Line } from './pdf';
import { isRbPortfolioDocument, parseRbPortfolio } from './rb-portfolio';
import type { ParsedStatement, ParsedTransaction } from './types';

const DATE = '(\\d{1,2}\\.\\s*\\d{1,2}\\.\\s*\\d{4})';

export function parseRb(lines: Line[]): ParsedStatement {
  if (isRbPortfolioDocument(lines)) return parseRbPortfolio(lines);
  const account = firstMatch(lines, /^Číslo účtu:\s*([\d-]+\/\d{4})\s*([A-Z]{3})?/);
  const accountNumber = parseAccount(account?.[1]);
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const currency = account?.[2] ?? 'CZK';
  const period = firstMatch(lines, new RegExp(`za období:?\\s*${DATE}\\s*-\\s*${DATE}`));

  const table = tableLines(lines, {
    header: (l) => l.text.startsWith('Datum') && l.text.includes('Částka'),
    skip: (l) => /^(Valuta|Kód transakce) /.test(l.text),
    stop: (l) => /^(Přehled pohledávek|Zpráva pro klienta|Strana \d)/.test(l.text),
    footerY: 60,
  });
  const columns = columnsFrom(table.header, [
    { name: 'date', label: 'Datum' },
    { name: 'party', label: 'Kategorie transakce' },
    { name: 'text', label: 'Typ transakce' },
    { name: 'symbol', label: 'VS' },
    { name: 'fee', label: 'Poplatek', shift: 30 },
    { name: 'amount', label: 'Částka', shift: 40 },
  ]);

  const transactions: ParsedTransaction[] = [];
  const isStart = (l: Line) => isDate(byColumn(l, columns).date);
  const records = recordsByStart(table.lines, (l) => isStart(l));
  for (const record of mergeDateRows(records)) {
    const [first, second, third] = record.slice(0, 3).map((l) => byColumn(l, columns));
    const extra = record.slice(3).map((l) => l.text);

    const tx = emptyTx();
    tx.bookedAt = parseDate(first!.date!);
    tx.valueAt = second?.date && isDate(second.date) ? parseDate(second.date) : null;
    tx.amount = money(first!.amount, 'částka');
    tx.currency = currencyOf(first!.amount!) ?? currency;
    tx.bankCategory = clean(first!.party);
    tx.kind = clean(first!.text);
    tx.counterpartyAccount = parseAccount(second?.party);
    tx.counterpartyName = clean(third?.party);
    tx.bankTxId = clean(third?.date);
    tx.vs = symbol(first!.symbol);
    tx.ks = symbol(second?.symbol);
    tx.ss = symbol(third?.symbol);
    tx.message = joinText([second?.text, third?.text, ...extra]);
    transactions.push(tx);

    const fee = first!.fee ? money(first!.fee, 'poplatek') : 0;
    if (fee !== 0) {
      transactions.push({
        ...emptyTx(),
        bookedAt: tx.bookedAt,
        valueAt: tx.valueAt,
        amount: fee > 0 ? -fee : fee,
        currency: tx.currency,
        kind: 'Poplatek',
        message: joinText(['Poplatek k transakci', tx.bankTxId ?? undefined]),
        bankTxId: tx.bankTxId ? `${tx.bankTxId}-poplatek` : null,
      });
    }
  }

  return {
    bank: 'rb',
    official: true,
    accountNumber,
    currency,
    statementNo: clean(firstMatch(lines, /(?:Pořadové č\. výpisu:|poř\. č\.)\s*(\d+)/)?.[1]),
    periodFrom: period ? parseDate(period[1]!) : null,
    periodTo: period ? parseDate(period[2]!) : null,
    openingBalance: moneyAfter(lines, /^Počáteční zůstatek:/),
    closingBalance: moneyAfter(lines, /^Konečný zůstatek:/),
    transactions,
  };
}

/** Each record has two date rows (booking and value date); the second one must not start a record. */
function mergeDateRows(records: Line[][]): Line[][] {
  const out: Line[][] = [];
  for (const record of records) {
    const prev = out[out.length - 1];
    if (prev && prev.length === 1) prev.push(...record);
    else out.push(record);
  }
  return out;
}
