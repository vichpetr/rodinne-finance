import { describe, expect, it } from 'vitest';
import {
  loanSchedule,
  monthlyInterest,
  netWorthAt,
  normalizeRate,
  seriesDates,
  toCzk,
  type LoanBalance,
  type LoanPayment,
  type LoanRate,
  type NetWorthInput,
} from '../src/networth/compute';

const empty = (): NetWorthInput => ({
  accounts: [],
  statements: [],
  products: [],
  productValuations: [],
  accountValuations: [],
  assets: [],
  assetValues: [],
  loans: [],
  balances: [],
  payments: [],
  rates: [],
});
const account = (id: string, kind: string, currency = 'CZK') => ({
  id,
  name: `Účet ${id}`,
  kind,
  currency,
  tracked: 1,
  opened_at: null,
  closed_at: null,
});
const loan = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Úvěr ${id}`,
  direction: 'liability' as const,
  counterparty: 'Testovací banka',
  currency: 'CZK',
  person_id: null,
  account_id: null,
  product_id: null,
  opened_on: null,
  maturity_on: null,
  fixation_end_on: null,
  original_principal: null,
  installment_amount: null,
  installment_day: null,
  installment_source: null,
  rental_property_id: null,
  rental_share_numerator: null,
  rental_share_denominator: null,
  rental_share_evidence: null,
  note: null,
  closed_on: null,
  ...over,
});
const balance = (loanId: string, asOf: string, principal: number): LoanBalance => ({
  id: `${loanId}-${asOf}`,
  loan_id: loanId,
  as_of: asOf,
  principal,
  source_ref: 'výpis úvěru',
  source_date: asOf,
  verification: 'verified',
  document_id: null,
});
const rate = (from: string, value: string, to: string | null = null): LoanRate => ({
  id: `r-${from}`,
  loan_id: 'l',
  valid_from: from,
  valid_to: to,
  rate: value,
  source_ref: 'smlouva',
  document_id: null,
});
const payment = (paidOn: string, amount: number, over: Partial<LoanPayment> = {}): LoanPayment => ({
  id: `p-${paidOn}`,
  loan_id: 'l',
  kind: 'regular',
  paid_on: paidOn,
  amount,
  transaction_id: null,
  account_id: null,
  source_ref: 'doklad',
  principal: null,
  interest: null,
  fees: null,
  split_source_ref: null,
  document_id: null,
  ...over,
});

describe('čisté jmění k datu', () => {
  it('bere jen zůstatek doložený k datu, s jeho stářím; pozdější výpis zpětně nepoužije', () => {
    const input = empty();
    input.accounts.push(account('b', 'current'));
    input.statements.push(
      { account_id: 'b', as_of: '2026-12-31', balance: 999_00, verification: 'verified' },
      { account_id: 'b', as_of: '2026-10-31', balance: 500_00, verification: 'verified' },
    );
    const nw = netWorthAt(input, '2026-12-15');
    expect(nw.items[0]).toMatchObject({
      amount: 50000n,
      asOf: '2026-10-31',
      ageDays: 45,
      stale: false,
    });
    expect(netWorthAt(input, '2026-12-16').items[0]!.stale).toBe(true);
    const before = netWorthAt(input, '2026-09-30');
    expect(before.items[0]).toMatchObject({ amount: null, state: 'missing' });
    expect(before.complete).toBe(false);
    expect(before.currencies[0]).toMatchObject({ assets: 0n, complete: false });
  });

  it('nepočítá dvakrát: úvěrový a investiční účet z výpisu, účetní ocenění vedle produktů, pohledávku v produktu', () => {
    const input = empty();
    input.accounts.push(
      account('loan', 'loan'),
      account('inv', 'investment'),
      account('inv2', 'investment'),
    );
    input.statements.push(
      { account_id: 'loan', as_of: '2026-11-30', balance: -1_000_000_00, verification: 'verified' },
      { account_id: 'inv', as_of: '2026-11-30', balance: 5_000_00, verification: 'verified' },
    );
    input.accountValuations.push(
      { id: 'av1', account_id: 'inv', as_of: '2026-11-30', currency: 'CZK', value: 7_000_00 },
      { id: 'av2', account_id: 'inv2', as_of: '2026-11-30', currency: 'CZK', value: 3_000_00 },
    );
    input.products.push(
      { id: 'p1', name: 'Fond', currency: 'CZK', account_id: 'inv', closed_at: null },
      { id: 'p2', name: 'Půjčka', currency: 'CZK', account_id: null, closed_at: null },
    );
    input.productValuations.push(
      {
        id: 'v1',
        product_id: 'p1',
        as_of: '2026-11-30',
        currency: 'CZK',
        value: 7_100_00,
        state: 'valid',
        selected: 0,
        source_ref: 'výpis',
        verification: 'verified',
      },
      {
        id: 'v2',
        product_id: 'p2',
        as_of: '2026-11-30',
        currency: 'CZK',
        value: 200_00,
        state: 'valid',
        selected: 0,
        source_ref: 'smlouva',
        verification: 'verified',
      },
    );
    input.loans.push(loan('r', { direction: 'receivable', product_id: 'p2' }));
    input.balances.push(balance('r', '2026-11-30', 200_00));
    const nw = netWorthAt(input, '2026-12-01');
    expect(nw.excluded.map((e) => [e.refId, e.reason])).toEqual(
      expect.arrayContaining([
        ['loan', 'loan_account'],
        ['inv', 'investment_account_statement'],
        ['inv2', 'investment_account_statement'],
        ['p2', 'receivable_in_loans'],
        ['inv', 'replaced_by_products'],
      ]),
    );
    expect(nw.currencies[0]).toMatchObject({
      assets: 7_100_00n + 3_000_00n + 200_00n,
      liabilities: 0n,
    });
  });

  it('vyloučený produkt (pohledávka, uzavřený) nevrátí do součtu účetní ocenění jeho účtu', () => {
    const input = empty();
    input.accounts.push(account('inv', 'investment'), account('inv2', 'investment'));
    input.accountValuations.push(
      { id: 'av1', account_id: 'inv', as_of: '2026-11-30', currency: 'CZK', value: 10_000_00 },
      { id: 'av2', account_id: 'inv2', as_of: '2026-11-30', currency: 'CZK', value: 4_000_00 },
    );
    input.products.push(
      { id: 'p1', name: 'Půjčka', currency: 'CZK', account_id: 'inv', closed_at: null },
      {
        id: 'p2',
        name: 'Starý fond',
        currency: 'CZK',
        account_id: 'inv2',
        closed_at: '2026-10-01',
      },
    );
    input.loans.push(loan('r', { direction: 'receivable', product_id: 'p1' }));
    input.balances.push(balance('r', '2026-11-30', 10_000_00));
    const nw = netWorthAt(input, '2026-12-01');
    expect(nw.excluded.map((e) => [e.refId, e.reason])).toEqual(
      expect.arrayContaining([
        ['inv', 'replaced_by_products'],
        ['inv2', 'replaced_by_products'],
      ]),
    );
    expect(nw.currencies[0]).toMatchObject({ assets: 10_000_00n, liabilities: 0n });
  });

  it('produkt pohledávky se vylučuje jen od jejího založení; dřívější ocenění zůstává', () => {
    const input = empty();
    input.products.push({
      id: 'p',
      name: 'Půjčka',
      currency: 'CZK',
      account_id: null,
      closed_at: null,
    });
    input.productValuations.push({
      id: 'v',
      product_id: 'p',
      as_of: '2025-12-31',
      currency: 'CZK',
      value: 10_000,
      state: 'valid',
      selected: 1,
      source_ref: 'smlouva',
      verification: 'verified',
    });
    input.loans.push(
      loan('r', { direction: 'receivable', product_id: 'p', opened_on: '2026-01-01' }),
    );
    input.balances.push(balance('r', '2026-01-01', 10_000));
    const december = netWorthAt(input, '2025-12-31');
    expect(december.currencies[0]).toMatchObject({ assets: 10_000n, complete: true });
    expect(december.excluded.map((e) => [e.refId, e.reason])).toEqual([['r', 'not_open']]);
    const january = netWorthAt(input, '2026-01-31');
    expect(january.currencies[0]).toMatchObject({ assets: 10_000n });
    expect(january.excluded.map((e) => [e.refId, e.reason])).toEqual([
      ['p', 'receivable_in_loans'],
    ]);
  });

  it('rozdílné zdroje produktu bez výběru jsou rozpor; vybraný snímek rozhodne; uzavření se nepočítá', () => {
    const input = empty();
    input.products.push({
      id: 'p',
      name: 'Fond',
      currency: 'CZK',
      account_id: null,
      closed_at: null,
    });
    const v = (id: string, value: number | null, selected = 0, state = 'valid') => ({
      id,
      product_id: 'p',
      as_of: '2026-11-30',
      currency: 'CZK',
      value,
      state,
      selected,
      source_ref: id,
      verification: 'unverified',
    });
    input.productValuations.push(v('a', 100), v('b', 120));
    expect(netWorthAt(input, '2026-12-01').items[0]).toMatchObject({
      state: 'conflict',
      amount: null,
    });
    input.productValuations[1] = v('b', 120, 1);
    expect(netWorthAt(input, '2026-12-01').items[0]).toMatchObject({ state: 'ok', amount: 120n });
    input.productValuations.push({ ...v('c', null, 0, 'closed'), as_of: '2026-12-10' });
    expect(netWorthAt(input, '2026-12-11').excluded).toEqual([
      expect.objectContaining({ refId: 'p', reason: 'closed' }),
    ]);
  });

  it('úvěr bez doložené jistiny je neznámý závazek; splátky po datu jistiny ji nesnižují', () => {
    const input = empty();
    input.loans.push(loan('l'));
    expect(netWorthAt(input, '2026-12-01')).toMatchObject({ complete: false, missing: 1 });
    input.balances.push(balance('l', '2026-06-30', 1_000_000_00));
    input.payments.push(
      payment('2026-07-15', 10_000_00),
      payment('2026-08-15', 10_000_00, {
        principal: 6_000_00,
        interest: 3_900_00,
        fees: 100_00,
        split_source_ref: 'rozpis',
      }),
    );
    const nw = netWorthAt(input, '2026-12-01');
    expect(nw.items[0]).toMatchObject({
      amount: 1_000_000_00n,
      laterPayments: { count: 2, documentedPrincipal: 6_000_00n, undocumentedSplit: 1 },
    });
    expect(nw.currencies[0]).toMatchObject({ net: -1_000_000_00n, complete: true });
  });

  it('přepočítá na Kč jen doloženým kurzem k datu, jinak přizná známý mezisoučet', () => {
    const input = empty();
    input.accounts.push(account('b', 'current'), account('e', 'savings', 'EUR'));
    input.statements.push(
      { account_id: 'b', as_of: '2026-11-30', balance: 1_000_00, verification: 'verified' },
      { account_id: 'e', as_of: '2026-11-30', balance: 100_00, verification: 'verified' },
    );
    input.rates.push({ currency: 'EUR', rate_date: '2026-11-27', czk_per_unit: 25.125 });
    const ok = netWorthAt(input, '2026-11-30');
    expect(ok.czk).toMatchObject({ net: 1_000_00n + 2_512_50n, complete: true, missingRates: [] });
    expect(ok.czk.rates).toEqual([{ currency: 'EUR', rateDate: '2026-11-27', czkPerUnit: 25.125 }]);
    const stale = netWorthAt(input, '2026-12-10');
    expect(stale.czk).toMatchObject({ net: 1_000_00n, complete: false, missingRates: ['EUR'] });
    expect(stale.currencies.map((c) => [c.currency, c.net])).toEqual([
      ['CZK', 1_000_00n],
      ['EUR', 100_00n],
    ]);
  });

  it('přepočet respektuje nejmenší jednotky měny', () => {
    expect(toCzk(1000n, 'JPY', 0.15)).toBe(15000n);
    expect(toCzk(-12_345n, 'EUR', 25)).toBe(-308_625n);
  });

  it('řada konců měsíců končí dneškem', () => {
    expect(seriesDates('2026-03-10', 3)).toEqual([
      '2025-12-31',
      '2026-01-31',
      '2026-02-28',
      '2026-03-10',
    ]);
  });
});

describe('úvěry: sazba, úrok a kalendář', () => {
  it('normalizuje sazbu a zaokrouhlí úrok na nejmenší jednotky (polovina nahoru)', () => {
    expect(normalizeRate('4,390')).toBe('4.39');
    expect(normalizeRate('05')).toBe('5');
    expect(normalizeRate('101')).toBeNull();
    expect(normalizeRate('1.1234567')).toBeNull();
    expect(monthlyInterest(100n, '6')).toBe(1n);
    expect(monthlyInterest(99n, '6')).toBe(0n);
    expect(monthlyInterest(12345n, '4.5')).toBe(46n);
    expect(monthlyInterest(1_000_000_00n, '5.49')).toBe(457_500n);
  });

  it('dopočte kalendář od doložené jistiny s poslední splátkou a stavem zaplaceno/plán', () => {
    const s = loanSchedule(
      { installment_amount: 50_000, installment_day: 31, maturity_on: null, currency: 'CZK' },
      [balance('l', '2026-01-15', 100_000)],
      [rate('2020-01-01', '12')],
      [payment('2026-01-30', 50_000), payment('2026-02-27', 50_000)],
      '2026-03-15',
    );
    expect(s.stop).toBe('repaid');
    expect(s.rows.map((r) => [r.due, r.interest, r.principal, r.remaining, r.status])).toEqual([
      ['2026-01-31', 1_000n, 49_000n, 51_000n, 'paid'],
      ['2026-02-28', 510n, 49_490n, 1_510n, 'paid'],
      ['2026-03-31', 15n, 1_510n, 0n, 'planned'],
    ]);
    expect(s.rows.at(-1)).toMatchObject({ payment: 1_525n, last: true });
    expect(s.rows.reduce((sum, r) => sum + r.principal, 0n)).toBe(100_000n);
  });

  it('změna sazby, mimořádná úhrada s rozpisem a bez něj', () => {
    const s = loanSchedule(
      { installment_amount: 30_000, installment_day: 10, maturity_on: null, currency: 'CZK' },
      [balance('l', '2026-01-01', 100_000)],
      [rate('2025-01-01', '12', '2026-01-31'), rate('2026-02-01', '6')],
      [
        payment('2026-02-20', 20_000, {
          kind: 'extra',
          principal: 20_000,
          interest: 0,
          fees: 0,
          split_source_ref: 'potvrzení',
        }),
        payment('2026-02-21', 5_000, { kind: 'extra' }),
      ],
      '2026-01-01',
    );
    expect(s.ignoredExtras).toBe(1);
    expect(s.rows[0]).toMatchObject({
      due: '2026-01-10',
      rate: '12',
      interest: 1_000n,
      remaining: 71_000n,
    });
    expect(s.rows[1]).toMatchObject({
      due: '2026-02-10',
      rate: '6',
      interest: 355n,
      remaining: 41_355n,
    });
    expect(s.rows[2]).toMatchObject({ due: '2026-03-10', extraPrincipal: 20_000n, interest: 107n });
    expect(s.rows.at(-1)!.remaining).toBe(0n);
  });

  it('bez sazby, splátky nebo jistiny se nic neodhaduje; splátka pod úrokem a splatnost se přiznají', () => {
    const l = { installment_amount: 1_000, installment_day: 1, maturity_on: null, currency: 'CZK' };
    expect(loanSchedule(l, [], [rate('2020-01-01', '5')], [], '2026-01-01').stop).toBe(
      'no_balance',
    );
    expect(
      loanSchedule(
        { ...l, installment_amount: null, installment_day: null },
        [balance('l', '2025-12-01', 10_000)],
        [],
        [],
        '2026-01-01',
      ).stop,
    ).toBe('no_installment');
    const noRate = loanSchedule(
      l,
      [balance('l', '2025-12-01', 10_000)],
      [rate('2025-01-01', '5', '2025-12-31')],
      [],
      '2026-01-01',
    );
    expect(noRate).toMatchObject({ stop: 'no_rate', stoppedAt: '2026-01-01', rows: [] });
    const negative = loanSchedule(
      l,
      [balance('l', '2025-12-01', 1_000_000)],
      [rate('2020-01-01', '5')],
      [],
      '2026-01-01',
    );
    expect(negative.stop).toBe('negative_amortization');
    const balloon = loanSchedule(
      { ...l, maturity_on: '2026-02-01' },
      [balance('l', '2025-12-01', 10_000)],
      [rate('2020-01-01', '0')],
      [],
      '2026-01-01',
    );
    expect(balloon).toMatchObject({ stop: 'maturity', balloon: 8_000n });
    expect(balloon.rows.map((r) => r.status)).toEqual(['unmatched', 'planned']);
  });

  it('mimořádná úhrada do dne splatnosti se započte před zbytkem ke splatnosti', () => {
    const s = loanSchedule(
      { installment_amount: 100, installment_day: 15, maturity_on: '2026-02-20', currency: 'CZK' },
      [balance('l', '2026-01-31', 1_000)],
      [rate('2020-01-01', '12')],
      [
        payment('2026-02-18', 910, {
          kind: 'extra',
          principal: 910,
          interest: 0,
          fees: 0,
          split_source_ref: 'potvrzení',
        }),
      ],
      '2026-01-31',
    );
    expect(s.rows.map((r) => r.due)).toEqual(['2026-02-15']);
    expect(s).toMatchObject({ stop: 'repaid', balloon: null });
  });

  it('splátku po splatnosti už nepočítá: zbytek je jednorázově ke splatnosti', () => {
    const s = loanSchedule(
      { installment_amount: 100, installment_day: 15, maturity_on: '2026-02-20', currency: 'CZK' },
      [balance('l', '2026-01-31', 1_000)],
      [rate('2020-01-01', '12')],
      [],
      '2026-01-31',
    );
    expect(s.rows.map((r) => r.due)).toEqual(['2026-02-15']);
    expect(s).toMatchObject({ stop: 'maturity', balloon: 910n });
  });
});
