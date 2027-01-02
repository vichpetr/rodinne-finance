import {
  byColumn,
  clean,
  type Column,
  columnsFrom,
  currencyOf,
  emptyTx,
  isDate,
  joinText,
  money,
  moneyAfter,
  parseAccount,
  parseDate,
  StatementFormatError,
  symbol,
  tableLines,
  textAfter,
} from './common';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

const CODE = /^\d+$/;

/**
 * Pohyb má dva řádky s datem (zaúčtování a provedení), částku jen první z nich. Druhý se nepozná
 * podle kódu transakce, protože vedle něj může být pokračování zalomeného typu.
 */
function splitRecords(lines: Line[], columns: Column[]): Line[][] {
  const records: Line[][] = [];
  let dates = 0;
  for (const line of lines) {
    const row = byColumn(line, columns);
    const dated = isDate(row.date);
    const second = dates === 1 && row.amount === undefined;
    if (dated && !second && !CODE.test(row.code ?? '')) {
      records.push([line]);
      dates = 1;
    } else {
      records[records.length - 1]?.push(line);
      if (dated) dates++;
    }
  }
  return records;
}

export function parseAirBank(lines: Line[]): ParsedStatement {
  const accountNumber = parseAccount(textAfter(lines, /Číslo účtu:/)?.split(/\s{2,}|Název/)[0]);
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const account = accountNumber;
  const period = /(\d{1,2}\. ?\d{1,2}\. ?\d{4}) - (\d{1,2}\. ?\d{1,2}\. ?\d{4})/.exec(
    textAfter(lines, /Období výpisu:/) ?? '',
  );
  const currency = /Měna: ([A-Z]{3})/.exec(lines.map((l) => l.text).join('\n'))?.[1] ?? 'CZK';

  const isHeader = (l: Line) => l.text.includes('Provedení') && l.text.includes('Kód transakce');
  // Výpis bez pohybů (např. první měsíc účtu) tabulku vůbec nemá.
  if (
    !lines.some(isHeader) &&
    moneyAfter(lines, /Připsáno na účet:/) === 0 &&
    moneyAfter(lines, /Odepsáno z účtu:/) === 0
  )
    return statement([]);

  const table = tableLines(lines, {
    header: isHeader,
    skip: (l) => l.text.startsWith('Zaúčtování'),
    stop: (l) => /^(Pokračování na straně|Vklad na tomto účtu)/.test(l.text),
    footerY: 50,
  });
  const columns = columnsFrom(table.header, [
    { name: 'date', label: 'Provedení' },
    { name: 'code', label: 'Kód transakce' },
    { name: 'account', label: 'Číslo účtu' },
    { name: 'details', label: 'Detaily' },
    { name: 'amount', label: 'Částka', shift: 30 },
    { name: 'fee', label: 'Poplatky' },
  ]);
  const amountCurrency = currencyOf(table.header.text) ?? currency;

  const transactions: ParsedTransaction[] = [];
  for (const record of splitRecords(table.lines, columns)) {
    const rows = record.map((l) => byColumn(l, columns));
    const first = rows[0]!;
    const second = rows.slice(1).find((r) => isDate(r.date)) ?? {};
    // Dlouhý typ („Zaplacení dluhu z půjčených peněz“) se zalomí a kód je až pod ním.
    const codeRow = rows.findIndex((r) => CODE.test(r.code ?? ''));
    const kind = rows.slice(0, codeRow < 0 ? undefined : codeRow).map((r) => r.code);
    const details = rows.map((r) => r.details).filter((d): d is string => d !== undefined);
    const symbols = details.join(' ');
    const message = details.filter((d) => !/^(VS|KS|SS)\d/.test(d));

    const tx = emptyTx();
    tx.bookedAt = parseDate(first.date!);
    tx.valueAt = second.date ? parseDate(second.date) : null;
    tx.amount = money(first.amount, `částka, ${first.date} ${first.code ?? ''}`.trim());
    tx.currency = amountCurrency;
    tx.kind = joinText(kind);
    tx.counterpartyName = clean(first.account);
    tx.counterpartyAccount = parseAccount(second.account);
    tx.bankTxId = clean(rows[codeRow]?.code);
    tx.vs = symbol(/VS(\d+)/.exec(symbols)?.[1]);
    tx.ks = symbol(/KS(\d+)/.exec(symbols)?.[1]);
    tx.ss = symbol(/SS(\d+)/.exec(symbols)?.[1]);
    tx.message = joinText(message);
    transactions.push(tx);

    const fee = first.fee ? money(first.fee, 'poplatek') : 0;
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

  return statement(transactions);

  function statement(transactions: ParsedTransaction[]): ParsedStatement {
    return {
      bank: 'airbank',
      official: true,
      accountNumber: account,
      currency,
      statementNo: clean(textAfter(lines, /Číslo výpisu:/)),
      periodFrom: period ? parseDate(period[1]!) : null,
      periodTo: period ? parseDate(period[2]!) : null,
      openingBalance: moneyAfter(lines, /Počáteční zůstatek:/),
      closingBalance: moneyAfter(lines, /Konečný zůstatek:/),
      transactions,
    };
  }
}
