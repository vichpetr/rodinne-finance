import { describe, expect, it } from 'vitest';
import { parseAlert } from '../../src/statements/alerts';
import { airbankCardAlert, csasIncoming } from './fixtures';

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

describe('Air Bank card alerts', () => {
  it('uses the payment details, keeping the pending status and bank reference', () => {
    expect(parseAlert(airbankCardAlert)).toEqual({
      bank: 'airbank',
      accountNumber: synthetic('1111111111', '3030'),
      transaction: expect.objectContaining({
        bookedAt: '2026-11-07',
        amount: -12345,
        currency: 'CZK',
        counterpartyName: 'TESTOVACI OBCHOD, Brno 1, 000',
        counterpartyAccount: null,
        kind: 'Platba kartou (nezaúčtováno)',
        bankTxId: '900000000001',
      }),
    });
  });

  it.each([
    ['Částka: 123,45 CZK', ''],
    ['Datum provedení: 7.11.2026', ''],
    ['Datum provedení: 7.11.2026', 'Datum provedení: 31.11.2026'],
    ['Kód transakce: 900000000001', ''],
    ['Částka: 123,45 CZK', 'Částka: 123,45 XYZ'],
    ['Částka: 123,45 CZK', 'Částka: -123,45 CZK'],
    ['se snížil', 'se zvýšil'],
    ['Platba kartou (nezaúčtováno)', 'Zůstatek účtu'],
    ['/3030', '/9901'],
  ])('does not import incomplete or unsupported alerts: %s', (before, after) => {
    expect(parseAlert(airbankCardAlert.replace(before, after))).toBeNull();
  });
});
