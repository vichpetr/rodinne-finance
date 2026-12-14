import { describe, expect, it } from 'vitest';
import { parseAlert } from '../../src/statements/alerts';
import { bodyText } from '../../src/email';
import { airbankCardAlert, airbankTransferAlert, csasIncoming, csobOrderAlert } from './fixtures';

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

describe('ČSOB accepted orders', () => {
  it('reads the forwarded order and marks it as awaiting a statement', () => {
    expect(parseAlert(csobOrderAlert)).toMatchObject({
      bank: 'csob',
      accountNumber: synthetic('1111111111', '0300'),
      transaction: {
        bookedAt: '2026-11-16',
        amount: -25000,
        currency: 'CZK',
        counterpartyAccount: synthetic('3333333333', '9903'),
        vs: '4321',
        bankTxId: null,
        kind: 'Přijatý příkaz ČSOB – čeká na výpis',
      },
    });
  });

  it('accepts table-based HTML after email text normalization', () => {
    const html =
      '<p>Vaše ČSOB</p><p>jsme přijali následující příkaz</p><b>Parametry příkazu</b><table>' +
      [
        ['Typ příkazu', 'Okamžitý příkaz k úhradě'],
        ['Účet', '000000-1111111111/0300'],
        ['Účet protistrany', '000000-3333333333/9903'],
        ['Částka', '-250,00 CZK'],
        ['Datum splatnosti', '16.11.2026'],
      ]
        .map(([label, value]) => `<tr><td>${label}</td><td>${value}</td></tr>`)
        .join('') +
      '</table>';
    expect(parseAlert(bodyText(undefined, html))?.transaction.amount).toBe(-25000);
  });

  it.each([
    ['Částka -250,00 CZK', 'Částka 250,00 CZK'],
    ['Částka -250,00 CZK', 'Částka -250,00 XYZ'],
    ['Datum splatnosti 16.11.2026', 'Datum splatnosti 31.11.2026'],
    ['Datum splatnosti 16.11.2026', ''],
    ['Účet protistrany 000000-3333333333/9903', ''],
    ['Účet 000000-1111111111/0300', ''],
    ['Okamžitý příkaz k úhradě', 'Žádost o půjčku'],
    ['Vaše ČSOB', 'Podvodná banka'],
  ])('ignores malformed or unrelated orders: %s', (before, after) => {
    expect(parseAlert(csobOrderAlert.replace(before, after))).toBeNull();
  });
});

describe('Air Bank outgoing transfers', () => {
  it('reads the posted outgoing transfer and its normalized symbol', () => {
    expect(parseAlert(airbankTransferAlert)).toMatchObject({
      bank: 'airbank',
      transaction: {
        bookedAt: '2026-11-07',
        amount: -12345,
        currency: 'CZK',
        counterpartyAccount: synthetic('3333333333', '9903'),
        vs: '123',
        bankTxId: '100000000002',
        kind: 'Odchozí úhrada z oznámení Air Bank',
      },
    });
  });

  it('does not import converted or inconsistent transfer amounts as account movements', () => {
    expect(
      parseAlert(airbankTransferAlert.replace('Částka: 123,45 CZK', 'Částka: 10,00 EUR')),
    ).toBeNull();
    expect(
      parseAlert(
        airbankTransferAlert.replace('se snížil o částku 123,45', 'se snížil o částku 124,45'),
      ),
    ).toBeNull();
  });

  it.each([
    ['Datum zaúčtování: 7.11.2026', ''],
    ['Datum zaúčtování: 7.11.2026', 'Datum zaúčtování: 31.11.2026'],
    ['Kód transakce: 100000000002', ''],
    ['Částka: 123,45 CZK', 'Částka: 123,45 XYZ'],
    ['Odchozí úhrada na účet číslo', 'Zůstatek na účtu číslo'],
    ['Odchozí úhrada na účet číslo 000000-3333333333/9903', 'Odchozí úhrada na účet číslo neznámý'],
  ])('does not import incomplete or invalid transfer text: %s', (before, after) => {
    expect(parseAlert(airbankTransferAlert.replace(before, after))).toBeNull();
  });
});
