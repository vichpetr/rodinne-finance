import { describe, expect, it } from 'vitest';
import { detectBank, parseStatement } from '../../src/statements';
import { parseAccount } from '../../src/statements/common';
import type { Line } from '../../src/statements/pdf';
import * as bankFixtures from './fixtures';
import { L } from './helpers';
import {
  allianzLetter,
  csobSecurities,
  csobTaxReport,
  fioTrading,
  fioTradingOperations,
  patria,
  portuHistory,
  rbCustody,
  rbCustodyOld,
  rbPortfolio,
  rbPortfolioPerformance,
  rbPortfolioTransactions,
  rentea,
} from './investment-fixtures';

const replaceLine = (lines: Line[], starts: string, replacement: Line | null) =>
  lines.flatMap((l) => (l.text.startsWith(starts) ? (replacement ? [replacement] : []) : [l]));

describe('detectBank for investment statements', () => {
  it.each([
    ['rentea', rentea],
    ['patria', patria],
    ['csob', csobSecurities],
    ['rb', rbPortfolio],
    ['rb', rbCustody],
  ] as const)('%s', (bank, lines) => expect(detectBank(lines)).toBe(bank));

  it('does not detect existing bank fixtures as the new providers', () => {
    const fixtures = Object.values(bankFixtures).filter(
      (f): f is Line[] => Array.isArray(f) && f.length > 0,
    );
    expect(fixtures.length).toBeGreaterThan(10);
    for (const lines of fixtures) {
      expect(['rentea', 'patria']).not.toContain(detectBank(lines));
    }
  });

  it('keeps a bank statement with a payment to the provider at its bank', () => {
    const payments = [
      L(1, 300, [60, 'Patria Finance, a.s.'], [300, '-1 000,00']),
      L(1, 290, [60, 'Patria Finance, a.s.'], [300, '-1 000,00']),
      L(1, 280, [60, 'Rentea penzijní společnost, a.s.'], [300, '-1 000,00']),
      L(1, 270, [60, 'Rentea penzijní společnost, a.s.'], [300, '-1 000,00']),
    ];
    expect(detectBank([...bankFixtures.partners, ...payments])).toBe('partners');
  });
});

describe('Rentea', () => {
  const st = parseStatement(rentea);
  it('reads the pension account state, funds, cash and fees', () => {
    expect(st).toMatchObject({
      bank: 'rentea',
      accountNumber: '1234567890/RENTEA',
      currency: 'CZK',
      periodFrom: '2025-12-31',
      periodTo: '2026-12-31',
      openingBalance: null,
      closingBalance: null,
      transactions: [],
    });
    expect(st.valuations).toEqual([
      {
        asOf: '2026-12-31',
        currency: 'CZK',
        value: 1525050,
        cash: 25000,
        costs: 14550,
        holdings: [
          {
            name: 'Akciový fond (AUF)',
            isin: null,
            units: '4000,2000',
            price: '1,2500',
            priceDate: '2026-12-31',
            value: 500025,
          },
          {
            name: 'Alternativní fond (ALTUF)',
            isin: null,
            units: '9999,2500',
            price: '1,0001',
            priceDate: '2026-12-31',
            value: 1000025,
          },
        ],
      },
    ]);
  });

  it('rejects a statement whose fund value does not match the pension units', () => {
    const broken = replaceLine(
      rentea,
      'ALTUF 0,00 Kč 10 000,25',
      L(2, 719.1, [122, 'ALTUF'], [307, '0,00 Kč'], [373, '10 000,00 Kč']),
    );
    expect(() => parseStatement(broken)).toThrow(/nesedí s přehledem penzijních jednotek/);
  });

  it('rejects a document without the account state', () => {
    expect(() => parseStatement(replaceLine(rentea, 'Ke dni ', null))).toThrow(/bez stavu účtu/);
  });
});

describe('Patria', () => {
  const st = parseStatement(patria);
  it('reads one snapshot per current account currency without conversion', () => {
    expect(st).toMatchObject({
      bank: 'patria',
      accountNumber: '12345678/PATRIA',
      currency: 'CZK',
      periodFrom: '2026-07-01',
      periodTo: '2026-09-30',
      transactions: [],
    });
    expect(st.valuations).toEqual([
      {
        asOf: '2026-09-30',
        currency: 'CZK',
        value: 1660025,
        cash: 150025,
        costs: null,
        holdings: [
          {
            name: 'TESTOVACÍ AKCIE A',
            isin: 'CZ0000000001',
            units: '10',
            price: '1000',
            priceDate: null,
            value: 1000000,
          },
          {
            name: 'TESTOVACÍ AKCIE B',
            isin: 'AT0000000002',
            units: '200',
            price: '25,5',
            priceDate: null,
            value: 510000,
          },
        ],
      },
      { asOf: '2026-09-30', currency: 'EUR', value: 1234, cash: 1234, costs: null, holdings: [] },
    ]);
  });

  it('rejects the account statement without the state page', () => {
    expect(() => parseStatement(patria.filter((l) => l.page === 2))).toThrow(
      /bez stavu evidenčního účtu/,
    );
  });

  it('rejects a currency section without its total', () => {
    expect(() => parseStatement(replaceLine(patria, 'Celkem 12,34', null))).toThrow(
      /Chybí součet účtu v EUR/,
    );
  });
});

describe('ČSOB securities account', () => {
  const st = parseStatement(csobSecurities);
  it('reads the portfolio state per currency of the securities', () => {
    expect(st).toMatchObject({
      bank: 'csob',
      accountNumber: '0012345678/CSOBCP',
      currency: 'CZK',
      statementNo: '7/2026',
      periodFrom: null,
      periodTo: '2026-09-30',
      transactions: [],
    });
    expect(st.valuations).toEqual([
      {
        asOf: '2026-09-30',
        currency: 'CZK',
        value: 350050,
        cash: null,
        costs: null,
        holdings: [
          {
            name: 'Testovací fond akciový',
            isin: 'BE0000000001',
            units: '1,2000',
            price: '2083,7500',
            priceDate: null,
            value: 250050,
          },
          {
            name: 'Testovací fond dluhopisový',
            isin: 'BE0000000002',
            units: '0,5000',
            price: '2000,0000',
            priceDate: null,
            value: 100000,
          },
        ],
      },
      {
        asOf: '2026-09-30',
        currency: 'EUR',
        value: 10000,
        cash: null,
        costs: null,
        holdings: [
          {
            name: 'Testovací fond eurový',
            isin: 'LU0000000003',
            units: '4,0000',
            price: '25,0000',
            priceDate: null,
            value: 10000,
          },
        ],
      },
    ]);
  });

  it('rejects a statement whose barcodes do not identify the account', () => {
    const other = csobSecurities.map((l) =>
      l.text.startsWith('>>') ? L(l.page, l.y, [47, '>>0000000001009999999902<<']) : l,
    );
    expect(() => parseStatement(other)).toThrow(/chybí identifikace účtu/);
    const stale = csobSecurities.map((l) =>
      l.text.startsWith('*') ? L(l.page, l.y, [365, '*0010012345678260101*']) : l,
    );
    expect(() => parseStatement(stale)).toThrow(/chybí identifikace účtu/);
  });

  it('keeps reading ordinary ČSOB account statements', () => {
    expect(parseStatement(bankFixtures.csob).valuations).toBeUndefined();
  });
});

describe('RB Portfolio Management', () => {
  it('reads the holdings statement in the reporting currency', () => {
    const st = parseStatement(rbPortfolio);
    expect(st).toMatchObject({
      bank: 'rb',
      accountNumber: '123456/RBPM',
      currency: 'CZK',
      periodTo: '2026-12-10',
      transactions: [],
    });
    expect(st.valuations).toEqual([
      {
        asOf: '2026-12-10',
        currency: 'CZK',
        value: 1400525,
        cash: null,
        costs: null,
        holdings: [
          {
            name: 'Testovací dluhopisový fond (USD) Acc',
            isin: 'LU0000000001',
            units: '10,5',
            price: '1000,5',
            priceDate: null,
            value: 1050525,
          },
          {
            name: 'Testovací akciový fond',
            isin: 'CZ0000000002',
            units: '3500',
            price: '1',
            priceDate: null,
            value: 350000,
          },
        ],
      },
    ]);
  });

  it('refuses cash accounts it cannot read yet', () => {
    const withCash = [...rbPortfolio];
    withCash.splice(
      withCash.findIndex((l) => l.text.startsWith('Stav hotovostních účtů')) + 1,
      0,
      L(1, 250, [22, 'Běžný účet'], [726, '100,00']),
    );
    expect(() => parseStatement(withCash)).toThrow(/s hotovostními účty/);
  });

  it('reads year-end and period-end values from the performance report', () => {
    const st = parseStatement(rbPortfolioPerformance);
    expect(st).toMatchObject({
      accountNumber: '123456/RBPM',
      periodFrom: '2024-06-07',
      periodTo: '2026-12-10',
    });
    expect(st.valuations?.map((v) => [v.asOf, v.value, v.holdings.length, v.cash])).toEqual([
      ['2024-12-31', 1200050, 0, null],
      ['2025-12-31', 1150000, 0, null],
      ['2026-12-10', 1400525, 0, null],
    ]);
  });

  it('says an empty transaction report has nothing to import', () => {
    expect(() => parseStatement(rbPortfolioTransactions)).toThrow(/žádnou transakci/);
    const withRow = [
      ...rbPortfolioTransactions.slice(0, -2),
      L(1, 380, [30, '1'], [61, '2.12.2026 10:00'], [156, 'Nákup']),
      ...rbPortfolioTransactions.slice(-2),
    ];
    expect(() => parseStatement(withRow)).toThrow(/s transakcemi zatím neumím/);
  });

  it('reads the custody report under the contract number', () => {
    const st = parseStatement(rbCustody);
    expect(st).toMatchObject({
      bank: 'rb',
      accountNumber: '7654321/RBPM',
      currency: 'CZK',
      statementNo: '1000001',
      periodTo: '2026-09-30',
    });
    expect(st.valuations).toEqual([
      {
        asOf: '2026-09-30',
        currency: 'CZK',
        value: 1050000,
        cash: null,
        costs: null,
        holdings: [
          {
            name: 'Testovací Dluhopisový fond',
            isin: 'LU0000000001',
            units: '10,5000',
            price: '50,0000',
            priceDate: null,
            value: 1050000,
          },
        ],
      },
    ]);
  });

  it('reads the older custody report with dot thousands', () => {
    const st = parseStatement(rbCustodyOld);
    expect(st.accountNumber).toBe('7654321/RBPM');
    expect(st.valuations?.[0]).toMatchObject({ asOf: '2022-12-30', value: 5878887 });
    expect(
      st.valuations?.[0]?.holdings.map((h) => [h.name, h.isin, h.units, h.price, h.value]),
    ).toEqual([
      ['Testovací svět', 'LU0000000002', '20,6900', '1665,0000', 3444885],
      ['Testovací globální Multi-Asset fond', 'LU0000000003', '77,2600', '13,9300', 2434002],
    ]);
  });

  it('keeps reading ordinary RB account statements', () => {
    expect(parseStatement(bankFixtures.rb).bank).toBe('rb');
  });
});

describe('Portu', () => {
  it('rejects the transaction history with a hint', () => {
    expect(detectBank(portuHistory)).toBeNull();
    expect(() => parseStatement(portuHistory)).toThrow(
      /Transakční historie Portu neobsahuje stav portfolia/,
    );
  });

  it('rejects other Portu documents as unsupported', () => {
    const other = portuHistory.filter((l) => !/^TRANSAKČNÍ|^HISTORIE/.test(l.text));
    expect(() => parseStatement(other)).toThrow(/Dokumenty Portu .* zatím neumím přečíst/);
  });

  it('keeps a bank statement with a payment to the provider at its bank', () => {
    const payment = L(1, 300, [60, 'WOOD Retail Investments a.s., platba'], [300, '-1 000,00']);
    expect(detectBank([...bankFixtures.partners, payment])).toBe('partners');
  });
});

describe('Fio obchodní účet', () => {
  it('reads the cash state of a statement without operations', () => {
    expect(detectBank(fioTrading)).toBe('fio');
    expect(parseStatement(fioTrading)).toMatchObject({
      bank: 'fio',
      official: true,
      accountNumber: parseAccount('000000-1234567890/2010'),
      currency: 'CZK',
      statementNo: '3/2026',
      periodFrom: '2026-07-01',
      periodTo: '2026-09-30',
      openingBalance: 1234,
      closingBalance: 1234,
      transactions: [],
    });
  });

  it('reads operations and holdings of the trading account', () => {
    const st = parseStatement(fioTradingOperations);
    expect(st).toMatchObject({
      accountNumber: parseAccount('000000-1234567890/2010'),
      openingBalance: 0,
      closingBalance: 0,
    });
    expect(st.summary).toBeUndefined();
    expect(
      st.transactions.map((t) => [
        t.bookedAt,
        t.amount,
        t.kind,
        t.message,
        t.counterpartyAccount,
        t.bankTxId,
      ]),
    ).toEqual([
      [
        '2026-08-31',
        -499950,
        'Nákup',
        'Nákup – TESTOVACÍ FOND CZK – CZ0000000009',
        null,
        '40000000001',
      ],
      [
        '2026-08-31',
        499950,
        'Převod z účtu - Fio banka 000000-1234',
        'Převod z účtu - Fio banka 000000-1234',
        '000000-1234/2010',
        '40000000002',
      ],
    ]);
    expect(st.valuations).toEqual([
      {
        asOf: '2026-09-30',
        currency: 'CZK',
        value: 450000,
        cash: 0,
        costs: null,
        holdings: [
          {
            name: 'TESTOVACÍ FOND CZK',
            isin: 'CZ0000000009',
            units: '3000',
            price: '1,5000',
            priceDate: '2026-10-01',
            value: 450000,
          },
        ],
      },
    ]);
  });

  it('refuses more currencies', () => {
    const twoCurrencies = [...fioTrading];
    twoCurrencies.splice(
      twoCurrencies.findIndex((l) => l.text === 'Souhrn za období'),
      0,
      L(1, 450, [24, 'EUR'], [178, '1,00'], [319, '1,00']),
    );
    expect(() => parseStatement(twoCurrencies)).toThrow(/více měnách/);
  });
});

describe('Documents that are not account statements', () => {
  it('explains the ČSOB tax report', () => {
    expect(() => parseStatement(csobTaxReport)).toThrow(/daňové přiznání za rok 2023/);
  });

  it('explains the Allianz annual letter', () => {
    expect(detectBank(allianzLetter)).toBeNull();
    expect(() => parseStatement(allianzLetter)).toThrow(/Výroční dopis Allianz/);
  });

  it('explains a scanned PDF without text', () => {
    expect(() => parseStatement([])).toThrow(/naskenovaný obrázek/);
  });
});

describe('ČSOB fund codes', () => {
  it('reads older statements with ČSOB codes and the score in one cell', () => {
    const lines = csobSecurities.map((l) =>
      l.cells[0]?.text === 'BE0000000001'
        ? L(
            l.page,
            l.y,
            [50, '770000000001                    6'],
            ...l.cells.slice(2).map((c) => [c.x, c.text] as [number, string]),
          )
        : l,
    );
    const holding = parseStatement(lines).valuations?.[0]?.holdings[0];
    expect(holding).toMatchObject({ name: 'Testovací fond akciový', isin: null, value: 250050 });
  });
});

describe('Patria older statements', () => {
  it('reads the market value column', () => {
    const older = patria.map((l) =>
      l.cells.some((c) => c.text === 'Ocenění')
        ? L(
            l.page,
            l.y,
            ...l.cells.map(
              (c) => [c.x, c.text === 'Ocenění' ? 'Tržní cena' : c.text] as [number, string],
            ),
          )
        : l,
    );
    expect(parseStatement(older).valuations?.[0]?.value).toBe(1660025);
    expect(parseStatement(older).valuations?.[0]?.holdings[0]?.price).toBe('1000');
  });
});
