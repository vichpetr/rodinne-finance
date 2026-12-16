import { describe, expect, it } from 'vitest';
import {
  balanceAt,
  computeReport,
  monthsOf,
  type ReportInput,
  type Statement,
} from '../src/guardianship/compute';

const base = (patch: Partial<ReportInput> = {}): ReportInput => ({
  year: 2024,
  asOf: '2024-12-31',
  accounts: [
    { id: 'a', name: 'Účet A', currency: 'CZK', tracked: 1, opened_at: null, closed_at: null },
  ],
  statements: [
    st('s1', '2024-01-01', '2024-06-30', 10_000, 7_000),
    st('s2', '2024-07-01', '2024-12-31', 7_000, 12_000),
  ],
  bankTx: [
    { id: 't1', account_id: 'a', date: '2024-02-29', amount: -3_000, currency: 'CZK' },
    { id: 't2', account_id: 'a', date: '2024-08-15', amount: 5_000, currency: 'CZK' },
  ],
  ledger: [
    row('t1', '2024-02-29', -3_000, 'expense', 'food'),
    row('t2', '2024-08-15', 5_000, 'income', 'pension'),
  ],
  lines: [
    { id: 'L-in', kind: 'income', name: 'Důchod', sort: 1, archived: 0 },
    { id: 'L-food', kind: 'expense', name: 'Strava', sort: 1, archived: 0 },
    { id: 'L-care', kind: 'expense', name: 'Péče', sort: 2, archived: 0 },
  ],
  mappings: [
    { id: 'm1', line_id: 'L-in', category_id: 'pension' },
    { id: 'm2', line_id: 'L-food', category_id: 'food' },
  ],
  costs: [],
  settlements: [],
  allocations: [],
  external: [],
  ...patch,
});

function st(
  id: string,
  from: string,
  to: string,
  opening: number | null,
  closing: number | null,
  verified = 1,
  account = 'a',
  imported = 1,
): Statement {
  return {
    id,
    account_id: account,
    period_from: from,
    period_to: to,
    opening_balance: opening,
    closing_balance: closing,
    verified,
    imported,
  };
}

function row(
  id: string,
  date: string,
  amount: number,
  type: string | null,
  category: string | null,
  currency = 'CZK',
  czk: number | null = currency === 'CZK' ? amount : null,
) {
  return {
    id,
    account_id: 'a',
    date,
    currency,
    category_id: category,
    type,
    amount,
    amount_czk: czk,
    cash: 0,
  };
}

const cost = (id: string, incurred: string, amount: number, currency = 'CZK') => ({
  id,
  incurred_on: incurred,
  purpose: `Účel ${id}`,
  kind: 'cost' as const,
  amount,
  currency,
  payer: 'Opatrovník',
  payer_person_id: null,
  source_ref: 'účtenka',
  document_id: null,
  line_id: 'L-care',
  note: null,
});

describe('doložené zůstatky a návaznost', () => {
  it('úplný rok: počáteční a konečný zůstatek z výpisů, návaznost sedí, rok je úplný', () => {
    const r = computeReport(base());
    expect(r.complete).toBe(true);
    expect(r.gaps).toEqual([]);
    const a = r.accounts[0]!;
    expect(a.opening).toEqual({
      date: '2023-12-31',
      amountMinor: 10_000,
      state: 'verified',
      statementIds: ['s1'],
    });
    expect(a.closing.amountMinor).toBe(12_000);
    expect(a.continuity).toEqual({ state: 'ok', movementsMinor: 2_000, differenceMinor: 0 });
    expect(a.months.find((m) => m.month === '2024-06')!.closing.amountMinor).toBe(7_000);
    expect(a.months.find((m) => m.month === '2024-07')!.opening.amountMinor).toBe(7_000);
    expect(a.months.find((m) => m.month === '2024-03')!.continuity.state).toBe('unknown');
  });

  it('nepokryté měsíce mezi výpisy jsou blokující mezera s daty, i když zůstatky souhlasí', () => {
    const r = computeReport(
      base({
        statements: [
          st('jan', '2024-01-01', '2024-01-31', 10_000, 10_000),
          st('dec', '2024-12-01', '2024-12-31', 10_000, 10_000),
        ],
        bankTx: [],
        ledger: [],
      }),
    );
    expect(r.accounts[0]!.continuity.state).toBe('ok');
    expect(r.complete).toBe(false);
    expect(r.gaps).toEqual([
      {
        code: 'statement_coverage',
        blocking: true,
        message:
          'Účet Účet A: výpisy nepokrývají 01. 02. 2024 až 30. 11. 2024; pohyby ani zůstatky za toto období nejsou doložené.',
        refs: [],
      },
    ]);
  });

  it('výpis čekající na kontrolu období nedokládá, i se stejnými zůstatky na hranicích', () => {
    const r = computeReport(
      base({
        statements: [
          st('jan', '2024-01-01', '2024-01-31', 10_000, 10_000),
          st('pend', '2024-02-01', '2024-11-30', 10_000, 10_000, 0, 'a', 0),
          st('dec', '2024-12-01', '2024-12-31', 10_000, 10_000),
        ],
        bankTx: [],
        ledger: [],
      }),
    );
    expect(r.complete).toBe(false);
    expect(r.gaps).toEqual([
      {
        code: 'statement_pending',
        blocking: true,
        message:
          'Účet Účet A: výpis čeká na kontrolu za 01. 02. 2024 až 30. 11. 2024; jeho pohyby nejsou naimportované, období není doložené.',
        refs: ['pend'],
      },
    ]);
    const partly = computeReport(
      base({
        statements: [
          st('jan', '2024-01-01', '2024-01-31', 10_000, 10_000),
          st('pend', '2024-03-01', '2024-11-30', 10_000, 10_000, 0, 'a', 0),
          st('dec', '2024-12-01', '2024-12-31', 10_000, 10_000),
        ],
        bankTx: [],
        ledger: [],
      }),
    );
    expect(partly.gaps.map((g) => [g.code, g.message.split(':')[1]])).toEqual([
      [
        'statement_pending',
        ' výpis čeká na kontrolu za 01. 03. 2024 až 30. 11. 2024; jeho pohyby nejsou naimportované, období není doložené.',
      ],
      [
        'statement_coverage',
        ' výpisy nepokrývají 01. 02. 2024 až 29. 02. 2024; pohyby ani zůstatky za toto období nejsou doložené.',
      ],
    ]);
  });

  it('čtvrtletní i roční výpisy pokrývající rok stačí; pokrytí jen v otevřeném období účtu', () => {
    const quarterly = computeReport(
      base({
        statements: [
          st('q1', '2024-01-01', '2024-03-31', 10_000, 7_000),
          st('q2', '2024-04-01', '2024-06-30', 7_000, 7_000),
          st('q3', '2024-07-01', '2024-09-30', 7_000, 12_000),
          st('q4', '2024-10-01', '2024-12-31', 12_000, 12_000),
        ],
      }),
    );
    expect(quarterly.gaps).toEqual([]);
    expect(quarterly.complete).toBe(true);
    const yearly = computeReport(
      base({ statements: [st('y', '2024-01-01', '2024-12-31', 10_000, 12_000)] }),
    );
    expect(yearly.complete).toBe(true);
    const opened = computeReport(
      base({
        accounts: [
          {
            id: 'a',
            name: 'Účet A',
            currency: 'CZK',
            tracked: 1,
            opened_at: '2024-03-01',
            closed_at: null,
          },
        ],
        statements: [st('s', '2024-03-01', '2024-12-31', 0, 0)],
        bankTx: [],
        ledger: [],
      }),
    );
    expect(opened.gaps.map((g) => g.code)).not.toContain('statement_coverage');
    const partial = computeReport(
      base({
        asOf: '2024-05-15',
        statements: [st('s', '2024-01-01', '2024-04-30', 10_000, 7_000)],
      }),
    );
    expect(partial.gaps.find((g) => g.code === 'statement_coverage')!.message).toContain(
      '01. 05. 2024 až 15. 05. 2024',
    );
  });

  it('chybějící výpis není nula: zůstatek nedoložený, rok neúplný', () => {
    const r = computeReport(
      base({ statements: [st('s1', '2024-01-01', '2024-06-30', 10_000, 7_000)] }),
    );
    expect(r.accounts[0]!.closing).toMatchObject({ amountMinor: null, state: 'missing' });
    expect(r.accounts[0]!.continuity.state).toBe('unknown');
    expect(r.complete).toBe(false);
    expect(r.gaps.map((g) => g.code)).toContain('balance_missing');
  });

  it('chybějící pohyb se projeví nesouladem, rozporné výpisy jako konflikt', () => {
    const r = computeReport(base({ bankTx: base().bankTx.slice(0, 1) }));
    expect(r.accounts[0]!.continuity).toEqual({
      state: 'mismatch',
      movementsMinor: -3_000,
      differenceMinor: 5_000,
    });
    expect(r.gaps.filter((g) => g.code === 'continuity_mismatch')).toHaveLength(1);
    const conflict = balanceAt(
      [
        st('x', '2024-01-01', '2024-06-30', 1, 7_000),
        st('y', '2024-07-01', '2024-12-31', 7_001, 9),
      ],
      'a',
      '2024-06-30',
    );
    expect(conflict).toEqual({
      date: '2024-06-30',
      amountMinor: null,
      state: 'conflict',
      statementIds: ['x', 'y'],
    });
  });

  it('neověřený výpis je neověřený údaj', () => {
    const r = computeReport(
      base({
        statements: [
          st('s1', '2024-01-01', '2024-06-30', 10_000, 7_000),
          st('s2', '2024-07-01', '2024-12-31', 7_000, 12_000, 0),
        ],
      }),
    );
    expect(r.accounts[0]!.closing.state).toBe('unverified');
    expect(r.gaps.map((g) => g.code)).toEqual(['balance_unverified']);
  });

  it('přestupný rok a konec měsíce: únor končí 29., březen začíná od zůstatku k 29. 2.', () => {
    const statements = [
      st('jan', '2024-01-01', '2024-01-31', 10_000, 10_000),
      st('feb', '2024-02-01', '2024-02-29', 10_000, 7_000),
      st('rest', '2024-03-01', '2024-12-31', 7_000, 12_000),
    ];
    const r = computeReport(base({ statements }));
    const feb = r.accounts[0]!.months.find((m) => m.month === '2024-02')!;
    expect(feb.closing).toMatchObject({ date: '2024-02-29', amountMinor: 7_000 });
    expect(feb.continuity).toEqual({ state: 'ok', movementsMinor: -3_000, differenceMinor: 0 });
    expect(r.accounts[0]!.months.find((m) => m.month === '2024-03')!.opening.date).toBe(
      '2024-02-29',
    );
    expect(r.months.find((m) => m.month === '2024-02')!.expense).toEqual([
      { currency: 'CZK', amountMinor: 3_000, czkMinor: 3_000 },
    ]);
    const plain = computeReport(
      base({ year: 2023, asOf: '2023-02-28', statements: [], bankTx: [], ledger: [] }),
    );
    expect(plain.accounts[0]!.months.map((m) => m.closing.date)).toEqual([
      '2023-01-31',
      '2023-02-28',
    ]);
  });

  it('podklad k datu uvnitř roku: jen měsíce do data, pozdější pohyby se nezapočtou', () => {
    expect(monthsOf(2024, '2024-03-15')).toEqual(['2024-01', '2024-02', '2024-03']);
    const r = computeReport(base({ asOf: '2024-03-15' }));
    expect(r.months.map((m) => [m.month, m.closed])).toEqual([
      ['2024-01', true],
      ['2024-02', true],
      ['2024-03', false],
    ]);
    expect(r.totals.income).toEqual([]);
    expect(r.gaps.map((g) => g.code)).toEqual(['period_open', 'balance_missing']);
  });
});

describe('příjmy a výdaje', () => {
  it('vlastní převody jsou mimo, měny zvlášť, přepočet jen se známým kurzem', () => {
    const ledger = [
      ...base().ledger,
      row('t3', '2024-03-01', -1_000, 'internal_transfer', null),
      row('t4', '2024-03-02', -500, 'expense', 'food', 'EUR', -12_500),
      row('t5', '2024-03-03', -200, 'expense', 'food', 'EUR', null),
      row('t6', '2024-04-01', -700, 'tenant_transfer', null),
    ];
    const r = computeReport(base({ ledger }));
    expect(r.transfers).toEqual({
      count: 1,
      amounts: [{ currency: 'CZK', amountMinor: -1_000, czkMinor: -1_000 }],
      transactions: ['t3'],
    });
    expect(r.other).toEqual([
      {
        type: 'tenant_transfer',
        amounts: [{ currency: 'CZK', amountMinor: -700, czkMinor: -700 }],
        transactions: ['t6'],
      },
    ]);
    const food = r.expense.find((l) => l.lineId === 'L-food')!;
    expect(food.total).toEqual([
      { currency: 'CZK', amountMinor: 3_000, czkMinor: 3_000 },
      { currency: 'EUR', amountMinor: 700, czkMinor: null },
    ]);
    expect(food.transactions).toEqual(['t1', 't4', 't5']);
    expect(r.gaps.find((g) => g.code === 'fx_missing')).toMatchObject({ blocking: true });
    expect(r.complete).toBe(false);
  });

  it('bez typu a bez mapování je neúplné, nikoli nula', () => {
    const ledger = [
      ...base().ledger,
      row('t7', '2024-05-01', -100, null, null),
      row('t8', '2024-05-02', -50, 'expense', 'unknown-cat'),
    ];
    const r = computeReport(base({ ledger }));
    expect(r.untyped).toEqual(['t7']);
    expect(r.expense.at(-1)).toMatchObject({
      lineId: null,
      name: 'Nezařazené výdaje',
      transactions: ['t8'],
    });
    expect(r.complete).toBe(false);
    expect(r.gaps.map((g) => g.code)).toEqual(['untyped', 'unmapped']);
  });
});

describe('úplnost bez účtů a kurzy mimo příjmy a výdaje', () => {
  it('bez sledovaného účtu za období je podklad neúplný', () => {
    for (const accounts of [
      [],
      [{ id: 'a', name: 'Účet A', currency: 'CZK', tracked: 0, opened_at: null, closed_at: null }],
      [
        {
          id: 'a',
          name: 'Účet A',
          currency: 'CZK',
          tracked: 1,
          opened_at: null,
          closed_at: '2023-12-31',
        },
      ],
    ]) {
      const r = computeReport(base({ accounts, statements: [], bankTx: [], ledger: [] }));
      expect(r.accounts).toEqual([]);
      expect(r.complete).toBe(false);
      expect(r.gaps).toEqual([
        {
          code: 'no_accounts',
          blocking: true,
          message:
            'Za období není žádný sledovaný účet s doloženými zůstatky; podklad nemá z čeho vycházet.',
          refs: [],
        },
      ]);
    }
  });

  it('chybějící kurz u investic, mimořádných pohybů, převodů mezi rodinami i vlastních převodů blokuje', () => {
    for (const type of ['investment', 'extraordinary', 'tenant_transfer', 'internal_transfer']) {
      const r = computeReport(
        base({
          ledger: [...base().ledger, row('x', '2024-05-01', -100, type, null, 'EUR')],
        }),
      );
      expect(r.gaps.map((g) => [g.code, g.blocking, g.message.split(' ')[0]])).toEqual([
        ['fx_missing', true, '1'],
      ]);
      expect(r.complete).toBe(false);
    }
  });
});

describe('úplnost: rozporné hranice výpisů a účty bez kontroly', () => {
  const quiet = { bankTx: [], ledger: [] };
  it('rozporné zůstatky na hranici čtvrtletních výpisů blokují', () => {
    const r = computeReport(
      base({
        ...quiet,
        statements: [
          st('q1', '2024-01-01', '2024-03-31', 100, 100),
          st('q2', '2024-04-01', '2024-06-30', 200, 200),
          st('q3', '2024-07-01', '2024-09-30', 200, 200),
          st('q4', '2024-10-01', '2024-12-31', 100, 100),
        ],
      }),
    );
    expect(r.complete).toBe(false);
    expect(r.gaps.map((g) => [g.code, g.blocking, g.refs])).toEqual([
      ['balance_conflict', true, ['q1', 'q2']],
      ['balance_conflict', true, ['q3', 'q4']],
    ]);
  });

  it('výpis, který nesedí na své pohyby, blokuje i když se rozdíly za rok vyruší', () => {
    const r = computeReport(
      base({
        ...quiet,
        statements: [
          st('h1', '2024-01-01', '2024-06-30', 100, 150),
          st('h2', '2024-07-01', '2024-12-31', 150, 100),
        ],
      }),
    );
    expect(r.accounts[0]!.continuity.state).toBe('ok');
    expect(r.complete).toBe(false);
    expect(r.gaps.map((g) => [g.code, g.refs])).toEqual([
      ['statement_mismatch', ['h1']],
      ['statement_mismatch', ['h2']],
    ]);
  });

  it('pohyby nesledovaného účtu nejsou v součtech, jen v informaci; dorovnání z něj blokuje', () => {
    const untracked = {
      id: 'u',
      name: 'Nesledovaný',
      currency: 'CZK',
      tracked: 0,
      opened_at: null,
      closed_at: null,
    };
    const input = base();
    const r = computeReport({
      ...input,
      accounts: [...input.accounts, untracked],
      ledger: [
        ...input.ledger,
        { ...row('u1', '2024-03-01', -500, 'expense', 'food'), account_id: 'u' },
      ],
    });
    expect(r.totals.expense).toEqual([{ currency: 'CZK', amountMinor: 3_000, czkMinor: 3_000 }]);
    expect(r.gaps).toEqual([
      {
        code: 'unchecked_excluded',
        blocking: false,
        message:
          '1 pohybů z nesledovaných účtů (bez kontroly výpisy) není v příjmech, výdajích ani převodech.',
        refs: ['u1'],
      },
    ]);
    expect(r.complete).toBe(true);
    const settled = computeReport({
      ...input,
      accounts: [...input.accounts, untracked],
      costs: [cost('c1', '2024-03-01', 500)],
      settlements: [
        {
          id: 'S',
          transaction_id: 'u2',
          account_id: 'u',
          paid_on: '2024-03-05',
          amount: -500,
          currency: 'CZK',
          note: null,
        },
      ],
      allocations: [{ id: 'A', settlement_id: 'S', cost_id: 'c1', amount: 500, currency: 'CZK' }],
    });
    expect(settled.gaps.map((g) => [g.code, g.blocking])).toEqual([['settlement_unchecked', true]]);
    const earlier = computeReport({
      ...input,
      accounts: [...input.accounts, untracked],
      costs: [cost('c1', '2024-03-01', 500)],
      settlements: [
        {
          id: 'S',
          transaction_id: 'u2',
          account_id: 'u',
          paid_on: '2023-12-20',
          amount: -500,
          currency: 'CZK',
          note: null,
        },
      ],
      allocations: [{ id: 'A', settlement_id: 'S', cost_id: 'c1', amount: 500, currency: 'CZK' }],
    });
    expect(earlier.gaps.map((g) => g.code)).toEqual(['settlement_unchecked']);
  });

  it('sledovaný účet s pohyby mimo evidované otevření se kontroluje, ruční hotovost je jen informace', () => {
    const r = computeReport(
      base({
        accounts: [
          {
            id: 'a',
            name: 'Účet A',
            currency: 'CZK',
            tracked: 1,
            opened_at: null,
            closed_at: '2023-12-31',
          },
        ],
        statements: [],
        ledger: [
          ...base().ledger,
          { ...row('cash1', '2024-04-01', -200, 'expense', 'food'), account_id: null },
        ],
      }),
    );
    expect(r.accounts.map((a) => a.id)).toEqual(['a']);
    expect(r.gaps.map((g) => [g.code, g.blocking])).toEqual([
      ['statement_coverage', true],
      ['balance_missing', true],
      ['balance_missing', true],
      ['cash_manual', false],
    ]);
    expect(r.gaps[0]!.message).toContain('29. 02. 2024 až 15. 08. 2024');
    expect(r.totals.expense).toEqual([{ currency: 'CZK', amountMinor: 3_200, czkMinor: 3_200 }]);
  });
});

describe('aktivní období účtu a kurz u dorovnání', () => {
  const acc = (patch: { opened_at?: string | null; closed_at?: string | null }) => [
    {
      id: 'a',
      name: 'Účet A',
      currency: 'CZK',
      tracked: 1,
      opened_at: null,
      closed_at: null,
      ...patch,
    },
  ];
  it('účet otevřený v březnu: zůstatky a návaznost od otevření, podklad úplný', () => {
    const r = computeReport(
      base({
        accounts: acc({ opened_at: '2024-03-01' }),
        statements: [st('s', '2024-03-01', '2024-12-31', 0, 2_000)],
        bankTx: [
          { id: 't3', account_id: 'a', date: '2024-03-10', amount: -3_000, currency: 'CZK' },
          { id: 't2', account_id: 'a', date: '2024-08-15', amount: 5_000, currency: 'CZK' },
        ],
        ledger: [
          row('t3', '2024-03-10', -3_000, 'expense', 'food'),
          row('t2', '2024-08-15', 5_000, 'income', 'pension'),
        ],
      }),
    );
    expect(r.gaps).toEqual([]);
    expect(r.complete).toBe(true);
    expect(r.accounts[0]!.opening).toMatchObject({ date: '2024-02-29', amountMinor: 0 });
    expect(r.accounts[0]!.continuity).toEqual({
      state: 'ok',
      movementsMinor: 2_000,
      differenceMinor: 0,
    });
  });

  it('účet zrušený v září: konečný zůstatek ke dni zrušení, podklad úplný', () => {
    const r = computeReport(
      base({
        accounts: acc({ closed_at: '2024-09-30' }),
        statements: [st('s', '2024-01-01', '2024-09-30', 10_000, 12_000)],
      }),
    );
    expect(r.gaps).toEqual([]);
    expect(r.complete).toBe(true);
    expect(r.accounts[0]!.closing).toMatchObject({ date: '2024-09-30', amountMinor: 12_000 });
  });

  it('dorovnání v cizí měně bez kurzu blokuje, i když proplácí náklad loňského roku', () => {
    const r = computeReport(
      base({
        accounts: [
          ...acc({}),
          {
            id: 'e',
            name: 'Účet EUR',
            currency: 'EUR',
            tracked: 1,
            opened_at: null,
            closed_at: null,
          },
        ],
        statements: [...base().statements, st('se', '2024-01-01', '2024-12-31', 100, 0, 1, 'e')],
        bankTx: [
          ...base().bankTx,
          { id: 'p', account_id: 'e', date: '2024-03-01', amount: -100, currency: 'EUR' },
        ],
        ledger: [
          ...base().ledger,
          { ...row('p', '2024-03-01', -100, 'expense', null, 'EUR', null), account_id: 'e' },
        ],
        costs: [cost('old', '2023-12-20', 100, 'EUR')],
        settlements: [
          {
            id: 'S',
            transaction_id: 'p',
            account_id: 'e',
            paid_on: '2024-03-01',
            amount: -100,
            currency: 'EUR',
            note: null,
          },
        ],
        allocations: [
          { id: 'A', settlement_id: 'S', cost_id: 'old', amount: 100, currency: 'EUR' },
        ],
      }),
    );
    expect(r.gaps.map((g) => [g.code, g.blocking])).toEqual([['fx_missing', true]]);
    expect(r.complete).toBe(false);
    expect(r.totals.expense).toEqual([{ currency: 'CZK', amountMinor: 3_000, czkMinor: 3_000 }]);
  });
});

describe('náklady opatrovníka a dorovnání', () => {
  it('částečné a meziroční proplacení nemění rok nákladu ani se nezapočte dvakrát', () => {
    const settlements = [
      {
        id: 'S1',
        transaction_id: 'p1',
        account_id: 'a',
        paid_on: '2024-11-30',
        amount: -600,
        currency: 'CZK',
        note: null,
      },
      {
        id: 'S0',
        transaction_id: 'p0',
        account_id: 'a',
        paid_on: '2024-01-10',
        amount: -300,
        currency: 'CZK',
        note: null,
      },
    ];
    const input = base({
      costs: [cost('c1', '2024-10-01', 1_000), cost('old', '2023-12-20', 300)],
      settlements,
      allocations: [
        { id: 'A1', settlement_id: 'S1', cost_id: 'c1', amount: 600, currency: 'CZK' },
        { id: 'A0', settlement_id: 'S0', cost_id: 'old', amount: 300, currency: 'CZK' },
      ],
      ledger: [
        ...base().ledger,
        row('p1', '2024-11-30', -600, 'expense', 'food'),
        row('p0', '2024-01-10', -300, 'expense', 'food'),
      ],
    });
    const r = computeReport(input);
    expect(r.costs.map((c) => [c.id, c.reimbursedMinor, c.openMinor, c.status])).toEqual([
      ['c1', 600, 400, 'partial'],
    ]);
    expect(r.expense.find((l) => l.lineId === 'L-food')!.bank).toEqual([
      { currency: 'CZK', amountMinor: 3_000, czkMinor: 3_000 },
    ]);
    expect(r.expense.find((l) => l.lineId === 'L-care')!.guardian).toEqual([
      { currency: 'CZK', amountMinor: 1_000, czkMinor: 1_000 },
    ]);
    expect(r.otherPeriodReimbursements).toEqual([
      {
        costId: 'old',
        incurredOn: '2023-12-20',
        purpose: 'Účel old',
        paidOn: '2024-01-10',
        currency: 'CZK',
        signedMinor: 300,
      },
    ]);
    expect(r.totals.expense).toEqual([{ currency: 'CZK', amountMinor: 4_000, czkMinor: 4_000 }]);

    const next = computeReport({
      ...input,
      year: 2025,
      asOf: '2025-12-31',
      statements: [],
      bankTx: [],
      ledger: [],
      settlements: [
        ...settlements,
        {
          id: 'S2',
          transaction_id: 'p2',
          account_id: 'a',
          paid_on: '2025-02-01',
          amount: -400,
          currency: 'CZK',
          note: null,
        },
      ],
      allocations: [
        ...input.allocations,
        { id: 'A2', settlement_id: 'S2', cost_id: 'c1', amount: 400, currency: 'CZK' },
      ],
    });
    expect(next.costs).toEqual([]);
    expect(next.totals.expense).toEqual([]);
    expect(next.otherPeriodReimbursements.map((o) => [o.costId, o.signedMinor])).toEqual([
      ['c1', 400],
    ]);
    const later = {
      id: 'S2',
      transaction_id: 'p2',
      account_id: 'a',
      paid_on: '2025-02-01',
      amount: -400,
      currency: 'CZK',
      note: null,
    };
    const again = computeReport({
      ...input,
      settlements: [...settlements, later],
      allocations: [
        ...input.allocations,
        { id: 'A2', settlement_id: 'S2', cost_id: 'c1', amount: 400, currency: 'CZK' },
      ],
    });
    expect(again.costs[0]).toMatchObject({
      reimbursedMinor: 600,
      reimbursedLaterMinor: 400,
      openMinor: 400,
    });
  });

  it('vrácení přeplatku snižuje proplaceno; nepřiřazené dorovnání je mezera', () => {
    const r = computeReport(
      base({
        costs: [cost('c1', '2024-05-01', 1_000)],
        settlements: [
          {
            id: 'S1',
            transaction_id: 'p1',
            account_id: 'a',
            paid_on: '2024-05-10',
            amount: -1_200,
            currency: 'CZK',
            note: null,
          },
          {
            id: 'S2',
            transaction_id: 'p2',
            account_id: 'a',
            paid_on: '2024-05-20',
            amount: 200,
            currency: 'CZK',
            note: null,
          },
        ],
        allocations: [
          { id: 'A1', settlement_id: 'S1', cost_id: 'c1', amount: 1_000, currency: 'CZK' },
          { id: 'A2', settlement_id: 'S2', cost_id: 'c1', amount: 100, currency: 'CZK' },
        ],
      }),
    );
    expect(r.costs[0]).toMatchObject({ reimbursedMinor: 900, openMinor: 100, status: 'partial' });
    expect(r.settlements.map((s) => [s.id, s.direction, s.unallocatedMinor])).toEqual([
      ['S1', 'out', 200],
      ['S2', 'in', 100],
    ]);
    expect(r.gaps.filter((g) => g.code === 'settlement_unallocated').map((g) => g.refs)).toEqual([
      ['p1'],
      ['p2'],
    ]);
  });

  it('cizoměnový náklad zůstane v původní měně bez přepočtu', () => {
    const r = computeReport(base({ costs: [cost('c1', '2024-05-01', 2_000, 'EUR')] }));
    expect(r.costTotals.incurred).toEqual([
      { currency: 'EUR', amountMinor: 2_000, czkMinor: null },
    ]);
    expect(r.gaps.map((g) => [g.code, g.blocking])).toEqual([['fx_costs', true]]);
    expect(r.complete).toBe(false);
  });

  it('datum stavu mimo rok se odmítne', () => {
    expect(() => computeReport(base({ asOf: '2025-01-01' }))).toThrow(RangeError);
  });
});
