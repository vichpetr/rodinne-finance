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

function parseAirBankAlert(text: string): ParsedAlert | null {
  const summary =
    /zůstatek na účtu [^\n]+ číslo ((?:\d{1,6}\s*-\s*)?\d{2,10}\s*\/\s*3030) se snížil o částku/.exec(
      text,
    );
  const accountNumber = account(summary?.[1]);
  const card = /^Platba kartou \(nezaúčtováno\) v (.+)$/m.exec(text);
  const transfer = /^Odchozí úhrada na účet číslo (.+)$/m.exec(text);
  if (card && transfer) return null;
  const counterpartyAccount = account(transfer?.[1]);
  const f = fields(text);
  const amountText = f.get('Částka');
  const amount = amountText ? parseMoney(amountText) : null;
  const currency = amountText ? currencyOf(amountText) : null;
  const date = f.get(card ? 'Datum provedení' : 'Datum zaúčtování');
  const bankTxId = f.get('Kód transakce');
  if (
    !accountNumber ||
    (!card && !counterpartyAccount) ||
    amount === null ||
    amount <= 0 ||
    !currency ||
    !date ||
    !/^\d{1,2}\.\s*\d{1,2}\.\s*\d{4}$/.test(date) ||
    !bankTxId ||
    !/^\d+$/.test(bankTxId)
  )
    return null;
  if (transfer) {
    const summaryTail = text.slice(summary!.index + summary![0].length).split('\n')[0]!;
    const summaryMoney = /^\s*([0-9][0-9\s.,]*\s+[A-Z]{3})\b/.exec(summaryTail)?.[1];
    if (
      !summaryMoney ||
      parseMoney(summaryMoney) !== amount ||
      currencyOf(summaryMoney) !== currency
    )
      return null;
  }
  const bookedAt = parseDate(date);
  const parsedDate = new Date(`${bookedAt}T00:00:00Z`);
  if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== bookedAt)
    return null;

  const tx = emptyTx();
  tx.bookedAt = bookedAt;
  tx.amount = -amount;
  tx.currency = currency;
  tx.counterpartyName = card?.[1]?.trim() ?? null;
  tx.counterpartyAccount = counterpartyAccount;
  tx.vs = symbol(f.get('Variabilní symbol'));
  tx.ks = symbol(f.get('Konstantní symbol'));
  tx.ss = symbol(f.get('Specifický symbol'));
  tx.kind = card ? 'Platba kartou (nezaúčtováno)' : 'Odchozí úhrada z oznámení Air Bank';
  tx.bankTxId = bankTxId;
  return { bank: 'airbank', accountNumber, transaction: tx };
}

function parseCsobAlert(text: string): ParsedAlert | null {
  if (
    !/Vaše ČSOB/.test(text) ||
    !/jsme přijali následující příkaz/.test(text) ||
    !/Parametry příkazu/.test(text)
  )
    return null;
  const values = new Map<string, string>();
  const labels =
    /^(Typ příkazu|Účet protistrany|Účet|Částka|Datum splatnosti|Variabilní symbol|Konstantní symbol|Specifický symbol|Zpráva pro příjemce)\s*:?\s+(.+)$/;
  for (const line of text.split('\n')) {
    const match = labels.exec(line.trim().replace(/\*/g, ''));
    if (match && !values.has(match[1]!)) values.set(match[1]!, match[2]!.trim());
  }
  const kind = values.get('Typ příkazu');
  const accountNumber = account(values.get('Účet'));
  const counterpartyAccount = account(values.get('Účet protistrany'));
  const amountText = values.get('Částka');
  const amount = amountText ? parseMoney(amountText) : null;
  const currency = amountText ? currencyOf(amountText) : null;
  const date = values.get('Datum splatnosti');
  if (
    !kind ||
    !/^(Okamžitý|Jednorázový) příkaz k úhradě$/.test(kind) ||
    !accountNumber?.endsWith('/0300') ||
    !counterpartyAccount ||
    amount === null ||
    amount >= 0 ||
    !currency ||
    !date ||
    !/^\d{1,2}\.\s*\d{1,2}\.\s*\d{4}$/.test(date)
  )
    return null;
  const bookedAt = parseDate(date);
  const parsedDate = new Date(`${bookedAt}T00:00:00Z`);
  if (!Number.isFinite(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== bookedAt)
    return null;
  const tx = emptyTx();
  tx.bookedAt = bookedAt;
  tx.amount = amount;
  tx.currency = currency;
  tx.counterpartyAccount = counterpartyAccount;
  tx.vs = symbol(values.get('Variabilní symbol'));
  tx.ks = symbol(values.get('Konstantní symbol'));
  tx.ss = symbol(values.get('Specifický symbol'));
  tx.message = values.get('Zpráva pro příjemce') ?? null;
  tx.kind = 'Přijatý příkaz ČSOB – čeká na výpis';
  return { bank: 'csob', accountNumber, transaction: tx };
}

export function parseAlert(text: string | null): ParsedAlert | null {
  if (!text) return null;
  if (/Česká spořitelna/.test(text)) return parseCsasAlert(text);
  return parseAirBankAlert(text) ?? parseCsobAlert(text);
}
