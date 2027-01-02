import { AIRBANK_CARD_ALERT_KIND } from './alerts';
import { parseAccount } from './common';
import type { ParsedTransaction } from './types';

export const ALERT_DATE_TOLERANCE_DAYS = 3;

export interface AlertCandidate {
  booked_at: string;
  value_at: string | null;
  amount: number;
  currency: string;
  bank_tx_id: string | null;
  counterparty_account: string | null;
  counterparty_name: string | null;
  vs: string | null;
  ks: string | null;
  ss: string | null;
  kind?: string | null;
}

function distance(row: AlertCandidate, tx: ParsedTransaction): number {
  return Math.min(
    ...[row.booked_at, row.value_at]
      .filter((d): d is string => !!d)
      .flatMap((a) =>
        [tx.bookedAt, tx.valueAt]
          .filter((d): d is string => !!d)
          .map((b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000),
      ),
  );
}

const name = (value: string | null) =>
  value
    ?.normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim() || null;

/**
 * Oznámení Air Bank o platbě kartou má číslo autorizace, výpis jiné číslo zaúčtování a místo obchodníka
 * držitele karty. Shodu dokládá den platby a obchodník na začátku detailu ve výpisu.
 */
function sameAirBankCardPayment(row: AlertCandidate, tx: ParsedTransaction): boolean {
  if (row.kind !== AIRBANK_CARD_ALERT_KIND || tx.kind !== 'Platba kartou') return false;
  const merchant = name(row.counterparty_name?.split(',')[0] ?? null);
  return (
    !!merchant &&
    row.booked_at === tx.valueAt &&
    `${name(tx.message) ?? ''} `.startsWith(`${merchant} `)
  );
}

function compatible(row: AlertCandidate, tx: ParsedTransaction): boolean {
  if (row.amount !== tx.amount || row.currency !== tx.currency) return false;
  if (sameAirBankCardPayment(row, tx)) return true;
  if (row.bank_tx_id && tx.bankTxId && row.bank_tx_id !== tx.bankTxId) return false;
  const a = parseAccount(row.counterparty_account ?? undefined);
  const b = parseAccount(tx.counterpartyAccount ?? undefined);
  if (a && b && a !== b) return false;
  for (const [left, right] of [
    [row.vs, tx.vs],
    [row.ks, tx.ks],
    [row.ss, tx.ss],
  ]) {
    if (left && right && left !== right) return false;
  }
  return !!(
    (row.bank_tx_id && tx.bankTxId) ||
    (a && b) ||
    (row.vs && row.vs === tx.vs) ||
    (name(row.counterparty_name) && name(row.counterparty_name) === name(tx.counterpartyName))
  );
}

export function matchAlertTransactions<R extends AlertCandidate>(
  rows: R[],
  transactions: ParsedTransaction[],
): Map<ParsedTransaction, R> {
  const matched = new Map<ParsedTransaction, R>();
  const used = new Set<R>();
  const passes = [
    (row: R, tx: ParsedTransaction) => !!row.bank_tx_id && row.bank_tx_id === tx.bankTxId,
    (row: R, tx: ParsedTransaction) => row.booked_at === tx.bookedAt,
    (row: R, tx: ParsedTransaction) => distance(row, tx) <= ALERT_DATE_TOLERANCE_DAYS,
  ];
  for (const pass of passes) {
    const candidates = transactions
      .filter((tx) => !matched.has(tx))
      .map((tx) => ({
        tx,
        rows: rows.filter((row) => !used.has(row) && compatible(row, tx) && pass(row, tx)),
      }));
    for (const candidate of candidates) {
      if (candidate.rows.length !== 1) continue;
      const row = candidate.rows[0]!;
      if (candidates.filter((other) => other.rows.includes(row)).length !== 1) continue;
      matched.set(candidate.tx, row);
      used.add(row);
    }
  }
  return matched;
}
