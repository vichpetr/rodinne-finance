import {
  clean,
  dateOrNull,
  emptyTx,
  isDate,
  joinText,
  money,
  moneyAfterCell,
  parseAccount,
  parseDate,
  parseMoney,
  recordsByStart,
  StatementFormatError,
  symbol,
  tableLines,
} from './common';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

function cellAfter(lines: Line[], label: string): string | null {
  for (const line of lines) {
    const i = line.cells.findIndex((c) => c.text.trim() === label);
    if (i >= 0) return line.cells[i + 1]?.text.trim() ?? null;
  }
  return null;
}

// Sloupce tabulky pohybů podle x: datum, typ / číslo transakce, protiúčet / název, detaily, částka.
const COL_TYPE = 90;
const COL_PARTY = 175;
const COL_DETAILS = 290;
const COL_AMOUNT = 480;

type Column = 'date' | 'type' | 'party' | 'details' | 'amount';

function columnOf(x: number): Column {
  if (x < COL_TYPE) return 'date';
  if (x < COL_PARTY) return 'type';
  if (x < COL_DETAILS) return 'party';
  if (x < COL_AMOUNT) return 'details';
  return 'amount';
}

function isRecordStart(line: Line): boolean {
  const first = line.cells[0];
  const last = line.cells[line.cells.length - 1];
  return (
    first !== undefined &&
    last !== undefined &&
    first.x < COL_TYPE &&
    dateOrNull(first.text) !== null &&
    columnOf(last.x) === 'amount'
  );
}

const SYMBOL = /^(VS|KS|SS):\s*(\S*)$/;

function transaction(record: Line[], currency: string): ParsedTransaction {
  const cols: Record<Column, string[]> = { date: [], type: [], party: [], details: [], amount: [] };
  record.forEach((line, i) => {
    for (const cell of line.cells) {
      const col = columnOf(cell.x);
      // Na druhém řádku je v typovém sloupci číslo transakce, ne typ.
      if (col === 'type' && i > 0) continue;
      cols[col].push(cell.text.trim());
    }
  });
  const txId = record
    .slice(1)
    .flatMap((l) => l.cells.filter((c) => columnOf(c.x) === 'type').map((c) => c.text.trim()))
    .find((t) => /^\d+$/.test(t));

  const tx = emptyTx();
  tx.bookedAt = parseDate(cols.date[0]!);
  tx.valueAt = dateOrNull(cols.date[1]);
  tx.amount = money(cols.amount[0], 'pohyb');
  tx.currency = currency;
  tx.kind = clean(cols.type[0]);
  tx.bankTxId = txId ?? null;

  const details: string[] = [];
  for (const d of cols.details) {
    const m = SYMBOL.exec(d);
    if (!m) details.push(d);
    else if (m[1] === 'VS') tx.vs = symbol(m[2]);
    else if (m[1] === 'KS') tx.ks = symbol(m[2]);
    else tx.ss = symbol(m[2]);
  }

  const [party, ...names] = cols.party;
  const account = parseAccount(party);
  if (account) {
    tx.counterpartyAccount = account;
    tx.counterpartyName = joinText(names);
    tx.message = joinText(details);
  } else if (party?.includes('*')) {
    // Platba kartou: místo protiúčtu je maskované číslo karty, obchodník je v detailech.
    tx.counterpartyName = clean(details[0]);
    tx.message = joinText(details.slice(1));
  } else {
    tx.counterpartyName = joinText([party, ...names]);
    tx.message = joinText(details);
  }
  return tx;
}

function newTransactions(lines: Line[], currency: string): ParsedTransaction[] {
  const table = tableLines(lines, {
    // Výpisy z konce roku 2020 mají hlavičku tabulky částečně anglicky.
    header: (l) => /^(Zaúčtování|Posting)$/.test(l.cells[0]?.text.trim() ?? ''),
    skip: (l) => /^(Provedení|realizationed|Account Type Name)\b/.test(l.text),
    stop: (l) => /^Informace k /.test(l.text),
    footerY: 60,
  });
  const records = recordsByStart(table.lines, isRecordStart);
  if (records.length === 0) throw new StatementFormatError('Ve výpisu Creditas chybí pohyby');
  return records.map((r) => transaction(r, currency));
}

// Výpisy do října 2020: záznam má čtyři řádky (částka s protiúčtem, datum, číslo transakce
// s názvem, typ s poznámkou), sloupce datum/protiúčet/symboly/původní částka/částka.
const OLD_PARTY = 130;
const OLD_SYMBOL = 330;
const OLD_ORIGINAL = 390;
const OLD_AMOUNT = 490;
const OLD_HEADER = /^(Datum realizace|Datum zaúčtování|Číslo transakce|Typ transakce)$/;

function oldTransactions(lines: Line[], currency: string): ParsedTransaction[] {
  const table = tableLines(lines, {
    header: (l) => l.cells[0]?.text.trim() === 'Datum realizace',
    skip: (l) => OLD_HEADER.test(l.cells[0]?.text.trim() ?? ''),
    stop: () => false,
    footerY: 60,
  });
  const isStart = (l: Line) =>
    l.cells.some((c) => c.x >= OLD_AMOUNT && parseMoney(c.text) !== null) &&
    !l.cells.some((c) => c.x < OLD_PARTY);
  const records = recordsByStart(table.lines, isStart);
  if (records.length === 0) throw new StatementFormatError('Ve výpisu Creditas chybí pohyby');
  return records.map(([first, ...rest]) => {
    const tx = emptyTx();
    tx.currency = currency;
    tx.amount = money(first!.cells.find((c) => c.x >= OLD_AMOUNT)?.text, 'pohyb');
    const at = (line: Line | undefined, from: number, to: number) =>
      clean(
        line?.cells
          .filter((c) => c.x >= from && c.x < to)
          .map((c) => c.text)
          .join(' '),
      );
    const party = at(first, OLD_PARTY, OLD_SYMBOL);
    tx.counterpartyAccount = parseAccount(party ?? undefined);
    tx.vs = symbol(at(first, OLD_SYMBOL, OLD_ORIGINAL));
    const dates: string[] = [];
    for (const line of rest) {
      const lead = at(line, 0, OLD_PARTY) ?? '';
      const text = at(line, OLD_PARTY, OLD_SYMBOL);
      const sym = symbol(at(line, OLD_SYMBOL, OLD_ORIGINAL));
      if (isDate(lead)) dates.push(parseDate(lead));
      else if (/^\d+$/.test(lead)) {
        tx.bankTxId = lead;
        tx.counterpartyName = text;
        tx.ks = sym;
      } else {
        tx.kind = clean(lead);
        tx.message = text;
        tx.ss = sym;
      }
    }
    if (dates.length === 0) throw new StatementFormatError('Pohyb Creditas bez data');
    tx.bookedAt = dates[dates.length - 1]!;
    tx.valueAt = dates.length > 1 ? dates[0]! : null;
    if (!tx.counterpartyAccount && party) tx.counterpartyName ??= party;
    return tx;
  });
}

/** Banka CREDITAS: měsíční výpis běžného a spořicího účtu. */
export function parseCreditas(lines: Line[]): ParsedStatement {
  const accountNumber = parseAccount(
    cellAfter(lines, 'Číslo účtu:') ?? cellAfter(lines, 'Účet:') ?? undefined,
  );
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const period = /^(\d{1,2}\.\d{1,2}\.\d{4})\s*-\s*(\d{1,2}\.\d{1,2}\.\d{4})$/.exec(
    cellAfter(lines, 'Období výpisu:') ?? '',
  );
  const currency = cellAfter(lines, 'Měna:') ?? 'CZK';
  const empty = lines.some((l) => /nebyly zpracovány žádné transakce/.test(l.text));
  let transactions: ParsedTransaction[] = [];
  if (!empty) {
    transactions = lines.some((l) => l.cells[0]?.text.trim() === 'Datum realizace')
      ? oldTransactions(lines, currency)
      : newTransactions(lines, currency);
  }
  return {
    bank: 'creditas',
    official: true,
    accountNumber,
    currency,
    statementNo: cellAfter(lines, 'Číslo výpisu:')?.replace(/\s/g, '') ?? null,
    periodFrom: period ? parseDate(period[1]!) : null,
    periodTo: period ? parseDate(period[2]!) : null,
    openingBalance: moneyAfterCell(cellAfter(lines, 'Počáteční zůstatek:')),
    closingBalance: moneyAfterCell(cellAfter(lines, 'Konečný zůstatek:')),
    transactions,
  };
}
