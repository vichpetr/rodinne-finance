import { describe, expect, it } from 'vitest';
import {
  amountCheck,
  expectations,
  fitsIdentity,
  isExpected,
  nextDue,
  periodDate,
  ratioAmount,
  reconcile,
  shareOverflow,
  type Move,
  type Terms,
} from '../src/subscriptions/schedule';
import { parseMoney } from '../src/subscriptions/routes';
import { counterpartyKey } from '../src/recurrence/detect';

const PARTY = 'Syntetická streamovací služba';
const KEY = counterpartyKey(null, PARTY);

const terms = (overrides: Partial<Terms> = {}): Terms => ({
  frequency: 'monthly',
  validFrom: '2025-01-10',
  validTo: null,
  status: 'active',
  pauses: [],
  prices: [{ id: 'p1', validFrom: '2025-01-10', amount: 19900, currency: 'CZK' }],
  ...overrides,
});

const move = (id: string, bookedAt: string, amount = -19900, extra: Partial<Move> = {}): Move => ({
  id,
  tenantId: 't1',
  accountId: 'a1',
  bookedAt,
  amount,
  currency: 'CZK',
  counterpartyAccount: null,
  counterpartyName: PARTY,
  vs: null,
  type: 'expense',
  ...extra,
});

describe('frekvence a splatnosti', () => {
  it('drží konec měsíce a přestupné roky', () => {
    const t = terms({ validFrom: '2025-01-31' });
    expect([1, 2, 3].map((i) => periodDate(t, i))).toEqual([
      '2025-02-28',
      '2025-03-31',
      '2025-04-30',
    ]);
    const y = terms({ frequency: 'yearly', validFrom: '2024-02-29' });
    expect([1, 4].map((i) => periodDate(y, i))).toEqual(['2025-02-28', '2028-02-29']);
    const q = terms({ frequency: 'quarterly', validFrom: '2025-01-15' });
    expect(expectations(q, '2025-01-01', '2025-12-31').map((e) => e.period)).toEqual([
      '2025-01-15',
      '2025-04-15',
      '2025-07-15',
      '2025-10-15',
    ]);
  });

  it('cenová historie: změna ceny nepřepočítá dřívější období', () => {
    const t = terms({
      prices: [
        { id: 'p1', validFrom: '2025-01-10', amount: 19900, currency: 'CZK' },
        { id: 'p2', validFrom: '2025-04-10', amount: 24900, currency: 'CZK' },
      ],
    });
    const list = expectations(t, '2025-01-01', '2025-05-31');
    expect(list.map((e) => [e.period, e.amount, e.priceId])).toEqual([
      ['2025-01-10', 19900, 'p1'],
      ['2025-02-10', 19900, 'p1'],
      ['2025-03-10', 19900, 'p1'],
      ['2025-04-10', 24900, 'p2'],
      ['2025-05-10', 24900, 'p2'],
    ]);
    expect(expectations(terms({ prices: [] }), '2025-01-01', '2025-01-31')[0]).toMatchObject({
      amount: null,
      currency: null,
    });
  });

  it('přerušené a ukončené předplatné nevytváří další očekávání', () => {
    const paused = terms({ status: 'paused', pauses: [{ from: '2025-03-01', to: null }] });
    expect(expectations(paused, '2025-01-01', '2025-12-31').map((e) => e.period)).toEqual([
      '2025-01-10',
      '2025-02-10',
    ]);
    expect(nextDue(paused, '2025-02-15')).toBeNull();
    const resumed = terms({ pauses: [{ from: '2025-03-01', to: '2025-05-01' }] });
    expect(expectations(resumed, '2025-01-01', '2025-06-30').map((e) => e.period)).toEqual([
      '2025-01-10',
      '2025-02-10',
      '2025-05-10',
      '2025-06-10',
    ]);
    const ended = terms({ status: 'ended', validTo: '2025-03-10' });
    expect(expectations(ended, '2025-01-01', '2025-12-31')).toHaveLength(3);
    expect(nextDue(ended, '2025-01-01')).toBeNull();
    expect(isExpected(terms({ status: 'ended' }), '2025-02-10')).toBe(false);
    expect(nextDue(terms(), '2025-02-10')).toMatchObject({ period: '2025-03-10', amount: 19900 });
  });
});

describe('měny a částky', () => {
  const expected = { period: '2025-01-10', amount: 19900, currency: 'CZK', priceId: 'p1' };
  it('odlišnou částku hlásí jen ve stejné měně, neznámý kurz není změna ceny', () => {
    expect(amountCheck(expected, [{ amount: -19900, currency: 'CZK' }]).state).toBe('ok');
    expect(amountCheck(expected, [{ amount: -24900, currency: 'CZK' }])).toMatchObject({
      state: 'differs',
      differenceMinor: 5000,
      currency: 'CZK',
    });
    expect(amountCheck(expected, [{ amount: -799, currency: 'EUR' }])).toMatchObject({
      state: 'fx_unknown',
      differenceMinor: null,
      actualMinor: 799,
      actualCurrency: 'EUR',
    });
    expect(
      amountCheck({ ...expected, amount: null, currency: null }, [{ amount: -1, currency: 'CZK' }])
        .state,
    ).toBe('no_price');
  });

  it('podíly počítá přesně zlomkem a hlídá součet nad celek', () => {
    const share = (
      id: string,
      n: number,
      d: number,
      from = '2025-01-01',
      to: string | null = null,
    ) => ({
      id,
      numerator: n,
      denominator: d,
      validFrom: from,
      validTo: to,
    });
    expect(shareOverflow([share('a', 1, 2), share('b', 1, 2)])).toBeNull();
    expect(shareOverflow([share('a', 1, 2), share('b', 2, 3)])).toBe('2025-01-01');
    expect(
      shareOverflow([share('a', 2, 3, '2025-01-01', '2025-05-31'), share('b', 2, 3, '2025-06-01')]),
    ).toBeNull();
    expect(shareOverflow([share('a', 1, 3), share('b', 1, 3), share('c', 1, 3)])).toBeNull();
    expect(ratioAmount(19900, 1, 4)).toEqual({ minor: 4975, exact: true });
    expect(ratioAmount(10000, 1, 3)).toEqual({ minor: 3333, exact: false });
  });

  it('převádí částku z formuláře přesně podle desetinných míst měny', () => {
    expect(parseMoney('199,90', 'CZK')).toBe(19990);
    expect(parseMoney('1 500', 'CZK')).toBe(150000);
    expect(parseMoney('0.1', 'EUR')).toBe(10);
    expect(parseMoney('100', 'JPY')).toBe(100);
    expect(parseMoney('1,5', 'JPY')).toBeNull();
    expect(parseMoney('1,999', 'CZK')).toBeNull();
    expect(parseMoney('0', 'CZK')).toBeNull();
    expect(parseMoney('-5', 'CZK')).toBeNull();
  });
});

describe('jednoznačnost párování', () => {
  const sub = (id: string, t = terms(), vs: string | null = null, accountId = 'a1') => ({
    id,
    frequency: t.frequency,
    identity: { counterpartyKey: KEY, vs },
    expectations: expectations(t, '2025-01-01', '2025-03-31'),
    source: { tenantId: 't1', accountId },
  });

  it('identita: odchozí platba, stejná protistrana, VS bez vedoucích nul, bez vlastních převodů', () => {
    const id = { counterpartyKey: KEY, vs: '42' };
    expect(fitsIdentity(move('x', '2025-01-10', -1, { vs: '0042' }), id)).toBe(true);
    expect(fitsIdentity(move('x', '2025-01-10', -1, { vs: '43' }), id)).toBe(false);
    expect(fitsIdentity(move('x', '2025-01-10', 100), id)).toBe(false);
    expect(fitsIdentity(move('x', '2025-01-10', -1, { type: 'internal_transfer' }), id)).toBe(
      false,
    );
    expect(fitsIdentity(move('x', '2025-01-10', -1, { counterpartyName: 'Jiný obchod' }), id)).toBe(
      false,
    );
    expect(fitsIdentity(move('x', '2025-01-10'), { counterpartyKey: null, vs: null })).toBe(false);
  });

  it('rozliší jednoznačnou, nejednoznačnou, měnově odlišnou, uhrazenou a chybějící platbu', () => {
    const moves = [
      move('jan', '2025-01-12'),
      move('feb1', '2025-02-09'),
      move('feb2', '2025-02-11'),
      move('mar', '2025-03-10', -799, { currency: 'EUR' }),
      move('far', '2025-01-25'),
    ];
    const result = reconcile([sub('s1')], moves, [], '2025-12-31').get('s1')!;
    expect(result.map((r) => [r.period, r.state])).toEqual([
      ['2025-01-10', 'unique'],
      ['2025-02-10', 'ambiguous'],
      ['2025-03-10', 'review'],
    ]);
    expect(result[0]!.candidates.map((m) => m.id)).toEqual(['jan']);
    expect(result[2]!.otherCurrency.map((m) => m.id)).toEqual(['mar']);
    const none = reconcile([sub('s1')], [], [], '2025-03-12').get('s1')!;
    expect(none.map((r) => r.state)).toEqual(['missing', 'missing', 'pending']);
  });

  it('stejnou platbu nezapočte dvakrát ani ji nenabídne dvěma předplatným', () => {
    const claim = {
      id: 'c1',
      subscriptionId: 's1',
      period: '2025-01-10',
      transactionTenantId: 't1',
      transactionId: 'jan',
      bookedAt: '2025-01-12',
      amount: -24900,
      currency: 'CZK',
    };
    const moves = [move('jan', '2025-01-12'), move('feb', '2025-02-10')];
    const paid = reconcile([sub('s1'), sub('s2')], moves, [claim], '2025-12-31');
    expect(paid.get('s1')![0]).toMatchObject({ state: 'paid', check: { state: 'differs' } });
    expect(paid.get('s2')![0]!.state).toBe('missing');
    // „feb“ sedí do obou předplatných se stejnou protistranou: nikdy se nepřiřadí samo.
    expect(paid.get('s1')![1]!.state).toBe('ambiguous');
    expect(paid.get('s2')![1]!.state).toBe('ambiguous');
    const otherFamily = { ...claim, subscriptionId: '\u0000other' };
    expect(reconcile([sub('s1')], moves, [otherFamily], '2025-12-31').get('s1')![0]!.state).toBe(
      'missing',
    );
  });

  it('kandidáty hledá jen na platícím účtu: stejný dodavatel ze dvou účtů má dvě jednoznačné shody', () => {
    const moves = [
      move('a1-jan', '2025-01-10'),
      { ...move('a2-jan', '2025-01-10'), accountId: 'a2' },
    ];
    const result = reconcile(
      [sub('s1', terms(), null, 'a1'), sub('s2', terms(), null, 'a2')],
      moves,
      [],
      '2025-12-31',
    );
    expect(result.get('s1')![0]).toMatchObject({ state: 'unique' });
    expect(result.get('s1')![0]!.candidates.map((m) => m.id)).toEqual(['a1-jan']);
    expect(result.get('s2')![0]).toMatchObject({ state: 'unique' });
    expect(result.get('s2')![0]!.candidates.map((m) => m.id)).toEqual(['a2-jan']);
    const unreadable = reconcile([{ ...sub('s1'), source: null }], moves, [], '2025-12-31');
    expect(unreadable.get('s1')![0]!.candidates).toEqual([]);
  });
});
