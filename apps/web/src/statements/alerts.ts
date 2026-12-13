import { currencyOf, emptyTx, parseAccount, parseDate, parseMoney, symbol } from './common';
import type { BankId, ParsedTransaction } from './types';

export interface ParsedAlert {
  bank: BankId;
  accountNumber: string;
  transaction: ParsedTransaction;
}

/** Hodnoty „Popisek: hodnota“ z textu e-mailu; odkazy, které e-mailový klient přidá do textu, se vynechají. */
function fields(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of text.split('\n')) {
    const line = raw.replace(/<[^>]*>|\[[^\]]*\]|\(\s*(?:https?|tel|mailto):[^)]*\)/g, '').trim();
    const m = /^([^:]{2,40}):\s*(.+)$/.exec(line);
    if (m && !out.has(m[1]!.trim())) out.set(m[1]!.trim(), m[2]!.trim());
  }
  return out;
}

function account(value: string | undefined): string | null {
  const m = /(\d{1,6}\s*-\s*)?\d{2,10}\s*\/\s*\d{4}/.exec(value ?? '');
  return m ? parseAccount(m[0]) : null;
}

/** Upozornění České spořitelny (George) na příchozí nebo odchozí platbu. */
function parseCsasAlert(text: string): ParsedAlert | null {
  const f = fields(text);
  const direction = f.get('Směr platby')?.toLowerCase();
  if (direction !== 'příchozí' && direction !== 'odchozí') return null;
  const accountNumber = account(f.get('Číslo účtu'));
  const amountText = f.get('Částka v měně účtu');
  const amount = amountText ? parseMoney(amountText) : null;
  const date = /\d{1,2}\.\s*\d{1,2}\.\s*\d{4}/.exec(f.get('Datum a čas platby') ?? '')?.[0];
  if (!accountNumber || amount === null || !date) return null;

  const tx = emptyTx();
  tx.bookedAt = parseDate(date);
  tx.amount = direction === 'odchozí' ? -Math.abs(amount) : Math.abs(amount);
  tx.currency = currencyOf(amountText!) ?? 'CZK';
  tx.counterpartyAccount = account(f.get('Číslo účtu protistrany'));
  tx.counterpartyName = f.get('Název protistrany') ?? f.get('Název účtu protistrany') ?? null;
  tx.vs = symbol(f.get('Variabilní symbol'));
  tx.ks = symbol(f.get('Konstantní symbol'));
  tx.ss = symbol(f.get('Specifický symbol'));
  tx.message = f.get('Zpráva pro příjemce') ?? f.get('Zpráva pro mě') ?? null;
  tx.bankTxId = null;
  return { bank: 'csas', accountNumber, transaction: tx };
}

export function parseAlert(text: string | null): ParsedAlert | null {
  if (!text) return null;
  if (/Česká spořitelna/.test(text)) return parseCsasAlert(text);
  return null;
}
