import {
  byColumn,
  type Column,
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
  parseMoney,
  recordsByStart,
  StatementFormatError,
  symbol,
  tableLines,
} from './common';
import type { Line } from './pdf';
import { isRbPortfolioDocument, parseRbPortfolio } from './rb-portfolio';
import { isRbPsdStatement, parseRbPsd } from './rb-psd';
import type { ParsedStatement, ParsedTransaction } from './types';

const DATE = '(\\d{1,2}\\.\\s*\\d{1,2}\\.\\s*\\d{4})';

/** Razítko tisku a identifikace dokumentu v pravém okraji každé stránky, i uprostřed tabulky. */
const STAMP = /^TISK: |^\S+ • T \d+$/;

export function parseRb(input: Line[]): ParsedStatement {
  if (isRbPortfolioDocument(input)) return parseRbPortfolio(input);
  if (isRbPsdStatement(input)) return parseRbPsd(input);
  const lines = withoutStamps(input);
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
  for (const record of mergeDateRows(records, columns)) {
    const { first, second, third, extra } = recordRows(record, columns);

    splitFee(record[0]!, columns, first);
    const tx = emptyTx();
    tx.bookedAt = parseDate(first.date!);
    tx.valueAt = second?.date && isDate(second.date) ? parseDate(second.date) : null;
    tx.amount = money(first.amount, 'částka');
    tx.currency = currencyOf(first.amount!) ?? currency;
    tx.bankCategory = clean(first.party);
    tx.kind = clean(first.text);
    tx.counterpartyAccount = parseAccount(second?.party);
    tx.counterpartyName = clean(third?.party);
    tx.bankTxId = clean(third?.date);
    tx.vs = symbol(first.symbol);
    tx.ks = symbol(second?.symbol);
    tx.ss = symbol(third?.symbol);
    tx.message = joinText([second?.text, third?.text, ...extra]);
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

function withoutStamps(lines: Line[]): Line[] {
  const out: Line[] = [];
  for (const line of lines) {
    const cells = line.cells.filter((c) => !STAMP.test(c.text));
    if (cells.length === line.cells.length) out.push(line);
    else if (cells.length > 0)
      out.push({ ...line, cells, text: cells.map((c) => c.text).join(' ') });
  }
  return out;
}

const TX_CODE = /^\d{8,}$/;

/**
 * Záznam má dva řádky s datem (zaúčtování a valuta); druhý nezačíná nový záznam. Zalomený text
 * prvního řádku je mezi nimi, takže se připojuje, dokud záznam nemá valutu ani kód transakce.
 */
function mergeDateRows(records: Line[][], columns: Column[]): Line[][] {
  const out: { lines: Line[]; closed: boolean }[] = [];
  const hasCode = (lines: Line[]) =>
    lines.slice(1).some((l) => TX_CODE.test(byColumn(l, columns).date ?? ''));
  for (const record of records) {
    const prev = out[out.length - 1];
    if (prev && !prev.closed) {
      prev.lines.push(...record);
      prev.closed = true;
    } else out.push({ lines: record, closed: hasCode(record) });
  }
  return out.map((r) => r.lines);
}

/** Řádek zaúčtování, valuty a kódu transakce; zalomené řádky se připojí ke svému řádku. */
function recordRows(record: Line[], columns: Column[]) {
  const rows = record.map((l) => byColumn(l, columns));
  const valuta = rows.findIndex((r, i) => i > 0 && isDate(r.date));
  const found = rows.findIndex((r, i) => i > 0 && TX_CODE.test(r.date ?? ''));
  const split = valuta > 0 && (found === -1 || valuta < found) ? valuta : 1;
  const code = found === -1 ? split + 1 : Math.max(found, split + 1);
  return {
    first: joinRows(rows.slice(0, split)),
    second: split < rows.length ? joinRows(rows.slice(split, code)) : undefined,
    third: rows[code],
    extra: record.slice(code + 1).map((l) => l.text),
  };
}

function joinRows(rows: Record<string, string>[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows)
    for (const [k, v] of Object.entries(r)) out[k] = out[k] === undefined ? v : `${out[k]} ${v}`;
  return out;
}

/** Starší rozvržení má poplatek tak blízko částky, že spadne do jejího sloupce. */
function splitFee(line: Line, columns: Column[], first: Record<string, string>): void {
  if (first.fee !== undefined) return;
  const amountFrom = columns.find((c) => c.name === 'amount')!.from;
  const cells = line.cells.filter((c) => c.x >= amountFrom);
  if (cells.length < 2) return;
  const fee = cells
    .slice(0, -1)
    .map((c) => c.text)
    .join(' ');
  const amount = cells[cells.length - 1]!.text;
  // Jen dvě skutečné částky; samostatně vytažená měna k částce patří.
  if (parseMoney(fee) === null || parseMoney(amount) === null) return;
  first.fee = fee;
  first.amount = amount;
}
