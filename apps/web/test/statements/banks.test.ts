import { describe, expect, it } from 'vitest';
import { checkBalance, detectBank, parseStatement } from '../../src/statements';
import {
  airbank,
  amundi,
  conseq,
  conseqFooter,
  creditas,
  creditasEnglishHeader,
  creditasOld,
  creditasWithMovements,
  csas,
  csasExport,
  csasFeeOverview,
  csasMu,
  csasServiceFees,
  csob,
  fio,
  jt,
  jtAccount,
  jtCosts,
  revolut,
  revolutPnl,
  revolutTrading,
  jtEmpty,
  kb,
  mintos,
  moneta,
  partners,
  rb,
  rbNarrow,
  rbPsd,
} from './fixtures';
import { L } from './helpers';

/** Normalized synthetic account (000000- prefix dropped); built so the sensitive-data check is not confused. */
const synthetic = (number: string, bank: string) => `${number}/${bank}`;

describe('detectBank', () => {
  it.each([
    ['airbank', airbank],
    ['amundi', amundi],
    ['conseq', conseq],
    ['creditas', creditas],
    ['csas', csas],
    ['csob', csob],
    ['fio', fio],
    ['jt', jt],
    ['jt', jtAccount],
    ['jt', jtCosts],
    ['revolut', revolut],
    ['revolut', revolutTrading],
    ['revolut', revolutPnl],
    ['csas', csasMu],
    ['csas', csasFeeOverview],
    ['csas', csasExport],
    ['kb', kb],
    ['mintos', mintos],
    ['moneta', moneta],
    ['partners', partners],
    ['rb', rb],
  ] as const)('%s', (bank, lines) => expect(detectBank(lines)).toBe(bank));

  it('returns null for an unknown document', () => {
    expect(detectBank([L(1, 700, [10, 'Faktura'])])).toBeNull();
    expect(() => parseStatement([L(1, 700, [10, 'Faktura'])])).toThrow(/banku/);
  });
});

describe('Air Bank', () => {
  const st = parseStatement(airbank);
  it('reads the header', () => {
    expect(st).toMatchObject({
      bank: 'airbank',
      official: true,
      accountNumber: '1111111111/9901',
      currency: 'CZK',
      statementNo: '11',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-30',
      openingBalance: 100000,
      closingBalance: 19900,
    });
  });
  it('reads transactions and splits a fee into its own movement', () => {
    expect(st.transactions).toHaveLength(3);
    expect(st.transactions[0]).toMatchObject({
      bookedAt: '2026-11-05',
      valueAt: '2026-11-05',
      amount: 50000,
      counterpartyName: 'Jan Novák',
      counterpartyAccount: '2222222222/9902',
      kind: 'Příchozí úhrada',
      bankTxId: '100000000001',
    });
    expect(st.transactions[1]).toMatchObject({
      amount: -130000,
      counterpartyAccount: '3333333333/9903',
      vs: '123',
      ks: '558',
      message: 'Zálohy Platba zálohy',
    });
    expect(st.transactions[2]).toMatchObject({
      amount: -100,
      kind: 'Poplatek',
      bankTxId: '100000000002-poplatek',
    });
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('Air Bank zalomený typ pohybu', () => {
  const at = airbank.findIndex((l) => l.text.startsWith('06.11.2026 Trvalý příkaz'));
  const wrapped = [
    ...airbank.slice(0, at),
    L(
      1,
      342,
      [61, '06.11.2026'],
      [109, 'Zaplacení dluhu z'],
      [187, 'Air Bank'],
      [486, '-1 300,00'],
      [549, '1,00'],
    ),
    L(1, 331, [61, '07.11.2026'], [109, 'půjčených peněz'], [187, '000000-3333333333 / 9903']),
    L(1, 320, [109, '100000000002'], [325, 'Platba zálohy']),
    ...airbank.slice(at + 3),
  ];
  it('spojí typ a najde kód pod ním', () => {
    const st = parseStatement(wrapped);
    expect(st.transactions).toHaveLength(3);
    expect(st.transactions[1]).toMatchObject({
      bookedAt: '2026-11-06',
      valueAt: '2026-11-07',
      amount: -130000,
      kind: 'Zaplacení dluhu z půjčených peněz',
      counterpartyName: 'Air Bank',
      counterpartyAccount: '3333333333/9903',
      message: 'Platba zálohy',
      bankTxId: '100000000002',
    });
    expect(checkBalance(st).status).toBe('ok');
  });
  it('pohyb bez částky dál hlásí chybu a řekne, který to je', () => {
    const broken = wrapped.map((l) =>
      l.y === 342 ? L(1, 342, [61, '06.11.2026'], [109, 'Zaplacení dluhu z']) : l,
    );
    expect(() => parseStatement(broken)).toThrow(/06\.11\.2026 Zaplacení dluhu z/);
  });
});

describe('Air Bank starší výpisy', () => {
  it('pozná banku i podle patičky „Air Bank a. s.“', () => {
    const older = airbank.map((l) =>
      l.text.startsWith('Air Bank a.s.')
        ? L(1, 24, [255, 'Air Bank a. s. / Evropská 2690/17 / 160 00 Praha 6'])
        : l,
    );
    expect(detectBank(older)).toBe('airbank');
  });
  it('přečte výpis bez pohybů jako prázdný', () => {
    const empty = [
      ...airbank.slice(0, 5).map((l) => l),
      L(
        1,
        449,
        [60, 'Počáteční zůstatek:'],
        [206, '0,00'],
        [258, 'Připsáno na účet:'],
        [347, '0,00'],
      ),
      L(1, 431, [60, 'Konečný zůstatek:'], [206, '0,00'], [258, 'Odepsáno z účtu:'], [347, '0,00']),
      L(1, 24, [255, 'Air Bank a.s. / Evropská 2690/17 / 160 00 Praha 6']),
    ];
    const st = parseStatement(empty);
    expect(st).toMatchObject({
      bank: 'airbank',
      openingBalance: 0,
      closingBalance: 0,
      transactions: [],
    });
    expect(checkBalance(st).status).toBe('ok');
  });
  it('bez tabulky a s obraty dál hlásí chybu', () => {
    expect(() => parseStatement(airbank.filter((l) => !l.text.includes('Provedení')))).toThrow(
      /tabulka pohybů/,
    );
  });
});

describe('Česká spořitelna', () => {
  const st = parseStatement(csas);
  it('reads header and transactions, ignoring footer control lines', () => {
    expect(st).toMatchObject({
      accountNumber: '4444444444/9904',
      statementNo: '012',
      periodFrom: '2025-12-01',
      periodTo: '2025-12-31',
      openingBalance: 10000,
      closingBalance: 5000,
    });
    expect(st.transactions).toEqual([
      expect.objectContaining({
        bookedAt: '2025-12-01',
        amount: -105000,
        counterpartyAccount: '5555555555/9905',
        vs: '77',
        message: 'Nájem prosinec',
        kind: 'Tuzemská odchozí úhrada',
      }),
      expect.objectContaining({
        amount: 100000,
        counterpartyName: 'Eva Testová',
        message: 'Platba za služby',
      }),
    ]);
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('Česká spořitelna – ceny za služby a výpis poplatků', () => {
  it('sums itemized service prices, skips zero ones and ignores the execution date line', () => {
    const st = parseStatement(csasServiceFees);
    expect(st.transactions).toEqual([
      expect.objectContaining({
        bookedAt: '2025-01-12',
        amount: 6000,
        counterpartyAccount: '6666666666/9906',
        counterpartyName: 'Eva Testová',
      }),
      expect.objectContaining({
        bookedAt: '2025-03-31',
        amount: -1000,
        kind: 'Ceny za služby',
        message: 'Cena za vedení účtu Výběr z bankomatu',
      }),
    ]);
    expect(checkBalance(st).status).toBe('ok');
  });

  it('reads the yearly fee overview as a summary without period or movements', () => {
    expect(parseStatement(csasFeeOverview)).toMatchObject({
      bank: 'csas',
      accountNumber: '4444444444/9904',
      periodFrom: null,
      periodTo: null,
      openingBalance: null,
      closingBalance: null,
      transactions: [],
      summary:
        'Výpis poplatků 01.01.2025 – 31.12.2025: zaplacené poplatky 1 200,00 Kč, zaplacené úroky 0,00 Kč, připsané úroky 0,00 Kč',
    });
  });
});

describe('Česká spořitelna – export transakční historie', () => {
  it('reads movements across pages, symbols and card details, skipping zero items', () => {
    const st = parseStatement(csasExport);
    expect(st).toMatchObject({
      bank: 'csas',
      official: false,
      accountNumber: '4444444444/9904',
      periodFrom: '2026-11-01',
      periodTo: '2026-12-16',
      openingBalance: 100000,
      closingBalance: 150000,
    });
    expect(st.transactions).toEqual([
      expect.objectContaining({
        bookedAt: '2026-12-11',
        amount: -120000,
        counterpartyName: 'Domov Test',
        counterpartyAccount: '35-5555555555/9905',
        kind: 'Trvalý příkaz',
        message: 'Nájem prosinec',
        vs: '77',
        ks: '308',
        ss: '9',
        bankTxId: 'TEST0001',
      }),
      expect.objectContaining({
        bookedAt: '2026-12-07',
        amount: -30000,
        counterpartyName: 'Obchod Test',
        counterpartyAccount: null,
        kind: 'Platba kartou',
        message: null,
        ks: '1178',
      }),
      expect.objectContaining({
        bookedAt: '2026-11-20',
        amount: 200000,
        counterpartyName: 'Eva Testová',
        kind: 'Příchozí úhrada',
        bankTxId: 'TEST0003',
      }),
    ]);
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('Fio', () => {
  const st = parseStatement(fio);
  it('reads the movement overview with split amounts and accounts', () => {
    expect(st).toMatchObject({
      official: false,
      accountNumber: synthetic('7777777777', '2010'),
      openingBalance: 137609,
      closingBalance: 100000,
      periodFrom: '2024-01-01',
      periodTo: '2024-12-31',
    });
    expect(st.transactions[0]).toMatchObject({
      bookedAt: '2024-07-24',
      amount: 122391,
      counterpartyAccount: '8888888888/9908',
      message: 'Jan Novák',
      kind: 'Okamžitá příchozí platba',
    });
    expect(st.transactions[1]).toMatchObject({
      amount: -160000,
      counterpartyAccount: null,
      message: 'Nákup: OBCHOD, dne 1.5.2024 | Nákup: OBCHOD',
      kind: 'Karetní transakce',
    });
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('KB', () => {
  const st = parseStatement(kb);
  it('reads labelled fields across lines and pages', () => {
    expect(st).toMatchObject({
      official: false,
      accountNumber: synthetic('1212121212', '0100'),
      periodTo: '2026-12-11',
    });
    expect(st.transactions).toHaveLength(3);
    expect(st.transactions[0]).toMatchObject({
      bookedAt: '2026-06-30',
      amount: 4,
      counterpartyName: 'Komerční banka',
      bankTxId: '213669493684187.000001',
      bankCategory: 'Ostatní',
    });
    expect(st.transactions[1]).toMatchObject({
      amount: -168900,
      counterpartyAccount: '1313131313/9909',
      message: 'OBJEDNAVKA 123 NA ESHOP.CZ',
      vs: '123',
      ks: '308',
      bankTxId: 'RX3B9BBQH1040EGX',
      bankCategory: 'Nákupy',
    });
    expect(st.transactions[2]).toMatchObject({
      amount: 5000000,
      counterpartyName: 'Jan Novák',
      counterpartyAccount: '1414141414/9910',
    });
    expect(checkBalance(st).status).toBe('unknown');
  });
});

describe('Moneta', () => {
  const st = parseStatement(moneta);
  it('reads debit and credit columns and symbols by row', () => {
    expect(st).toMatchObject({
      accountNumber: synthetic('1515151515', '0600'),
      statementNo: '2022/9',
      periodFrom: '2022-09-01',
      periodTo: '2022-09-30',
      openingBalance: 62433,
      closingBalance: 130033,
    });
    expect(st.transactions).toEqual([
      expect.objectContaining({
        amount: 100000,
        counterpartyAccount: '1616161616/9911',
        counterpartyName: 'Firma s.r.o.',
        vs: '1810600061',
        ss: '21081101',
        message: 'AV: Splátka úvěru',
        valueAt: '2022-09-01',
      }),
      expect.objectContaining({ bookedAt: '2022-09-13', amount: -32400, vs: null, ks: null }),
    ]);
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('Creditas', () => {
  it('reads a statement without movements', () => {
    const st = parseStatement(creditas);
    expect(st).toMatchObject({
      bank: 'creditas',
      accountNumber: synthetic('1234567890', '9902'),
      statementNo: '11/2026',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-30',
      openingBalance: 102753,
      closingBalance: 102753,
      transactions: [],
    });
    expect(checkBalance(st).status).toBe('ok');
  });

  it('reads movements: transfer, card payment over a page break, loan repayment', () => {
    const st = parseStatement(creditasWithMovements);
    expect(checkBalance(st).status).toBe('ok');
    expect(st.transactions).toEqual([
      expect.objectContaining({
        bookedAt: '2026-11-03',
        valueAt: null,
        amount: 250000,
        kind: 'Příchozí úhrada',
        bankTxId: '1000000001',
        counterpartyAccount: synthetic('2222222222', '0800'),
        counterpartyName: 'Karel Testovací',
        vs: '12345',
        message: 'Okamžitá platba',
      }),
      expect.objectContaining({
        bookedAt: '2026-11-05',
        valueAt: '2026-11-04',
        amount: -31750,
        bankTxId: '1000000002',
        counterpartyAccount: null,
        counterpartyName: 'Testovací obchod',
        message: 'Dublin IRL -12,70 EUR Kurz 25,0000 CZK/EUR',
      }),
      expect.objectContaining({
        bookedAt: '2026-11-20',
        amount: -300000,
        kind: 'Splátka úroku',
        bankTxId: '1000000003',
        counterpartyName: 'Banka CREDITAS',
        message: 'Úhrada úroků z úvěru 999',
      }),
    ]);
  });
});

describe('Creditas – starší výpisy', () => {
  it('reads the half-English table header of late 2020 like the current one', () => {
    expect(parseStatement(creditasEnglishHeader).transactions).toEqual(
      parseStatement(creditasWithMovements).transactions,
    );
  });

  it('reads the layout used until October 2020', () => {
    const st = parseStatement(creditasOld);
    expect(st).toMatchObject({
      accountNumber: synthetic('1234567890', '9902'),
      statementNo: '10/2020',
      periodFrom: '2020-10-01',
    });
    expect(checkBalance(st).status).toBe('ok');
    expect(st.transactions).toEqual([
      expect.objectContaining({
        bookedAt: '2020-10-02',
        amount: 100000,
        kind: 'Příchozí úhrada',
        bankTxId: '1000000004',
        counterpartyAccount: synthetic('2222222222', '0800'),
        counterpartyName: 'Karel Testovací',
        vs: '77',
        message: 'Splátka',
      }),
      expect.objectContaining({
        bookedAt: '2020-10-31',
        amount: 50,
        kind: 'Úrok',
        bankTxId: '1000000005',
        counterpartyName: 'Banka CREDITAS',
        message: 'Úrok z kladného zůstatku',
      }),
    ]);
  });
});

describe('Partners', () => {
  const st = parseStatement(partners);
  it('groups record lines by vertical gaps', () => {
    expect(st).toMatchObject({
      accountNumber: '1818181818/6363',
      periodFrom: '2026-10-13',
      periodTo: '2026-12-11',
      openingBalance: 0,
      closingBalance: 180569,
    });
    expect(st.transactions).toEqual([
      expect.objectContaining({
        bookedAt: '2026-12-11',
        amount: 180000,
        kind: 'Příchozí platba',
        counterpartyName: 'Eva Testová',
        counterpartyAccount: '1919191919/6363',
        bankTxId: '01a26444-99e3-7c41-80e2-6f10de1b5644',
      }),
      expect.objectContaining({
        bookedAt: '2026-11-30',
        valueAt: '2026-12-01',
        amount: 670,
        kind: 'Úroky',
      }),
      expect.objectContaining({ bookedAt: '2026-11-04', amount: -101, kind: 'Odchozí platba' }),
    ]);
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('Raiffeisenbank', () => {
  const st = parseStatement(rb);
  it('reads three-row records, continuation lines and fees', () => {
    expect(st).toMatchObject({
      accountNumber: synthetic('2121212121', '5500'),
      statementNo: '11',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-30',
      openingBalance: 10000,
      closingBalance: 6100,
    });
    expect(st.transactions).toHaveLength(3);
    expect(st.transactions[0]).toMatchObject({
      amount: -2900,
      bankCategory: 'Poplatek',
      kind: 'Vedení účtu',
      ks: '898',
      bankTxId: '9839290998',
    });
    expect(st.transactions[0]!.message).toContain('Přímé bankovnictví');
    expect(st.transactions[1]).toMatchObject({
      amount: -500,
      vs: '55',
      counterpartyAccount: '2222222222/9913',
      counterpartyName: 'Jan Novák',
      message: 'Děkuji',
    });
    expect(st.transactions[2]).toMatchObject({ amount: -500, kind: 'Poplatek' });
    expect(checkBalance(st).status).toBe('ok');
  });
  it('reads the period from the layout used before 2025', () => {
    const older = rb.map((line) =>
      line.text.startsWith('Pořadové')
        ? {
            ...line,
            text: 'poř. č. 11 za období 1.11.2024 - 30.11.2024',
            cells: [{ x: 371, text: 'poř. č. 11 za období 1.11.2024 - 30.11.2024' }],
          }
        : line,
    );
    expect(parseStatement(older)).toMatchObject({
      statementNo: '11',
      periodFrom: '2024-11-01',
      periodTo: '2024-11-30',
    });
  });
});

describe('Raiffeisenbank – starší výpisy', () => {
  it('reads the PSD statement used until 2018', () => {
    expect(detectBank(rbPsd)).toBe('rb');
    const st = parseStatement(rbPsd);
    expect(st).toMatchObject({
      bank: 'rb',
      accountNumber: synthetic('2121212121', '5500'),
      currency: 'CZK',
      periodFrom: '2018-01-01',
      periodTo: '2018-01-31',
      openingBalance: 10000,
      closingBalance: 109000,
    });
    expect(st.transactions).toHaveLength(4);
    expect(st.transactions[0]).toMatchObject({
      bookedAt: '2018-01-03',
      amount: 100000,
      counterpartyAccount: synthetic('2222222222', '0100'),
      counterpartyName: 'Firma s.r.o.',
      vs: '20180001',
      kind: 'Příchozí platba',
      bankTxId: '3100000001',
      message: 'Faktura',
    });
    expect(st.transactions[1]).toMatchObject({
      bookedAt: '2018-01-05',
      valueAt: '2017-12-30',
      amount: -600,
      counterpartyAccount: null,
      counterpartyName: null,
      ks: '1178',
      kind: 'Platba kartou',
    });
    expect(st.transactions[1]!.message).toContain('OBCHOD, PRAHA');
    expect(st.transactions[2]).toMatchObject({ amount: -200, ks: '558', message: 'záloha' });
    expect(st.transactions[3]).toMatchObject({ amount: -200, kind: 'Poplatek' });
    expect(checkBalance(st).status).toBe('ok');
  });

  it('reads a PSD fee under the Poplatek heading', () => {
    const moved = rbPsd.map((l) =>
      l.text.startsWith('3100000002')
        ? L(
            1,
            438,
            [24, '3100000002'],
            [81, 'Trvalý převod'],
            [223, 'záloha'],
            [421, '0558'],
            [488, '-2.00'],
          )
        : l,
    );
    const st = parseStatement(moved);
    expect(st.transactions).toHaveLength(4);
    expect(st.transactions[3]).toMatchObject({ amount: -200, kind: 'Poplatek' });
    expect(checkBalance(st).status).toBe('ok');
  });

  it('keeps a separately extracted currency with its amount', () => {
    const split = rb.map((l) =>
      l.text.includes('-29.00 CZK')
        ? L(
            1,
            464,
            [38, '30. 11. 2026'],
            [100, 'Poplatek'],
            [208, 'Vedení účtu'],
            [516, '-29.00'],
            [545, 'CZK'],
          )
        : l,
    );
    const st = parseStatement(split);
    expect(st.transactions[0]).toMatchObject({ amount: -2900, currency: 'CZK' });
    expect(checkBalance(st).status).toBe('ok');
  });

  it('reads an empty PSD month without a table', () => {
    const empty = rbPsd
      .filter((l) => l.y > 520)
      .map((l) =>
        l.text.startsWith('Konečný') ? L(1, 633, [29, 'Konečný zůstatek'], [256, '100.00']) : l,
      );
    expect(parseStatement(empty)).toMatchObject({ transactions: [], closingBalance: 10000 });
  });

  it('splits a fee next to the amount, skips the print stamp and joins a wrapped category', () => {
    const st = parseStatement(rbNarrow);
    expect(st.transactions).toHaveLength(4);
    expect(st.transactions[0]).toMatchObject({
      amount: -100,
      counterpartyAccount: synthetic('3333333333', '5500'),
      counterpartyName: 'Jan Novák',
    });
    expect(st.transactions[1]).toMatchObject({ amount: -19, kind: 'Poplatek' });
    expect(st.transactions[2]).toMatchObject({
      bookedAt: '2021-01-13',
      valueAt: '2021-01-11',
      amount: -150000,
      bankCategory: 'Výběr hotovosti z bankomatu',
      ks: '1178',
      bankTxId: '4000000002',
    });
    expect(st.transactions[3]).toMatchObject({
      amount: 248200,
      counterpartyName: 'Firma s.r.o.',
      bankTxId: '4000000003',
      message: null,
    });
    expect(checkBalance(st).status).toBe('ok');
  });
});

describe('Conseq', () => {
  const st = parseStatement(conseq);
  it('reads the portfolio value, funds, cash and costs', () => {
    expect(st).toMatchObject({
      bank: 'conseq',
      accountNumber: '1234567890/CONSEQ',
      currency: 'CZK',
      periodFrom: '2026-07-01',
      periodTo: '2026-09-30',
      openingBalance: null,
      closingBalance: null,
      transactions: [],
    });
    expect(st.valuations).toEqual([
      {
        asOf: '2026-09-30',
        currency: 'CZK',
        value: 1510050,
        cash: 10050,
        costs: 8025,
        holdings: [
          {
            name: 'Testovací fond A (CZK)',
            isin: 'CZ0000000001',
            units: '6666,6667',
            price: '1,5000',
            priceDate: '2026-09-30',
            value: 1000000,
          },
          {
            name: 'Testovací fond B (EUR)',
            isin: 'LU0000000002',
            units: '100',
            price: '2,0000',
            priceDate: '2026-09-29',
            value: 500000,
          },
        ],
      },
    ]);
  });

  it('reads older statements without the cash total and portfolio return', () => {
    const older = conseq
      .filter(
        (l) =>
          !l.text.startsWith('Peněžní zůstatky celkem:') &&
          !l.text.startsWith('Zhodnocení portfolia'),
      )
      .concat(
        L(1, 281, [37, 'Přehled pohybů na peněžním účtu za období od 1.7.2026 do 30.9.2026']),
        L(1, 256, [37, 'Účet CZK'], [347, 'Počáteční zůstatek:'], [491, '25,07'], [515, 'CZK']),
      )
      .sort((a, b) => a.page - b.page || b.y - a.y);
    const old = parseStatement(older);
    expect(old).toMatchObject({ periodFrom: '2026-07-01', periodTo: '2026-09-30' });
    expect(old.valuations?.[0]).toMatchObject({ value: 1510050, cash: 10050 });
  });

  it('reads the 2017 layout with currencies in separate cells and no price date', () => {
    const old = parseStatement([
      L(1, 610, [37, 'Číslo smlouvy / název účtu:'], [176, '1234567890 / Sporeni - test']),
      L(
        1,
        527,
        [39, 'Celková hodnota portfolia k datu 30.6.2017:'],
        [493, '1 001,21'],
        [549, 'CZK'],
      ),
      L(1, 485, [39, 'Stav investičního účtu k datu 30.6.2017']),
      L(1, 471, [230, 'Počet'], [275, 'Cena / ks'], [519, 'Tržní hodnota']),
      L(1, 461, [40, 'ISIN']),
      L(1, 448, [40, 'Testovací fond A'], [424, 'CZK/CZK']),
      L(
        1,
        442,
        [201, '800,0000'],
        [283, '1,2500'],
        [343, '1 000,00'],
        [387, 'CZK'],
        [502, '1 000,00'],
        [546, 'CZK'],
      ),
      L(1, 437, [40, 'CZ0000000001 Podílový list'], [434, '1,0000']),
      L(1, 422, [312, 'Fondy fondů smíšené celkem:'], [497, '1 000,00'], [546, 'CZK']),
      L(1, 384, [39, 'Peněžní zůstatky'], [372, 'Zůstatek']),
      L(1, 362, [425, 'CZK/CZK']),
      L(1, 355, [363, '1,21'], [384, 'CZK'], [520, '1,21'], [542, 'CZK']),
      L(1, 331, [40, 'Celková hodnota portfolia :'], [491, '1 001,21'], [545, 'CZK']),
      ...conseqFooter(1),
    ]);
    expect(old.valuations).toEqual([
      {
        asOf: '2017-06-30',
        currency: 'CZK',
        value: 100121,
        cash: 121,
        costs: null,
        holdings: [
          {
            name: 'Testovací fond A',
            isin: 'CZ0000000001',
            units: '800,0000',
            price: '1,2500',
            priceDate: null,
            value: 100000,
          },
        ],
      },
    ]);
  });

  it('rejects other Conseq documents', () => {
    expect(() =>
      parseStatement(conseq.filter((l) => !l.text.startsWith('Celková hodnota portfolia k datu'))),
    ).toThrow(/bez hodnoty portfolia/);
  });
});

describe('ČSOB', () => {
  const st = parseStatement(csob);
  it('reads the header and balances', () => {
    expect(st).toMatchObject({
      bank: 'csob',
      accountNumber: synthetic('1111111111', '9901'),
      statementNo: '2026/11',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-30',
      openingBalance: 100000,
      closingBalance: 144900,
    });
    expect(checkBalance(st)).toEqual({ status: 'ok', difference: 0 });
  });

  it('reads movements with symbols, card details and value dates', () => {
    expect(st.transactions).toEqual([
      expect.objectContaining({
        bookedAt: '2026-11-03',
        amount: 50000,
        counterpartyName: 'JAN NOVÁK',
        counterpartyAccount: synthetic('2222222222', '9902'),
        ks: '968',
        kind: 'Bezhotovostní převod EB',
        bankTxId: '101',
      }),
      expect.objectContaining({
        bookedAt: '2026-11-05',
        amount: -80100,
        counterpartyAccount: null,
        vs: '405000309',
        ks: '1178',
        ss: '2503106429',
        message: 'Místo: Kavarna Test Praha 8 | Částka: 801 CZK 03.11.2026',
      }),
      expect.objectContaining({
        bookedAt: '2026-11-16',
        valueAt: '2026-11-17',
        amount: -25000,
        counterpartyAccount: synthetic('3333333333', '9903'),
        vs: '1066120953',
        ks: '308',
        message: 'OBJEDNAVKA TEST',
      }),
      expect.objectContaining({
        bookedAt: '2026-11-30',
        amount: 100000,
        counterpartyName: 'Firma s.r.o.',
        vs: '2026',
        ss: '7',
      }),
    ]);
  });
});

describe('Amundi', () => {
  const st = parseStatement(amundi);
  it('reads the funds by currency with ISINs from the list', () => {
    expect(st).toMatchObject({
      bank: 'amundi',
      accountNumber: '1234567890/AMUNDI',
      periodTo: '2026-12-11',
      transactions: [],
    });
    expect(st.valuations).toEqual([
      {
        asOf: '2026-12-11',
        currency: 'CZK',
        value: 1300000,
        cash: null,
        costs: null,
        holdings: [
          {
            name: 'Testovací fond Akcie CZK Capitalisation',
            isin: 'LU0000000003',
            units: '10,0000',
            price: '1000,0000',
            priceDate: '2026-12-10',
            value: 1000000,
          },
          {
            name: 'Druhý fond',
            isin: 'CZ0000000001',
            units: '2000,0000',
            price: '1,5000',
            priceDate: '2026-11-30',
            value: 300000,
          },
        ],
      },
      {
        asOf: '2026-12-11',
        currency: 'USD',
        value: 10000,
        cash: null,
        costs: null,
        holdings: [
          {
            name: 'Dolarový fond A acc - USD',
            isin: 'LU0000000002',
            units: '5,0000',
            price: '20,0000',
            priceDate: '2026-12-10',
            value: 10000,
          },
        ],
      },
    ]);
  });
});

describe('Mintos', () => {
  it('reads portfolios and cash as one snapshot', () => {
    const st = parseStatement(mintos);
    expect(st).toMatchObject({
      bank: 'mintos',
      accountNumber: '12345678/MINTOS',
      currency: 'EUR',
      periodFrom: '2026-04-01',
      periodTo: '2026-06-30',
    });
    expect(st.valuations).toEqual([
      {
        asOf: '2026-06-30',
        currency: 'EUR',
        value: 122050,
        cash: 2000,
        costs: 46,
        holdings: [
          {
            name: 'MINTOS CORE PORTFOLIO – High-Yield',
            isin: null,
            units: null,
            price: null,
            priceDate: '2026-06-30',
            value: 120050,
          },
        ],
      },
    ]);
  });

  it('rejects a statement whose portfolios do not match the account total', () => {
    const broken = mintos.map((l) =>
      l.text.startsWith('Total EUR')
        ? L(6, 838, [30, 'Total'], [210, 'EUR'], [302, '292'], [392, '1,000.00'], [463, '1,190.00'])
        : l,
    );
    expect(() => parseStatement(broken)).toThrow(/nesedí s jistinou/);
  });
});

describe('J&T Banka', () => {
  it('reads holdings, cash and cash movements of the portfolio', () => {
    const st = parseStatement(jt);
    expect(st).toMatchObject({
      bank: 'jt',
      accountNumber: '12345678/JTBANK',
      currency: 'CZK',
      periodFrom: '2026-03-01',
      periodTo: '2026-03-31',
      openingBalance: 50000,
      closingBalance: 115025,
    });
    expect(checkBalance(st)).toEqual({ status: 'ok', difference: 0 });
    expect(st.valuations).toEqual([
      {
        asOf: '2026-03-31',
        currency: 'CZK',
        value: 3015025,
        cash: 115025,
        costs: null,
        holdings: [
          {
            name: 'Alfa Strojírny a.s.',
            isin: 'CZ0000000018',
            units: '20',
            price: '1000,00',
            priceDate: null,
            value: 2000000,
          },
          {
            name: 'BETA NÁPOJE',
            isin: 'CZ0000000026',
            units: '30',
            price: '300,00',
            priceDate: null,
            value: 900000,
          },
        ],
      },
    ]);
    expect(
      st.transactions.map((t) => [t.bookedAt, t.valueAt, t.amount, t.kind, t.bankTxId, t.message]),
    ).toEqual([
      ['2026-03-02', '2026-03-02', 1000000, 'Vklad klienta', 'PL:111', null],
      [
        '2026-03-04',
        '2026-03-02',
        -924975,
        'Nákup',
        'TOP:222, 333/1',
        'BETA NÁPOJE 30 ks CZ0000000026 poplatek / daň 99,75 CZK / -',
      ],
      [
        '2026-03-20',
        '2026-03-10',
        8500,
        'Dividenda',
        'TOP:444/1',
        'Alfa Strojírny a.s. 20 ks CZ0000000018 poplatek / daň - / 15,00 CZK',
      ],
      [
        '2026-03-11',
        '2026-03-09',
        -100,
        'Poplatek - evidence inv. Nástrojů',
        'TOP:555/1',
        'poplatek / daň 0,83 CZK / 0,17 CZK za 02/2026',
      ],
      ['2026-03-25', '2026-03-25', -18400, 'Výběr klienta', 'PL:666', null],
    ]);
  });

  it('reads an empty portfolio without movements', () => {
    const st = parseStatement(jtEmpty);
    expect(st).toMatchObject({ openingBalance: 0, closingBalance: 0, transactions: [] });
    expect(st.valuations).toEqual([
      { asOf: '2025-08-31', currency: 'CZK', value: 0, cash: 0, costs: null, holdings: [] },
    ]);
  });

  it('accepts the yearly cost overview without values', () => {
    const st = parseStatement(jtCosts);
    expect(st).toMatchObject({
      accountNumber: '12345678/JTBANK',
      periodFrom: '2025-01-01',
      periodTo: '2025-12-31',
      transactions: [],
      summary: 'Přehled nákladů a pobídek: náklady celkem 12,00 CZK',
    });
    expect(st.valuations).toBeUndefined();
  });

  it('reads a current account statement', () => {
    const st = parseStatement(jtAccount);
    expect(st).toMatchObject({
      bank: 'jt',
      accountNumber: '6666666666/9910',
      currency: 'CZK',
      statementNo: '2/2026',
      periodFrom: '2026-03-01',
      periodTo: '2026-03-31',
      openingBalance: 100,
      closingBalance: 5100,
    });
    expect(checkBalance(st)).toEqual({ status: 'ok', difference: 0 });
    expect(
      st.transactions.map((t) => [
        t.bookedAt,
        t.valueAt,
        t.amount,
        t.kind,
        t.counterpartyAccount,
        t.counterpartyName,
        t.vs,
        t.message,
      ]),
    ).toEqual([
      [
        '2026-03-13',
        '2026-03-13',
        50000,
        'Příchozí úhrada tuzemská',
        '7777777777/9907',
        'JAN NOVÁK',
        null,
        'Okamžitá platba realizovaná 13. 03. 2026',
      ],
      [
        '2026-03-13',
        '2026-03-13',
        -45000,
        'Investování - nákup',
        '0001234567.0001/5800',
        'J&T BANKA, a.s.',
        null,
        null,
      ],
      [
        '2026-03-27',
        '2026-03-27',
        10000,
        'Příchozí úhrada tuzemská',
        '0001234567.0001/5800',
        'J&T BANKA, a.s.',
        '100012345',
        null,
      ],
      [
        '2026-03-30',
        '2026-03-30',
        -10000,
        'Odchozí úhrada tuzemská',
        '7777777777/9907',
        null,
        null,
        null,
      ],
    ]);
  });

  it('rejects a statement whose movements do not match the cash balance', () => {
    const broken = jt.filter((l) => !l.text.startsWith('25.03.2026'));
    expect(checkBalance(parseStatement(broken)).status).toBe('mismatch');
  });
});

describe('Revolut', () => {
  it('reads all account sections of a one-currency statement', () => {
    const st = parseStatement(revolut);
    expect(st).toMatchObject({
      bank: 'revolut',
      accountNumber: 'XX00TEST00000000000001-EUR/REVOLUT',
      currency: 'EUR',
      periodFrom: '2019-03-01',
      periodTo: '2026-12-15',
      openingBalance: 0,
      closingBalance: 7500,
    });
    expect(checkBalance(st)).toEqual({ status: 'ok', difference: 0 });
    expect(
      st.transactions.map((t) => [
        t.bookedAt,
        t.amount,
        t.currency,
        t.kind,
        t.counterpartyName,
        t.counterpartyAccount,
        t.message,
      ]),
    ).toEqual([
      [
        '2019-07-22',
        110000,
        'EUR',
        'Směna měn',
        'Směněno na EUR',
        null,
        'Směněno na EUR · 27 500,00 CZK',
      ],
      [
        '2019-07-23',
        -1000,
        'EUR',
        null,
        'EVA NOVÁ',
        null,
        'Převod pro uživatele EVA NOVÁ · Reference: Oběd',
      ],
      ['2019-07-24', -100000, 'EUR', 'Platba kartou', 'Obchod Alfa, Město', null, 'Obchod Alfa'],
      [
        '2022-01-05',
        2500,
        'EUR',
        null,
        'FIRMA AS',
        'XX00TEST00000000000003',
        'Platba od FIRMA AS · Reference: Withdrawal',
      ],
      [
        '2026-12-14',
        -4000,
        'EUR',
        'Platba kartou',
        'Beta, Inc., Web',
        null,
        'Služba Beta · Kurz Revolutu 1,00€ = 1,07$ (kurz ECB * 1,00€ = 1,08$) (42,80$)',
      ],
    ]);
  });
});

describe('Revolut – akcie', () => {
  it('reads positions, cash and cash movements of the trading account', () => {
    const st = parseStatement(revolutTrading);
    expect(st).toMatchObject({
      bank: 'revolut',
      accountNumber: '12345678-USD/REVOLUT',
      currency: 'USD',
      periodFrom: '2019-10-08',
      periodTo: '2026-12-15',
      openingBalance: 0,
      closingBalance: 525,
    });
    expect(checkBalance(st)).toEqual({ status: 'ok', difference: 0 });
    expect(st.valuations).toEqual([
      {
        asOf: '2026-12-15',
        currency: 'USD',
        value: 120575,
        cash: 525,
        costs: null,
        holdings: [
          {
            name: 'Alfa Corp',
            isin: 'US0000000018',
            units: '10',
            price: '100.05',
            priceDate: null,
            value: 100050,
          },
          {
            name: 'Beta Software Inc',
            isin: 'US0000000026',
            units: '2',
            price: '100',
            priceDate: null,
            value: 20000,
          },
        ],
      },
    ]);
    expect(st.transactions.map((t) => [t.bookedAt, t.amount, t.kind, t.message])).toEqual([
      ['2019-10-08', 150000, 'Cash top-up', null],
      ['2019-10-09', -100123, 'Trade - Market', 'ALFA nákup 10 ks za US$100 poplatky US$1.23'],
      ['2019-10-10', 34999, 'Trade - Market', 'BETA prodej 3.5 ks za US$100.00 poplatky US$0.01'],
      ['2019-10-31', -2, 'Custody fee', null],
      ['2020-02-14', 424, 'Dividend', 'ALFA'],
      ['2024-06-25', -84773, 'Cash withdrawal', null],
    ]);
    expect(new Set(st.transactions.map((t) => t.bankTxId)).size).toBe(6);
  });

  it('keeps the profit and loss statement as a summary', () => {
    const st = parseStatement(revolutPnl);
    expect(st).toMatchObject({
      accountNumber: '12345678-USD/REVOLUT',
      periodTo: '2026-12-14',
      transactions: [],
      summary:
        'Zisky a ztráty: výnosy z prodejů US$1,000.00, hrubý zisk US$100.00, ostatní příjmy (dividendy) US$4.24',
    });
  });
});

describe('Česká spořitelna – majetkový účet', () => {
  const st = parseStatement(csasMu);
  it('reads orders and fees without bank movements', () => {
    expect(st).toMatchObject({
      bank: 'csas',
      accountNumber: '7654321/CSAS-MU',
      periodFrom: '2026-07-01',
      periodTo: '2026-10-02',
      openingBalance: null,
      closingBalance: null,
      transactions: [],
    });
    expect(st.trades).toEqual([
      {
        date: '2026-07-07',
        kind: 'Pravidelný nákup PL',
        name: 'Gama Global Equity',
        isin: 'LU0000000003',
        units: '0.053',
        amount: 149787,
        currency: 'CZK',
        reference: '11111111',
      },
      {
        date: '2026-08-29',
        kind: 'Nákup CP/Limit',
        name: 'DELTA LÉKÁRNY',
        isin: 'CZ0000000034',
        units: '150',
        amount: 2574000,
        currency: 'CZK',
        reference: '22222222',
      },
      {
        date: '2026-09-30',
        kind: 'Cena za vedení investic',
        name: 'Vedení evidence CP za 3. kvartál 2026',
        isin: null,
        units: null,
        amount: 343,
        currency: 'CZK',
        reference: 'Neuhrazeno',
      },
    ]);
    expect(st.summary).toBe(
      'Přehled obchodů: Pravidelný nákup PL 1× (1497.87 CZK); Nákup CP/Limit 1× (25740.00 CZK); Cena za vedení investic 1× (3.43 CZK)',
    );
  });

  it('still reads ordinary ČS statements as a bank account', () => {
    expect(parseStatement(csas).trades).toBeUndefined();
  });
});
