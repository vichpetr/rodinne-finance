import { describe, expect, it } from 'vitest';
import {
  rentalResult,
  splitShare,
  subscriptionBudget,
  type Mapping,
  type SourceRow,
} from '../src/budget/compute';
import { parseShare } from '../src/budget/domain';
import type { Terms } from '../src/subscriptions/schedule';

const YEAR = { from: '2025-01-01', to: '2025-12-31' };
const terms = (over: Partial<Terms>): Terms => ({
  frequency: 'monthly',
  validFrom: '2025-01-10',
  validTo: null,
  status: 'active',
  pauses: [],
  prices: [{ id: 'p1', validFrom: '2025-01-01', amount: 10000, currency: 'CZK' }],
  ...over,
});
const czk = (b: { expected: Map<string, bigint> }) => b.expected.get('CZK');

describe('očekávání pravidelných plateb bez dvojí normalizace', () => {
  it('měsíční platba sečte skutečné splatnosti s cenou platnou k nim, ne dvanáctinásobek aktuální ceny', () => {
    const b = subscriptionBudget(
      terms({
        prices: [
          { id: 'p1', validFrom: '2025-01-01', amount: 10000, currency: 'CZK' },
          { id: 'p2', validFrom: '2025-07-01', amount: 12000, currency: 'CZK' },
        ],
      }),
      YEAR,
      YEAR,
      '2025-12-31',
      '2025-12-31',
    );
    expect(b.periods).toBe(12);
    expect(czk(b)).toBe(6n * 10000n + 6n * 12000n);
    expect(b.annual.get('CZK')).toBe(132000n);
    expect(b.price?.amount).toBe(12000);
  });

  it('čtvrtletní platba je čtyřikrát ročně a roční jednou celou částkou', () => {
    const q = subscriptionBudget(
      terms({ frequency: 'quarterly' }),
      YEAR,
      YEAR,
      '2025-12-31',
      '2025-12-31',
    );
    expect(q.periods).toBe(4);
    expect(czk(q)).toBe(40000n);
    const y = subscriptionBudget(
      terms({
        frequency: 'yearly',
        validFrom: '2024-03-01',
        prices: [{ id: 'p', validFrom: '2024-01-01', amount: 360000, currency: 'CZK' }],
      }),
      YEAR,
      YEAR,
      '2025-12-31',
      '2025-12-31',
    );
    expect(y.periods).toBe(1);
    expect(czk(y)).toBe(360000n);
    // Výběr jednoho měsíce bez splatnosti roční platby nic neočekává (žádný dvanáctinový podíl).
    const month = { from: '2025-05-01', to: '2025-05-31' };
    expect(
      subscriptionBudget(
        terms({
          frequency: 'yearly',
          validFrom: '2024-03-01',
          prices: [{ id: 'p', validFrom: '2024-01-01', amount: 360000, currency: 'CZK' }],
        }),
        month,
        { from: '2025-05-01', to: '2026-04-30' },
        '2025-12-31',
        '2025-05-31',
      ).expected.size,
    ).toBe(0);
  });

  it('ukončená platba respektuje platnost a neúplný rok rozliší splatné do dneška', () => {
    const ended = subscriptionBudget(
      terms({ status: 'ended', validTo: '2025-06-30' }),
      YEAR,
      YEAR,
      '2025-12-31',
      '2025-12-31',
    );
    expect(ended.periods).toBe(6);
    expect(czk(ended)).toBe(60000n);
    const running = subscriptionBudget(terms({}), YEAR, YEAR, '2025-05-15', '2025-05-15');
    expect(running.periods).toBe(12);
    expect(running.duePeriods).toBe(5);
    expect(running.due.get('CZK')).toBe(50000n);
  });

  it('splatnost bez ceny je neznámá, ne nula, a měny se nesčítají', () => {
    const b = subscriptionBudget(
      terms({
        prices: [
          { id: 'a', validFrom: '2025-03-01', amount: 500, currency: 'EUR' },
          { id: 'b', validFrom: '2025-09-01', amount: 15000, currency: 'CZK' },
        ],
      }),
      YEAR,
      YEAR,
      '2025-12-31',
      '2025-12-31',
    );
    expect(b.unpriced).toBe(2);
    expect(b.expected.get('EUR')).toBe(3000n);
    expect(b.expected.get('CZK')).toBe(60000n);
  });
});

describe('podíl s deterministickým zaokrouhlením', () => {
  it('zachová původní částku a zaokrouhlí polovinu od nuly', () => {
    expect(splitShare(-1000, 1, 3)).toEqual({ part: -333, rest: -667 });
    expect(splitShare(-101, 1, 2)).toEqual({ part: -51, rest: -50 });
    expect(splitShare(101, 1, 2)).toEqual({ part: 51, rest: 50 });
    expect(splitShare(-2000, 2, 3)).toEqual({ part: -1333, rest: -667 });
    for (const [a, n, d] of [
      [-123457, 7, 13],
      [99999, 1, 7],
      [-1, 1, 3],
    ] as const) {
      const s = splitShare(a, n, d);
      expect(s.part + s.rest).toBe(a);
    }
    expect(() => splitShare(100, 0, 1)).toThrow(RangeError);
    expect(() => splitShare(100, 3, 2)).toThrow(RangeError);
  });

  it('podíl z formuláře je jen výslovný zlomek nebo procenta', () => {
    expect(parseShare('')).toBeNull();
    expect(parseShare('1/2')).toEqual({ numerator: 1, denominator: 2 });
    expect(parseShare(' 35 % ')).toEqual({ numerator: 35, denominator: 100 });
    expect(typeof parseShare('polovina')).toBe('string');
    expect(typeof parseShare('3/2')).toBe('string');
    expect(typeof parseShare('0/5')).toBe('string');
  });
});

const mapping = (over: Partial<Mapping>): Mapping => ({
  id: 'm',
  property_id: 'flat',
  role: 'rent',
  category_id: 'c-rent',
  account_id: null,
  share_numerator: 1,
  share_denominator: 1,
  share_evidence: 'smlouva',
  valid_from: '2025-01-01',
  valid_to: null,
  ...over,
});
const row = (over: Partial<SourceRow>): SourceRow => ({
  id: crypto.randomUUID(),
  account_id: 'a1',
  booked_at: '2025-03-05',
  currency: 'CZK',
  category_id: 'c-rent',
  type: 'income',
  amount: 1500000,
  amount_czk: null,
  cash: false,
  ...over,
});

describe('výsledek pronajímané nemovitosti', () => {
  it('odliší provozní výsledek od peněžního toku po splátce a přizná chybějící rozdělení úvěru', () => {
    const maps = [
      mapping({ id: 'rent' }),
      mapping({ id: 'svj', role: 'association', category_id: 'c-svj' }),
      mapping({
        id: 'loan',
        role: 'loan_payment',
        category_id: 'c-loan',
        share_numerator: 1,
        share_denominator: 3,
      }),
    ];
    const r = rentalResult('flat', maps, [
      row({ amount: 1500000 }),
      row({ category_id: 'c-svj', type: 'expense', amount: -300000 }),
      // Vratka přeplatku SVJ náklad sníží.
      row({ category_id: 'c-svj', type: 'expense', amount: 50000 }),
      row({ category_id: 'c-loan', type: 'expense', amount: -1000000 }),
    ]);
    expect(r.operating.get('CZK')).toBe(1500000n - 300000n + 50000n);
    expect(r.roles.loan_payment.amount.get('CZK')).toBe(-333333n);
    expect(r.cashflow.get('CZK')).toBe(1250000n - 333333n);
    expect(r.unsplitLoan).toBe(1);
    expect(r.splitAvailable).toBe(false);
    const loan = r.included.find((i) => i.mapping.id === 'loan')!;
    expect(loan.part + loan.rest).toBe(-1000000);
    expect(r.roles.energy.status).toBe('none');
  });

  it('rozdělení jistiny a úroku je vidět, když je doložené', () => {
    const r = rentalResult(
      'flat',
      [
        mapping({ id: 'i', role: 'loan_interest', category_id: 'c-int' }),
        mapping({ id: 'p', role: 'loan_principal', category_id: 'c-pri' }),
      ],
      [
        row({ category_id: 'c-int', type: 'expense', amount: -200000 }),
        row({ category_id: 'c-pri', type: 'expense', amount: -800000 }),
      ],
    );
    expect(r.splitAvailable).toBe(true);
    expect(r.unsplitLoan).toBe(0);
    expect(r.operating.size).toBe(0);
    expect(r.cashflow.get('CZK')).toBe(-1000000n);
  });

  it('vyloučí převody, nenastavený podíl, jiný účet, platnost, nejednoznačnost a podíly nad celek', () => {
    const maps = [
      mapping({ id: 'rent', account_id: 'a1', valid_to: '2025-06-30' }),
      mapping({
        id: 'svj',
        role: 'association',
        category_id: 'c-svj',
        share_numerator: null,
        share_denominator: null,
        share_evidence: null,
      }),
      mapping({ id: 'e1', role: 'energy', category_id: 'c-en' }),
      mapping({ id: 'e2', role: 'repairs', category_id: 'c-en' }),
      mapping({
        id: 'l1',
        role: 'loan_payment',
        category_id: 'c-loan',
        share_numerator: 2,
        share_denominator: 3,
      }),
      mapping({
        id: 'l2',
        property_id: 'other',
        role: 'loan_payment',
        category_id: 'c-loan',
        share_numerator: 1,
        share_denominator: 2,
      }),
    ];
    const r = rentalResult('flat', maps, [
      row({ type: 'internal_transfer' }),
      row({ account_id: 'a2' }),
      row({ booked_at: '2025-08-01' }),
      row({ category_id: 'c-svj', type: 'expense', amount: -100 }),
      row({ category_id: 'c-en', type: 'expense', amount: -100 }),
      row({ category_id: 'c-loan', type: 'expense', amount: -100 }),
      row({ category_id: 'c-jine', type: 'expense', amount: -100 }),
    ]);
    expect(r.included).toHaveLength(0);
    expect(r.excluded.map((e) => e.reason)).toEqual([
      'transfer',
      'account',
      'validity',
      'unset',
      'ambiguous',
      'overflow',
    ]);
    expect(r.roles.association.status).toBe('unset');
    expect(r.operating.size).toBe(0);
  });

  it('CZK pohyb bez uloženého přepočtu se do Kč počítá původní částkou', () => {
    const r = rentalResult(
      'flat',
      [mapping({ share_numerator: 1, share_denominator: 3 })],
      [row({ amount: 100000, amount_czk: null }), row({ amount: -1000, amount_czk: null })],
    );
    expect(r.operatingCzk).toEqual({ known: 33333n - 333n, missing: 0 });
    expect(r.cashflowCzk.missing).toBe(0);
    expect(r.roles.rent.czkMissing).toBe(0);
    expect(r.included[0]!.czkPart).toBe(33333);
  });

  it('chybějící kurz se počítá jako neznámý, ne nula, a měny se nesčítají', () => {
    const r = rentalResult(
      'flat',
      [mapping({ share_numerator: 1, share_denominator: 2 })],
      [
        row({ amount: 100000, amount_czk: 100000 }),
        row({ amount: 1000, currency: 'EUR', amount_czk: null }),
        row({ amount: 1001, currency: 'EUR', amount_czk: 25000 }),
      ],
    );
    expect(r.operating.get('CZK')).toBe(50000n);
    expect(r.operating.get('EUR')).toBe(500n + 501n);
    expect(r.operatingCzk).toEqual({ known: 50000n + 12500n, missing: 1 });
  });
});
