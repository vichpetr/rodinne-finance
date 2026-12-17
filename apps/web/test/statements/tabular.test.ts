import { describe, expect, it } from 'vitest';
import { george, zonkyTax } from './xlsx-fixtures';
import { parseCsv, parseTabularStatement, statementFormat } from '../../src/statements/tabular';

const bytes = (s: string) => new TextEncoder().encode(s);
import { RB_CSV } from './csv-fixtures';

describe('CSV/XLSX exports', () => {
  it('maps RB, signed cents, dates, symbols and quoted multiline messages', () => {
    const result = parseTabularStatement(
      bytes('\ufeff' + RB_CSV.replace('02.12.2026', '02.12.2026 23:59')),
      'rb.csv',
    );
    expect(result).toMatchObject({
      bank: 'rb',
      official: false,
      accountNumber: '1111111111/9901',
      openingBalance: null,
      closingBalance: null,
    });
    expect(result.transactions).toEqual([
      expect.objectContaining({
        bookedAt: '2026-12-02',
        valueAt: '2026-12-01',
        amount: -123456,
        currency: 'CZK',
        counterpartyAccount: '2222222222/9902',
        counterpartyName: 'Obchod Test',
        message: 'Káva; čaj a "sušenky"',
        bankTxId: 'tx-test',
        vs: '123',
        ks: '8',
        ss: '9',
      }),
    ]);
  });

  it('reads Air Bank account from the original filename and keeps the exported signed amount', () => {
    const csv =
      'Datum provedení;Datum zaúčtování;Částka v měně účtu;Poplatek v měně účtu;Měna účtu;Název protistrany;Referenční číslo\n01/12/2026;02/12/2026;-0,29;0,00;CZK;Testovací obchod;air-test';
    const result = parseTabularStatement(bytes(csv), 'airbank_000000-1111111111_export.csv');
    expect(result).toMatchObject({
      bank: 'airbank',
      accountNumber: '000000-1111111111/3030'.slice(7),
      transactions: [
        expect.objectContaining({ bookedAt: '2026-12-02', amount: -29, bankTxId: 'air-test' }),
      ],
    });
    expect(() => parseTabularStatement(bytes(csv), 'renamed.csv')).toThrow(/účet/);
    expect(() =>
      parseTabularStatement(
        bytes(csv.replace(';0,00;', ';-1,00;')),
        'airbank_000000-1111111111_export.csv',
      ),
    ).toThrow(/poplatkem/);
  });

  it('reads CSOB preamble, Windows-1250, bank codes and card locations', () => {
    const csv =
      'ČSOB export\r\nčíslo účtu;datum zaúčtování;částka;měna;číslo protiúčtu;kód banky protiúčtu;jméno protistrany;zpráva;ID transakce\r\n000000-1111111111/9901;01.12.2026;-2,30;CZK;000000-2222222222;9902;;Místo: Kavárna Test;csob-test';
    const decoder = new TextDecoder('windows-1250');
    const chars = Array.from({ length: 256 }, (_, n) => decoder.decode(new Uint8Array([n])));
    const cp1250 = Uint8Array.from([...csv], (c) => chars.indexOf(c));
    const result = parseTabularStatement(cp1250, 'csob.csv');
    expect(result).toMatchObject({
      bank: 'csob',
      transactions: [
        expect.objectContaining({
          amount: -230,
          counterpartyAccount: '2222222222/9902',
          counterpartyName: 'Kavárna Test',
          bankTxId: 'csob-test',
        }),
      ],
    });
  });

  it('reads actual George column names and Excel date cells without floating-point cent loss', () => {
    const data = george([
      [
        'Test účet',
        '000000-1111111111/9901',
        new Date('2026-12-01T00:00:00Z'),
        'Obchod Test',
        '000000-2222222222',
        '9902',
        null,
        -0.29,
        'CZK',
        '00123',
        'Potraviny',
        'cs-test-1',
      ],
      [
        'Test účet',
        '000000-1111111111/9901',
        new Date('2026-12-02T00:00:00Z'),
        'Obchod Test',
        null,
        null,
        123.45,
        null,
        'CZK',
        null,
        null,
        'cs-test-2',
      ],
    ]);
    const result = parseTabularStatement(data, 'george.xlsx');
    expect(result).toMatchObject({
      bank: 'csas',
      periodFrom: '2026-12-01',
      periodTo: '2026-12-02',
      transactions: [
        expect.objectContaining({
          amount: -29,
          bookedAt: '2026-12-01',
          counterpartyAccount: '2222222222/9902',
          vs: '123',
          bankCategory: 'Potraviny',
        }),
        expect.objectContaining({ amount: 12345 }),
      ],
    });
    expect(statementFormat(data, 'george.xlsx')).toBe('xlsx');
  });

  it.each([
    RB_CSV.replace('-1234,56', '1,234'),
    RB_CSV.replace(';Poplatky', ';Chybějící sloupec'),
    RB_CSV.replace('0009;0,00', '0009;-1,00'),
    RB_CSV.replace('02.12.2026', '31.02.2026'),
    RB_CSV.replace('Měna účtu', 'Chybí měna'),
    RB_CSV.replace('Měna účtu;Číslo', 'Měna účtu;Měna účtu;Číslo'),
    RB_CSV + '\n03.12.2026;03.12.2026;000000-3333333333/9903;1,00;CZK;;;;;;',
    RB_CSV + '\n03.12.2026;03.12.2026;000000-1111111111/9901;1,00;EUR;;;;;;',
    RB_CSV + '\nrozbitý řádek',
  ])('rejects a malformed export as a whole', (csv) => {
    expect(() => parseTabularStatement(bytes(csv), 'rb.csv')).toThrow();
  });

  it('checks George summary rows and rejects blank or ambiguous amounts', () => {
    const row = [
      'Test účet',
      '000000-1111111111/9901',
      new Date('2026-12-01T00:00:00Z'),
      'Obchod Test',
      null,
      null,
      null,
      -1.23,
      'CZK',
    ];
    const total = [null, null, null, null, null, null, 0, 1.23];
    const count = [null, null, null, null, null, null, 'Transactions:', 1];
    expect(parseTabularStatement(george([row, total, count]), 'g.xlsx').transactions).toHaveLength(
      1,
    );
    expect(
      parseTabularStatement(george([row, total, count], true), 'g.xlsx').transactions,
    ).toHaveLength(1);
    expect(() =>
      parseTabularStatement(george([row, total, [...count.slice(0, 7), 2]]), 'g.xlsx'),
    ).toThrow(/součty/);
    for (const [incoming, outgoing] of [
      [null, null],
      [null, 1.23],
      [-1, null],
      [1, -1],
    ] as const) {
      const invalid = [...row];
      invalid[6] = incoming;
      invalid[7] = outgoing;
      expect(() => parseTabularStatement(george([invalid]), 'g.xlsx')).toThrow();
    }
  });

  it('rejects unrecognized/empty exports, unsafe amounts and fractional cents', () => {
    expect(() => parseTabularStatement(bytes('abc;def'), 'moneta.csv')).toThrow();
    expect(() => parseTabularStatement(bytes(RB_CSV.split('\r\n')[0]!), 'rb.csv')).toThrow();
    for (const n of [1.234, Number.MAX_SAFE_INTEGER]) {
      expect(() =>
        parseTabularStatement(
          george([
            ['Test', '000000-1111111111/9901', new Date('2026-12-01'), '', '', '', n, null, 'CZK'],
          ]),
          'g.xlsx',
        ),
      ).toThrow();
    }
  });

  it('rejects oversized XLSX archive entries before reading worksheets', () => {
    const data = george([
      [
        'Test účet',
        '000000-1111111111/9901',
        new Date('2026-12-01T00:00:00Z'),
        null,
        null,
        null,
        1,
        null,
        'CZK',
      ],
    ]);
    const view = new DataView(data.buffer);
    for (let i = 0; i < data.length - 46; i++) {
      if (view.getUint32(i, true) === 0x02014b50) {
        view.setUint32(i + 24, 60 * 1024 * 1024, true);
        break;
      }
    }
    expect(() => parseTabularStatement(data, 'g.xlsx')).toThrow(/rozbalení/);
  });

  it('rejects unterminated quotes, characters after quotes and excessive columns', () => {
    for (const csv of ['a;"unterminated', 'a;"value"bad', 'a;b"c', ';'.repeat(101)]) {
      expect(() => parseCsv(csv)).toThrow();
    }
    expect(statementFormat(bytes('not PDF'), 'vypis.pdf')).toBeNull();
    expect(statementFormat(bytes('<html>'), 'vypis.xlsx')).toBeNull();
  });

  it('rejects the Zonky tax report with a hint', () => {
    expect(() => parseTabularStatement(zonkyTax(), 'zonky.xlsx')).toThrow(
      /Daňový podklad Zonky .* proto se neimportuje/,
    );
  });
});
