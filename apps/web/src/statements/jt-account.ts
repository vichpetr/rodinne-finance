import {
  clean,
  isDate,
  joinText,
  money,
  parseAccount,
  parseMoney,
  parseDate,
  StatementFormatError,
  symbol,
} from './common';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

const DATE = String.raw`\d{1,2}\.\s*\d{1,2}\.\s*\d{4}`;
const PERIOD = new RegExp(`Za období:\\s*(${DATE})\\s*-\\s*(${DATE})`);
/** Sloupce tabulky: datum/valuta vlevo, typ/zpráva/detail, protiúčet/název, částka/poplatek vpravo. */
const TEXT_X = 80;
const PARTY_X = 270;
const AMOUNT_X = 440;
const HEADER = /^(Datum|Valuta|Detail transakce|Typ transakce|Rozpis transakcí)\b/;
/** Patička a záhlaví strany; pohyb může pokračovat na další straně. */
const PAGE = /^(Číslo účtu:|VÝPIS Z ÚČTU|BĚŽNÝ ÚČET|Strana č\.|J&T BANKA, a\.s\.,)/;
const END = /^Váš vklad je chráněn/;

const cellsIn = (line: Line, from: number, to: number) =>
  line.cells.filter((c) => c.x >= from && c.x < to).map((c) => c.text.trim());

function match(lines: Line[], re: RegExp): RegExpExecArray | null {
  for (const line of lines) {
    const m = re.exec(line.text);
    if (m) return m;
  }
  return null;
}

function balance(lines: Line[], label: string): number {
  const line = lines.find((l) => l.cells[0]?.text.trim() === label);
  if (!line?.cells[1]) throw new StatementFormatError(`Chybí ${label.toLowerCase()}`);
  return money(line.cells[1].text, label);
}

interface Draft {
  tx: ParsedTransaction;
  account: string | null;
  bank: string | null;
  texts: string[];
  names: string[];
  fee: string | null;
  hasValuta: boolean;
}

function finish(d: Draft): ParsedTransaction {
  const tx = d.tx;
  const notes: string[] = [];
  for (const t of d.texts) {
    const vs = /^VS:\s*(\d+)$/.exec(t);
    const bank = /^Banka protiúčtu:\s*(\d{4})$/.exec(t);
    if (vs) tx.vs = symbol(vs[1]);
    else if (bank) d.bank = bank[1]!;
    else if (t !== '---') notes.push(t);
  }
  if (d.account) {
    const raw = d.account.includes('/') || !d.bank ? d.account : `${d.account}/${d.bank}`;
    tx.counterpartyAccount = parseAccount(raw) ?? raw.replace(/\s/g, '');
  }
  tx.counterpartyName = joinText(d.names);
  tx.message = joinText([...notes, d.fee ? `poplatek ${d.fee}` : undefined], ' · ');
  return tx;
}

/**
 * J&T Banka: výpis z běžného účtu („VÝPIS Z ÚČTU / BĚŽNÝ ÚČET“). Pohyb má řádek s datem, typem,
 * protiúčtem a částkou, pod ním valutu se zprávou pro příjemce (VS, banka protiúčtu) a názvem
 * protiúčtu a případně řádek s detailem transakce.
 */
export function parseJtAccount(lines: Line[]): ParsedStatement {
  const number = /^Číslo účtu:\s*([\d-]+\/\d{4})/.exec(
    lines.find((l) => /^Číslo účtu:\s*[\d-]+\/\d{4}/.test(l.text))?.text ?? '',
  );
  const accountNumber = parseAccount(number?.[1]);
  if (!accountNumber) throw new StatementFormatError('Chybí číslo účtu');
  const currency = match(lines, /Měna účtu:\s*([A-Z]{3})\b/)?.[1];
  if (!currency) throw new StatementFormatError('Chybí měna účtu');
  const period = match(lines, PERIOD);
  if (!period) throw new StatementFormatError('Chybí období výpisu');

  const start = lines.findIndex((l) => l.text.startsWith('Rozpis transakcí'));
  const transactions: ParsedTransaction[] = [];
  let draft: Draft | null = null;
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (HEADER.test(line.text) || PAGE.test(line.text)) continue;
    if (END.test(line.text)) {
      if (draft) transactions.push(finish(draft));
      draft = null;
      continue;
    }
    const first = line.cells[0]!;
    const dated = first.x < TEXT_X && isDate(first.text);
    const amount = line.cells.filter((c) => c.x >= AMOUNT_X).pop();
    // Řádek s valutou může mít vpravo poplatek, proto ho nejdřív přiřadíme rozpracovanému pohybu.
    const valuta = dated && draft !== null && !draft.hasValuta;
    if (dated && amount && !valuta) {
      if (draft) transactions.push(finish(draft));
      const tx: ParsedTransaction = {
        bookedAt: parseDate(first.text),
        valueAt: null,
        amount: money(amount.text, `pohyb ${first.text}`),
        currency,
        counterpartyAccount: null,
        counterpartyName: null,
        message: null,
        vs: null,
        ks: null,
        ss: null,
        kind: clean(cellsIn(line, TEXT_X, PARTY_X).join(' ')),
        bankCategory: null,
        bankTxId: null,
      };
      draft = {
        tx,
        account: clean(cellsIn(line, PARTY_X, AMOUNT_X).join(' ')),
        bank: null,
        texts: [],
        names: [],
        fee: null,
        hasValuta: false,
      };
      continue;
    }
    if (!draft) continue;
    if (valuta) {
      draft.tx.valueAt = parseDate(first.text);
      draft.hasValuta = true;
      const fee = clean(cellsIn(line, AMOUNT_X, Infinity).join(' '));
      draft.fee = fee && parseMoney(fee) !== 0 ? fee : null;
    }
    draft.texts.push(...cellsIn(line, TEXT_X, PARTY_X).filter((t) => t !== ''));
    draft.names.push(...cellsIn(line, PARTY_X, AMOUNT_X).filter((t) => t !== ''));
  }
  if (draft) transactions.push(finish(draft));

  return {
    bank: 'jt',
    official: true,
    accountNumber,
    currency,
    statementNo: match(lines, /Číslo výpisu:\s*(\d+\/\d{4})/)?.[1] ?? null,
    periodFrom: parseDate(period[1]!),
    periodTo: parseDate(period[2]!),
    openingBalance: balance(lines, 'Počáteční zůstatek'),
    closingBalance: balance(lines, 'Konečný zůstatek'),
    transactions,
  };
}
