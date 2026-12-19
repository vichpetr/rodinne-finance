import {
  byColumn,
  clean,
  emptyTx,
  firstMatch,
  joinText,
  money,
  moneyAfter,
  parseAccount,
  parseMoney,
  recordsByStart,
  StatementFormatError,
  symbol,
  tableLines,
  type Column,
} from './common';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

/** Výpis „dle PSD“, který RB tiskla do roku 2018: data bez roku a dvouřádkové záznamy. */
export function isRbPsdStatement(lines: Line[]): boolean {
  return lines.some((l) => /^Bankovní výpis dle PSD za měsíc/.test(l.text));
}

const DAY = /^(\d{2})\.(\d{2})\.$/;

export function parseRbPsd(lines: Line[]): ParsedStatement {
  const accountNumber = parseAccount(firstMatch(lines, /^Číslo účtu:\s*([\d-]+\/\d{4})/)?.[1]);
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const currency = firstMatch(lines, /^Měna:\s*([A-Z]{3})\b/)?.[1] ?? 'CZK';
  const period = firstMatch(
    lines,
    /Za období (\d{2})\.(\d{2})\.(\d{4})\/(\d{2})\.(\d{2})\.(\d{4})/,
  );
  if (!period) throw new StatementFormatError('Chybí období výpisu');
  const [, d1, m1, y1, d2, m2, y2] = period;

  const isHeader = (l: Line) => l.text.startsWith('Datum Číslo účtu') && l.text.includes('Částka');
  // Měsíc bez pohybů nemá tabulku vůbec.
  const table = lines.some(isHeader)
    ? tableLines(lines, {
        header: isHeader,
        skip: (l) => l.text.startsWith('Kód transakce'),
        stop: (l) => /^(Rozpis poplatků|Přehled pohledávek|Strana \d)/.test(l.text),
        footerY: 40,
      })
    : null;
  const transactions: ParsedTransaction[] = [];
  const subHeader = lines.find((l) => l.text.startsWith('Kód transakce Typ transakce'));
  if (table)
    transactions.push(
      ...readTable(table.header, subHeader, table.lines, currency, Number(y2), Number(m2)),
    );
  return {
    bank: 'rb',
    official: true,
    accountNumber,
    currency,
    statementNo: null,
    periodFrom: `${y1}-${m1}-${d1}`,
    periodTo: `${y2}-${m2}-${d2}`,
    openingBalance: moneyAfter(lines, /^Počáteční zůstatek/),
    closingBalance: moneyAfter(lines, /^Konečný zůstatek/),
    transactions,
  };
}

function readTable(
  header: Line,
  subHeader: Line | undefined,
  tableRows: Line[],
  currency: string,
  year: number,
  lastMonth: number,
): ParsedTransaction[] {
  const at = (label: string, shift = 4, line = header): number => {
    const cell = line.cells.find((c) => c.text.startsWith(label));
    if (!cell) throw new StatementFormatError(`V záhlaví tabulky chybí sloupec ${label}`);
    return cell.x - shift;
  };
  const columns: Column[] = [
    { name: 'date', from: at('Datum') },
    { name: 'account', from: at('Číslo účtu') },
    { name: 'name', from: at('Název účtu') },
    { name: 'vs', from: at('VS') },
    { name: 'valuta', from: at('Valuta') },
    { name: 'exchange', from: at('Směna') },
    { name: 'amount', from: at('Částka', 40) },
  ];
  // Druhý řádek záznamu má vlastní záhlaví: kód, typ, poznámka, SS, KS, poplatek, zpráva.
  const sub = subHeader ?? header;
  const subColumns: Column[] = subHeader
    ? [
        { name: 'code', from: at('Kód transakce', 4, sub) },
        { name: 'type', from: at('Typ transakce', 4, sub) },
        { name: 'note', from: at('Poznámka', 4, sub) },
        { name: 'ss', from: at('SS', 4, sub) },
        { name: 'ks', from: at('KS', 4, sub) },
        { name: 'fee', from: at('Poplatek', 4, sub) },
        { name: 'text', from: at('Zpráva', 4, sub) },
      ]
    : columns.map((c) => ({
        ...c,
        name: (
          {
            date: 'code',
            account: 'type',
            name: 'note',
            vs: 'ss',
            valuta: 'ks',
            exchange: 'fee',
            amount: 'text',
          } as Record<string, string>
        )[c.name]!,
      }));

  const transactions: ParsedTransaction[] = [];
  const records = recordsByStart(tableRows, (l) => DAY.test(byColumn(l, columns).date ?? ''));
  for (const record of records) {
    const first = byColumn(record[0]!, columns);
    const second = record[1] ? byColumn(record[1], subColumns) : undefined;
    const extra = record.slice(2).map((l) => l.text);
    const booked = dayIn(first.date!, year, lastMonth);
    const tx = emptyTx();
    tx.bookedAt = booked;
    tx.valueAt = first.valuta ? valutaDay(first.valuta, booked) : null;
    tx.amount = money(first.amount, 'částka');
    tx.currency = currency;
    tx.kind = clean(second?.type);
    const card = /kartou|bankomat/i.test(tx.kind ?? '');
    const name = clean(first.name);
    const cardName = name !== null && /^PK:/.test(name);
    tx.counterpartyAccount = card ? null : parseAccount(first.account);
    tx.counterpartyName = cardName ? null : name;
    tx.bankTxId = clean(second?.code);
    tx.vs = symbol(first.vs);
    tx.ks = symbol(second?.ks);
    tx.ss = symbol(second?.ss);
    // Poplatek bývá zarovnaný doprava až pod záhlavím Zpráva.
    const feeText = clean(second?.fee);
    const text = clean(second?.text);
    const fee = feeText !== null ? parseMoney(feeText) : text !== null ? parseMoney(text) : null;
    const feeFromText = feeText === null && fee !== null;
    tx.message = joinText([
      cardName ? name : undefined,
      second?.note,
      feeText !== null && fee === null ? feeText : undefined,
      feeFromText ? undefined : (text ?? undefined),
      ...extra,
    ]);
    transactions.push(tx);
    if (fee) {
      transactions.push({
        ...emptyTx(),
        bookedAt: tx.bookedAt,
        valueAt: tx.valueAt,
        amount: fee > 0 ? -fee : fee,
        currency,
        kind: 'Poplatek',
        message: joinText(['Poplatek k transakci', tx.bankTxId ?? undefined]),
        bankTxId: tx.bankTxId ? `${tx.bankTxId}-poplatek` : null,
      });
    }
  }

  return transactions;
}

/** Den „dd.mm.“ v roce konce období; měsíc po konci období patří do předchozího roku. */
function dayIn(value: string, year: number, lastMonth: number): string {
  const m = DAY.exec(value.trim());
  if (!m) throw new StatementFormatError(`Nečitelné datum: ${value}`);
  const y = Number(m[2]) > lastMonth ? year - 1 : year;
  return `${y}-${m[2]}-${m[1]}`;
}

/** Valuta bez roku: v roce zaúčtování, nebo v předchozím, když by byla víc než měsíc po něm. */
function valutaDay(value: string, booked: string): string | null {
  const m = DAY.exec(value.trim());
  if (!m) return null;
  const year = Number(booked.slice(0, 4));
  const candidate = `${year}-${m[2]}-${m[1]}`;
  return Number(m[2]) - Number(booked.slice(5, 7)) > 1 ? `${year - 1}-${m[2]}-${m[1]}` : candidate;
}
