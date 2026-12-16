import {
  clean,
  currencyOf,
  emptyTx,
  firstMatch,
  isDate,
  joinText,
  moneyAfter,
  parseAccount,
  parseDate,
  parseMoney,
  StatementFormatError,
  symbol,
} from './common';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

/** Sloupce exportu: datum, detail (protistrana, účet, druh, zpráva), symboly, částka. */
const DETAIL_X = 100;
const SYMBOL_X = 290;
const AMOUNT_X = 440;
const FOOTER_Y = 60;
const AMOUNT = /^[+-]?\d{1,3}(?:[\s\u00a0]\d{3})*,\d{2}\s?(?:Kč|CZK|EUR|USD|GBP)$/;

export function isCsasExport(lines: Line[]): boolean {
  return lines.some((l) => l.cells.some((c) => /^GEVO\d+_\d+$/.test(c.text)));
}

const amountCell = (line: Line) =>
  line.cells.find((c) => c.x >= AMOUNT_X && AMOUNT.test(c.text))?.text;
const dateCell = (line: Line) => line.cells.find((c) => c.x < DETAIL_X && isDate(c.text))?.text;

/**
 * Export transakční historie z Georgu: jen zaúčtované pohyby, nejnovější nahoře, po měsících.
 * Nejde o bankovní výpis, zůstatky jsou jen u kratších období.
 */
export function parseCsasExport(lines: Line[]): ParsedStatement {
  const accountNumber = parseAccount(firstMatch(lines, /Číslo účtu:\s*([\d\s/-]+)/)?.[1]);
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const from = firstMatch(lines, /\bOd:\s*(\d{2}\.\d{2}\.\d{4})/)?.[1];
  const to = firstMatch(lines, /\bDo:\s*(\d{2}\.\d{2}\.\d{4})/)?.[1];

  const records: Line[][] = [];
  for (const line of lines) {
    if (line.y < FOOTER_Y) continue;
    if (dateCell(line) && amountCell(line)) records.push([line]);
    else records[records.length - 1]?.push(line);
  }

  let currency: string | null = null;
  const transactions: ParsedTransaction[] = [];
  for (const record of records) {
    const first = record[0]!;
    const amountText = amountCell(first)!;
    const amount = parseMoney(amountText);
    if (amount === null) throw new StatementFormatError(`Nečitelná částka (částka): ${amountText}`);
    if (amount === 0) continue;
    currency ??= currencyOf(amountText);

    const detail: string[] = [];
    const symbols: string[] = [];
    // Záznam končí před nadpisem dalšího měsíce nebo patičkou, ty mají jen levý sloupec.
    for (const line of record) {
      for (const c of line.cells) {
        if (c.x >= SYMBOL_X && c.x < AMOUNT_X) symbols.push(c.text);
        else if (c.x >= DETAIL_X && c.x < SYMBOL_X) detail.push(c.text);
      }
    }

    const tx = emptyTx();
    tx.bookedAt = parseDate(dateCell(first)!);
    tx.amount = amount;
    tx.currency = currencyOf(amountText) ?? 'CZK';
    const rest: string[] = [];
    for (const [i, text] of detail.entries()) {
      const id = /^ID transakce:\s*(\S+)/.exec(text);
      if (id) tx.bankTxId = id[1]!;
      else if (!tx.counterpartyAccount && parseAccount(text))
        tx.counterpartyAccount = parseAccount(text);
      else if (i === 0) tx.counterpartyName = text === 'XNA' ? null : clean(text);
      else if (/^\d{6}X+\d{4}$/.test(text)) continue;
      else rest.push(text);
    }
    tx.kind = clean(rest[0]);
    tx.message = joinText(rest.slice(1));
    const sym = (label: string) =>
      symbol(symbols.find((s) => s.startsWith(label))?.slice(label.length));
    tx.vs = sym('Variabilní symbol:');
    tx.ks = sym('Konstantní symbol:');
    tx.ss = sym('Specifický symbol:');
    transactions.push(tx);
  }

  return {
    bank: 'csas',
    official: false,
    accountNumber,
    currency: currency ?? 'CZK',
    statementNo: null,
    periodFrom: from ? parseDate(from) : null,
    periodTo: to ? parseDate(to) : null,
    openingBalance: moneyAfter(lines, /Počáteční zůstatek:/),
    closingBalance: moneyAfter(lines, /Konečný zůstatek:/),
    transactions,
  };
}
