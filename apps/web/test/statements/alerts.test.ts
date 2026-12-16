import { describe, expect, it } from 'vitest';
import { informationalNotice, parseAlert } from '../../src/statements/alerts';
import { bodyText } from '../../src/email';
import {
  airbankCardAlert,
  airbankIncomingAlert,
  airbankNamedTransferAlert,
  airbankTransferAlert,
  csasBalanceInfo,
  csasCardAlert,
  csasIncoming,
  csasOutgoingFromTo,
  csobOrderAlert,
  gmailForwardingConfirmation,
} from './fixtures';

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

describe('Česká spořitelna – newer alerts', () => {
  it('reads the account from „Z účtu“ and the counterparty from „Na účet“', () => {
    expect(parseAlert(csasOutgoingFromTo)).toMatchObject({
      bank: 'csas',
      accountNumber: synthetic('1111111111', '0800'),
      transaction: {
        bookedAt: '2026-12-14',
        amount: -100000,
        counterpartyAccount: synthetic('3333333333', '9903'),
      },
    });
  });

  it('swaps the sides for an incoming payment', () => {
    const incoming = csasOutgoingFromTo
      .replace('Směr platby: odchozí', 'Směr platby: příchozí')
      .replace('Z účtu: 000000-1111111111/0800', 'Z účtu: 000000-3333333333/9903')
      .replace('Na účet: 000000-3333333333/9903', 'Na účet: 000000-1111111111/0800');
    expect(parseAlert(incoming)).toMatchObject({
      accountNumber: synthetic('1111111111', '0800'),
      transaction: { amount: 100000, counterpartyAccount: synthetic('3333333333', '9903') },
    });
  });

  it('reads a card payment, adding the ČS bank code to the account', () => {
    expect(parseAlert(csasCardAlert)).toMatchObject({
      bank: 'csas',
      accountNumber: synthetic('1111111111', '0800'),
      transaction: {
        bookedAt: '2026-12-16',
        amount: -141900,
        currency: 'CZK',
        counterpartyName: 'TESTOVACI.SLUZBA.COM',
        kind: 'Platba kartou z oznámení ČS',
      },
    });
  });

  it.each([
    ['ve výši 1 419,00 Kč', 've výši 10,00 EUR'],
    ['ze dne 16. 12. 2026', 'ze dne 31. 11. 2026'],
    ['000000-1111111111 je k dispozici', 'je k dispozici'],
    ['000000-1111111111 je k dispozici', '000000-1111111111/9901 je k dispozici'],
  ])('does not import unclear card payments: %s', (before, after) => {
    expect(parseAlert(csasCardAlert.replace(before, after))).toBeNull();
  });
});

describe('Air Bank – named counterparties and incoming payments', () => {
  it('reads the counterparty name before the account number', () => {
    expect(parseAlert(airbankNamedTransferAlert)).toMatchObject({
      transaction: {
        amount: -12345,
        counterpartyName: 'TESTOVACI FIRMA A.S.',
        counterpartyAccount: synthetic('3333333333', '9903'),
        message: null,
      },
    });
  });

  it('reads an incoming payment as a positive amount', () => {
    expect(parseAlert(airbankIncomingAlert)).toMatchObject({
      bank: 'airbank',
      accountNumber: synthetic('1111111111', '3030'),
      transaction: {
        bookedAt: '2026-11-07',
        amount: 12345,
        counterpartyName: 'NOVAK JAN',
        counterpartyAccount: synthetic('2222222222', '9902'),
        bankTxId: '100000000003',
        kind: 'Příchozí úhrada z oznámení Air Bank',
      },
    });
  });

  it('rejects a direction that does not match the balance change', () => {
    expect(parseAlert(airbankIncomingAlert.replace('se zvýšil', 'se snížil'))).toBeNull();
    expect(parseAlert(airbankNamedTransferAlert.replace('se snížil', 'se zvýšil'))).toBeNull();
  });
});

describe('informationalNotice', () => {
  it('recognizes balance notices and Gmail forwarding confirmations', () => {
    expect(parseAlert(csasBalanceInfo)).toBeNull();
    expect(informationalNotice(csasBalanceInfo)).toMatch(/zůstatku/);
    expect(informationalNotice(gmailForwardingConfirmation)).toMatch(/Gmail/);
  });

  it('leaves other e-mails unrecognized', () => {
    expect(informationalNotice('Vaše Česká spořitelna – novinky')).toBeNull();
    expect(informationalNotice(csasIncoming)).toBeNull();
    expect(informationalNotice(null)).toBeNull();
  });
});
