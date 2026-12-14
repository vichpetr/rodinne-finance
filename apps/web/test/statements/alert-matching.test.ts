import { describe, expect, it } from 'vitest';
import { matchAlertTransactions, type AlertCandidate } from '../../src/statements/alert-matching';
import { emptyTx } from '../../src/statements/common';

const row: AlertCandidate = {
  booked_at: '2026-11-16',
  value_at: null,
  amount: -25000,
  currency: 'CZK',
  bank_tx_id: null,
  counterparty_account: '000000-3333333333/9903',
  counterparty_name: null,
  vs: '4321',
  ks: null,
  ss: null,
};
const tx = {
  ...emptyTx(),
  bookedAt: '2026-11-17',
  amount: -25000,
  counterpartyAccount: '000000-3333333333/9903',
  vs: '4321',
};

describe('notification reconciliation', () => {
  it('matches compatible counterparties and symbols across the booking delay', () => {
    expect(matchAlertTransactions([row], [tx]).get(tx)).toBe(row);
  });

  it.each([
    { currency: 'EUR' },
    { amount: 25000 },
    { bank_tx_id: 'different' },
    { counterparty_account: '000000-4444444444/9903' },
    { vs: '9876' },
    { ks: '9999' },
    { ss: '9876' },
  ])('rejects conflicting payment data %j', (change) => {
    expect(
      matchAlertTransactions(
        [{ ...row, bank_tx_id: 'same', ks: '123', ss: '456', ...change }],
        [{ ...tx, bankTxId: 'same', ks: '123', ss: '456' }],
      ).size,
    ).toBe(0);
  });

  it('does not use an equal amount and date as the only evidence', () => {
    expect(
      matchAlertTransactions([{ ...row, vs: null, counterparty_account: null }], [tx]).size,
    ).toBe(0);
  });

  it('leaves ambiguous pairings unmatched in either direction', () => {
    expect(matchAlertTransactions([row, { ...row }], [tx]).size).toBe(0);
    expect(matchAlertTransactions([row], [tx, { ...tx }]).size).toBe(0);
  });

  it('prefers a bank reference before matching an otherwise indistinguishable transfer', () => {
    const identified = { ...tx, bankTxId: 'ref' };
    const existing = { ...row, bank_tx_id: 'ref' };
    const result = matchAlertTransactions([existing], [tx, identified]);
    expect(result.get(identified)).toBe(existing);
    expect(result.has(tx)).toBe(false);
  });

  it('keeps distant payments separate but accepts a matching value date', () => {
    const distant = { ...tx, bookedAt: '2026-11-25' };
    expect(matchAlertTransactions([row], [distant]).size).toBe(0);
    const withValueDate = { ...distant, valueAt: '2026-11-16' };
    expect(matchAlertTransactions([row], [withValueDate]).get(withValueDate)).toBe(row);
  });
});
