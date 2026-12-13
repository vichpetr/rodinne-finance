import {
  clean,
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
  symbol,
  tableLines,
} from './common';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

const LABELS: Record<string, keyof ParsedTransaction | 'note'> = {
  'Zpráva pro příjemce': 'message',
  'Zpráva pro mě': 'note',
  Poznámka: 'note',
  'Variabilní symbol': 'vs',
  'Konstantní symbol': 'ks',
  'Specifický symbol': 'ss',
  'ID platby': 'bankTxId',
  Kategorie: 'bankCategory',
};

/** KB "Přehled plateb" printed from internet banking (no balances). */
export function parseKb(lines: Line[]): ParsedStatement {
  const accountNumber = parseAccount(firstMatch(lines, /^Číslo účtu\s+([\d-]+\/\d{4})/)?.[1]);
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const to = firstMatch(lines, /Do:\s*(\d{1,2}\.\s*\d{1,2}\.\s*\d{4})/)?.[1];
  const from = firstMatch(lines, /Od:\s*(\d{1,2}\.\s*\d{1,2}\.\s*\d{4})/)?.[1];

  const table = tableLines(lines, {
    header: (l) => l.text === 'Transakce' || l.text === 'Přehled plateb',
    stop: (l) => /^(Datum a čas stažení|Nejedná se o výpis)/.test(l.text),
    footerY: 55,
  });
  const dateX = 80;
  const labelX = 240;
  const valueX = 340;
  const amountX = 440;

  const transactions: ParsedTransaction[] = [];
  for (const record of recordsByStart(
    table.lines,
    (l) => l.cells[0]!.x < dateX && isDate(l.cells[0]!.text),
  )) {
    const tx = emptyTx();
    const left: string[] = [];
    const fields: Record<string, string[]> = {};
    let label: string | null = null;
    for (const line of record) {
      for (const cell of line.cells) {
        if (cell.x < dateX) {
          if (isDate(cell.text)) tx.bookedAt = parseDate(cell.text);
        } else if (cell.x < labelX) left.push(cell.text);
        else if (cell.x < valueX) {
          label = cell.text;
          fields[label] ??= [];
        } else if (cell.x < amountX) {
          if (label) fields[label]!.push(cell.text);
        } else {
          tx.amount = money(cell.text, 'částka');
          tx.currency = currencyOf(cell.text) ?? 'CZK';
        }
      }
    }
    tx.kind = clean(left[0]);
    for (const text of left.slice(1)) {
      const account = parseAccount(text);
      if (account) tx.counterpartyAccount = account;
      else tx.counterpartyName = joinText([tx.counterpartyName ?? undefined, text]);
    }
    const notes: string[] = [];
    for (const [name, values] of Object.entries(fields)) {
      const target = LABELS[name];
      const value = target === 'bankTxId' ? values.join('') : joinText(values);
      if (!value) continue;
      if (target === 'vs' || target === 'ks' || target === 'ss') tx[target] = symbol(value);
      else if (target === 'message' || target === 'bankTxId' || target === 'bankCategory')
        tx[target] = value;
      else notes.push(target === 'note' ? value : `${name}: ${value}`);
    }
    if (notes.length) tx.message = joinText([tx.message ?? undefined, ...notes], ' | ');
    transactions.push(tx);
  }

  return {
    bank: 'kb',
    official: false,
    accountNumber,
    currency: transactions[0]?.currency ?? 'CZK',
    statementNo: null,
    periodFrom: from ? parseDate(from) : null,
    periodTo: to ? parseDate(to) : null,
    openingBalance: null,
    closingBalance: null,
    transactions,
  };
}
