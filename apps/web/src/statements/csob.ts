import {
  byColumn,
  clean,
  columnsFrom,
  emptyTx,
  firstMatch,
  money,
  parseAccount,
  parseDate,
  recordsByStart,
  StatementFormatError,
  symbol,
  tableLines,
} from './common';
import { CSOB_SECURITIES_TITLE, parseCsobSecurities } from './csob-securities';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

const DATE = '(\\d{1,2}\\.\\s*\\d{1,2}\\.\\s*\\d{4})';
const DAY = /^(\d{1,2})\.(\d{1,2})\.$/;

function cellAfter(lines: Line[], label: string): string | null {
  for (const line of lines) {
    const i = line.cells.findIndex((c) => c.text.trim() === label);
    if (i >= 0) return line.cells[i + 1]?.text.trim() ?? null;
  }
  return null;
}

/** Datum „dd.mm.“ bez roku; rok podle konce období (výpis za prosinec může mít lednové valuty). */
function dayIn(value: string | undefined, periodTo: string): string | null {
  const m = DAY.exec((value ?? '').trim());
  if (!m) return null;
  const [year, month] = periodTo.split('-').map(Number) as [number, number];
  const y = Number(m[2]) > month + 1 ? year - 1 : year;
  return `${y}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
}

/** ČSOB: měsíční výpis z běžného účtu. */
export function parseCsob(lines: Line[]): ParsedStatement {
  if (lines.some((l) => l.text === CSOB_SECURITIES_TITLE)) return parseCsobSecurities(lines);
  const accountNumber = parseAccount(cellAfter(lines, 'Účet:') ?? undefined);
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const period = new RegExp(`^${DATE}\\s*-\\s*${DATE}$`).exec(cellAfter(lines, 'Období:') ?? '');
  if (!period) throw new StatementFormatError('Chybí období výpisu');
  const periodFrom = parseDate(period[1]!);
  const periodTo = parseDate(period[2]!);
  const currency = cellAfter(lines, 'Měna:') ?? 'CZK';

  const table = tableLines(lines, {
    header: (l) => l.text.startsWith('Datum') && l.text.includes('Zůstatek'),
    skip: (l) => l.text.startsWith('Valuta Protiúčet'),
    stop: (l) => /^(Prosíme Vás o včasné|Československá obchodní banka)/.test(l.text),
    footerY: 45,
  });
  const columns = columnsFrom(table.header, [
    { name: 'date', label: 'Datum' },
    { name: 'text', label: 'Označení platby' },
    { name: 'party', label: 'Název protiúčtu' },
    { name: 'id', label: 'Identifikace' },
    { name: 'amount', label: 'Částka', shift: 25 },
    { name: 'balance', label: 'Zůstatek', shift: 15 },
  ]);

  const transactions: ParsedTransaction[] = [];
  // Začátek pohybu: datum a částka; samotné datum na dalším řádku je valuta.
  const records = recordsByStart(table.lines, (l) => {
    const c = byColumn(l, columns);
    return dayIn(c.date, periodTo) !== null && c.amount !== undefined;
  });
  for (const record of records) {
    const first = byColumn(record[0]!, columns);
    const tx = emptyTx();
    tx.bookedAt = dayIn(first.date, periodTo)!;
    tx.amount = money(first.amount, 'částka');
    tx.currency = currency;
    tx.kind = clean(first.text);
    tx.counterpartyName = clean(first.party);
    tx.bankTxId = clean(first.id);

    const notes: string[] = [];
    for (const [i, line] of record.slice(1).entries()) {
      const head = line.cells.filter((c) => c.x < 220);
      const rest = line.cells.filter((c) => c.x >= 220);
      if (i === 0) {
        // Valuta, protiúčet nebo poznámka, VS, KS, SS
        const valuta = head.find((c) => c.x < 60);
        if (valuta) tx.valueAt = dayIn(valuta.text, periodTo);
        const note = head.find((c) => c.x >= 60);
        const account = parseAccount(note?.text);
        if (account) tx.counterpartyAccount = account;
        else if (note) notes.push(note.text);
        for (const c of rest) {
          if (c.x < 290) tx.vs = symbol(c.text);
          else if (c.x < 320) tx.ks = symbol(c.text);
          else tx.ss = symbol(c.text);
        }
        continue;
      }
      notes.push(line.cells.map((c) => c.text).join(' '));
    }
    tx.message = clean(notes.join(' | '));
    transactions.push(tx);
  }

  return {
    bank: 'csob',
    official: true,
    accountNumber,
    currency,
    statementNo: firstMatch(lines, /^Rok\/č\. výpisu:\s*(\d{4}\/\d+)/)?.[1] ?? null,
    periodFrom,
    periodTo,
    openingBalance: money(
      cellAfter(lines, 'Počáteční zůstatek:') ?? undefined,
      'počáteční zůstatek',
    ),
    closingBalance: money(cellAfter(lines, 'Konečný zůstatek:') ?? undefined, 'konečný zůstatek'),
    transactions,
  };
}
