import { describe, expect, it } from 'vitest';
import { parseAlert } from '../../src/statements/alerts';
import { csasIncoming } from './fixtures';

const synthetic = (number: string, bank: string) => `${number}/${bank}`;

describe('parseAlert', () => {
  it('reads an incoming payment alert from Česká spořitelna', () => {
    expect(parseAlert(csasIncoming)).toEqual({
      bank: 'csas',
      accountNumber: synthetic('1111111111', '9901'),
      transaction: expect.objectContaining({
        bookedAt: '2026-12-13',
        amount: 125050,
        currency: 'CZK',
        counterpartyAccount: synthetic('2222222222', '9902'),
        ks: null,
        message: 'Test platby',
      }),
    });
  });

  it('makes outgoing payments negative', () => {
    const out = csasIncoming.replace('Směr platby: příchozí', 'Směr platby: odchozí');
    expect(parseAlert(out)!.transaction.amount).toBe(-125050);
  });

  it('ignores other e-mails', () => {
    expect(parseAlert('Vaše Česká spořitelna – novinky')).toBeNull();
    expect(parseAlert('Směr platby: příchozí')).toBeNull();
    expect(parseAlert(null)).toBeNull();
  });
});
