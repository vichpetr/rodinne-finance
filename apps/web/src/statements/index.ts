import { parseAirBank } from './airbank';
import { parseAmundi } from './amundi';
import { StatementFormatError } from './common';
import { parseConseq } from './conseq';
import { parseCreditas } from './creditas';
import { parseCsas } from './csas';
import { parseCsob } from './csob';
import { parseFio } from './fio';
import { parseJt } from './jt';
import { parseKb } from './kb';
import { parseMintos } from './mintos';
import { parseMoneta } from './moneta';
import { parsePartners } from './partners';
import { parsePatria } from './patria';
import type { Line } from './pdf';
import { parseRb } from './rb';
import { parseRentea } from './rentea';
import { parseRevolut } from './revolut';
import type { BankId, ParsedStatement } from './types';

export { StatementFormatError } from './common';
export { extractLines, PdfPasswordError } from './pdf';
export type {
  BankId,
  ParsedStatement,
  ParsedTrade,
  ParsedTransaction,
  ParsedValuation,
} from './types';

const PARSERS: Record<BankId, (lines: Line[]) => ParsedStatement> = {
  airbank: parseAirBank,
  amundi: parseAmundi,
  conseq: parseConseq,
  creditas: parseCreditas,
  csas: parseCsas,
  csob: parseCsob,
  fio: parseFio,
  jt: parseJt,
  kb: parseKb,
  mintos: parseMintos,
  moneta: parseMoneta,
  partners: parsePartners,
  patria: parsePatria,
  rb: parseRb,
  rentea: parseRentea,
  revolut: parseRevolut,
};

const SIGNATURES: [BankId, RegExp][] = [
  ['airbank', /Air Bank a\. ?s\./],
  ['amundi', /Amundi Czech Republic Asset Management, a\.s\./],
  ['conseq', /Conseq Investment Management, a\. ?s\./],
  ['creditas', /Banka CREDITAS a\.s\./],
  ['csob', /Československá obchodní banka, a\. ?s\./],
  ['csas', /Česká spořitelna, a\.s\./],
  ['jt', /J&T BANKA, a\.s\./],
  ['kb', /Komerční banka, a\. ?s\./],
  ['mintos', /^Periodic statement of Financial instruments$|held by Mintos at the end/],
  ['moneta', /MONETA Money Bank, a\. ?s\./],
  ['partners', /Partners Banka, a\.s\./],
  // Patička se sídlem a IČ, ne název protistrany v pohybech banky.
  ['patria', /Patria Finance, a\.s\.,.*IČ 26455064/],
  ['rb', /Raiffeisenbank a\.s\./],
  ['rentea', /Rentea penzijní společnost, a\.s\.; IČ/],
  ['revolut', /^(Revolut Ltd|Revolut Bank UAB)$|Revolut Securities Europe UAB/],
  ['fio', /Pohyby na účtu \d[\d-]*\/2010\b|Fio banka, a\.s\./],
];

/** The bank whose identification appears most often (footers repeat on every page). */
export function detectBank(lines: Line[]): BankId | null {
  let best: BankId | null = null;
  let bestCount = 0;
  for (const [bank, re] of SIGNATURES) {
    const count = lines.filter((l) => re.test(l.text)).length;
    if (count > bestCount) {
      best = bank;
      bestCount = count;
    }
  }
  return best;
}

export function parseStatement(lines: Line[], bank = detectBank(lines)): ParsedStatement {
  if (!bank) throw new StatementFormatError('Nepodařilo se poznat banku výpisu');
  const statement = PARSERS[bank](lines);
  if (
    statement.transactions.length === 0 &&
    statement.openingBalance !== statement.closingBalance
  ) {
    throw new StatementFormatError('Ve výpisu se nenašly žádné pohyby');
  }
  return statement;
}

export interface BalanceCheck {
  status: 'ok' | 'mismatch' | 'unknown';
  /** closing − (opening + sum of transactions), in haléře */
  difference: number | null;
}

export function checkBalance(statement: ParsedStatement): BalanceCheck {
  const { openingBalance: opening, closingBalance: closing } = statement;
  if (opening === null || closing === null) return { status: 'unknown', difference: null };
  const sum = statement.transactions.reduce((s, t) => s + t.amount, 0);
  const difference = closing - (opening + sum);
  return { status: difference === 0 ? 'ok' : 'mismatch', difference };
}
