import { clean, isDate, joinText, parseDate, parseMoney, StatementFormatError } from './common';
import type { Line } from './pdf';
import { parseRevolutPnl, parseRevolutTrading } from './revolut-trading';
import type { ParsedStatement, ParsedTransaction } from './types';

const MONTHS = [
  'ledna',
  'února',
  'března',
  'dubna',
  'května',
  'června',
  'července',
  'srpna',
  'září',
  'října',
  'listopadu',
  'prosince',
];
const LONG_DATE = String.raw`(\d{1,2})\.\s*(\S+)\s+(\d{4})`;
const RANGE = new RegExp(`^Od ${LONG_DATE} do ${LONG_DATE}$`);
/** Sloupce tabulky pohybů: datum, popis, odchozí, příchozí, zůstatek. */
const DESC_X = 100;
const OUT_X = 330;
const IN_X = 410;
const BALANCE_X = 500;
/** Záhlaví a patička strany (logo, kontakt, právní text). */
const HEADER_Y = 720;
const FOOTER_Y = 108;

function longDate(day: string, month: string, year: string): string {
  const m = MONTHS.indexOf(month);
  if (m < 0) throw new StatementFormatError(`Nečitelné datum: ${day}. ${month} ${year}`);
  return `${year}-${String(m + 1).padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/** Částka Revolutu: „3 626,70€“, „1 000,00$“, „2 200,00 CZK“. */
export function revolutMoney(value: string): number | null {
  return parseMoney(value.replace(/[€$£]|\b[A-Z]{3}\b/g, ''));
}

function amountOf(value: string, what: string): number {
  const n = revolutMoney(value);
  if (n === null) throw new StatementFormatError(`Nečitelná částka (${what}): ${value}`);
  return n;
}

const cellIn = (line: Line, from: number, to: number) =>
  line.cells.find((c) => c.x >= from && c.x < to)?.text.trim();

interface Draft {
  tx: ParsedTransaction;
  description: string;
  details: string[];
  card: boolean;
}

function finish(d: Draft): ParsedTransaction {
  const tx = d.tx;
  const notes: string[] = [];
  let party: string | null = null;
  for (const t of d.details) {
    const m = /^(Od|Komu):\s*(.*)$/.exec(t);
    if (!m) {
      notes.push(t);
      continue;
    }
    const parts = m[2]!.split(',').map((p) => p.trim());
    const iban = parts.length > 1 && /^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/.test(parts.at(-1)!);
    if (iban) tx.counterpartyAccount = parts.pop()!;
    party = clean(parts.join(', '));
  }
  tx.counterpartyName = party ?? d.description;
  tx.message = joinText([d.description, ...notes], ' · ');
  tx.kind = d.card ? 'Platba kartou' : d.description.startsWith('Směněno na') ? 'Směna měn' : null;
  return tx;
}

/**
 * Revolut: výpis účtu v jedné měně („Výpis v EUR“) za celé období. Dokument může mít víc oddílů
 * (Revolut Ltd, elektronické peníze, Revolut Bank UAB); každý má souhrn zůstatku a tabulku
 * „Transakce účtu“. Bere se jen hlavní účet; kapsy a vrácené (nezaúčtované) platby zůstatek
 * účtu nemění. Účet se pozná podle prvního IBANu a měny výpisu.
 */
export function parseRevolut(lines: Line[]): ParsedStatement {
  if (lines.some((l) => / Profit and Loss Statement$/.test(l.text))) return parseRevolutPnl(lines);
  if (lines.some((l) => l.text.startsWith('Account Statement'))) return parseRevolutTrading(lines);
  if (lines.some((l) => /Costs and Charges Report$/.test(l.text))) {
    throw new StatementFormatError(
      'Přehled nákladů Revolut nemá číslo účtu ani pohyby; aplikace ho nepotřebuje',
    );
  }
  const currency = /^Výpis v ([A-Z]{3})$/.exec(
    lines.find((l) => l.text.startsWith('Výpis v '))?.text ?? '',
  )?.[1];
  if (!currency) throw new StatementFormatError('Chybí měna výpisu');
  const iban = /^IBAN ([A-Z]{2}\d{2}[A-Z0-9]{8,30})$/.exec(
    lines
      .map(
        (l) =>
          clean(
            l.cells
              .filter((c) => c.x > 300)
              .map((c) => c.text)
              .join(' '),
          ) ?? '',
      )
      .find((t) => t.startsWith('IBAN ')) ?? '',
  )?.[1];
  if (!iban) throw new StatementFormatError('Chybí IBAN účtu');

  const ranges: [string, string][] = [];
  const balances: { opening: number; closing: number }[] = [];
  const transactions: ParsedTransaction[] = [];
  let mode: 'none' | 'account' | 'other' = 'none';
  let draft: Draft | null = null;
  const flush = () => {
    if (draft) transactions.push(finish(draft));
    draft = null;
  };

  for (const line of lines) {
    if (line.y > HEADER_Y || line.y < FOOTER_Y) continue;
    const first = line.cells[0]!;
    if (first.text === 'Souhrn zůstatku') {
      flush();
      mode = 'other';
      const m = RANGE.exec(line.cells[1]?.text.trim() ?? '');
      if (m) ranges.push([longDate(m[1]!, m[2]!, m[3]!), longDate(m[4]!, m[5]!, m[6]!)]);
      continue;
    }
    if (/^Účet \(/.test(first.text) && mode === 'other') {
      const open = cellIn(line, 240, OUT_X);
      const close = line.cells.filter((c) => c.x >= BALANCE_X).pop()?.text;
      if (open && close)
        balances.push({
          opening: amountOf(open, 'počáteční'),
          closing: amountOf(close, 'závěrečný'),
        });
      continue;
    }
    if (line.text.startsWith('Transakce účtu')) {
      flush();
      mode = 'account';
      continue;
    }
    if (/^(Transakce v |Vráceno z )/.test(line.text)) {
      flush();
      mode = 'other';
      continue;
    }
    if (mode !== 'account' || /^Datum\b/.test(first.text)) continue;

    if (first.x < DESC_X && isDate(first.text)) {
      flush();
      const out = cellIn(line, OUT_X, IN_X);
      const inc = cellIn(line, IN_X, BALANCE_X);
      const value = inc ?? out;
      if (!value) throw new StatementFormatError(`Pohyb bez částky: ${line.text}`);
      const amount = amountOf(value, `pohyb ${first.text}`);
      draft = {
        tx: {
          bookedAt: parseDate(first.text),
          valueAt: null,
          amount: inc ? amount : -amount,
          currency,
          counterpartyAccount: null,
          counterpartyName: null,
          message: null,
          vs: null,
          ks: null,
          ss: null,
          kind: null,
          bankCategory: null,
          bankTxId: null,
        },
        description: cellIn(line, DESC_X, OUT_X) ?? '',
        details: [],
        card: false,
      };
      continue;
    }
    if (!draft) continue;
    const d: Draft = draft;
    const text = cellIn(line, DESC_X, OUT_X);
    const original = cellIn(line, OUT_X, BALANCE_X);
    if (text?.startsWith('Karta:')) {
      d.card = true;
      continue;
    }
    if (text?.startsWith('Poplatek:')) d.details.push(text);
    else if (text) d.details.push(original ? `${text} (${original})` : text);
    else if (original) d.details.push(original);
  }
  flush();

  if (ranges.length === 0 || balances.length === 0)
    throw new StatementFormatError('Výpis Revolut bez souhrnu zůstatku neumím přečíst');
  const from = ranges.map((r) => r[0]).sort()[0]!;
  const to = ranges
    .map((r) => r[1])
    .sort()
    .at(-1)!;
  return {
    bank: 'revolut',
    official: true,
    accountNumber: `${iban}-${currency}/REVOLUT`,
    currency,
    statementNo: null,
    periodFrom: from,
    periodTo: to,
    // Oddíly na sebe navazují (převod účtu mezi společnostmi Revolutu), mezilehlé oddíly končí nulou.
    openingBalance: balances[0]!.opening,
    closingBalance: balances.at(-1)!.closing,
    transactions,
  };
}
