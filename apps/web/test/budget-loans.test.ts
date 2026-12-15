import { describe, expect, it } from 'vitest';
import {
  loanBudget,
  openInMonth,
  type BudgetLoan,
  type BudgetLoanPayment,
} from '../src/budget/loans';
import { closedLoanInterest, type FxRate } from '../src/networth/compute';

const loan = (over: Partial<BudgetLoan> = {}): BudgetLoan => ({
  id: 'l1',
  name: 'Hypotéka',
  counterparty: 'Testovací banka',
  direction: 'liability',
  currency: 'CZK',
  opened_on: '2020-01-10',
  maturity_on: null,
  closed_on: null,
  installment_amount: 1_200_000,
  installment_day: 15,
  ...over,
});
let seq = 0;
const pay = (
  paid_on: string,
  amount: number,
  kind: 'regular' | 'extra' = 'regular',
  loan_id = 'l1',
): BudgetLoanPayment => ({ id: `p${++seq}`, loan_id, kind, paid_on, amount });

describe('splátky úvěrů v rozpočtu', () => {
  it('den splatnosti se zkrátí na konec měsíce včetně přestupného února a 30denního měsíce', () => {
    const l = loan({ installment_day: 31 });
    const [jan, feb] = loanBudget([l], [], [], '2028-01-05');
    expect(jan.lines[0]!.due).toBe('2028-01-31');
    expect(feb.lines[0]!.due).toBe('2028-02-29');
    expect(loanBudget([l], [], [], '2027-01-05')[1].lines[0]!.due).toBe('2027-02-28');
    expect(loanBudget([l], [], [], '2027-03-05')[1].lines[0]!.due).toBe('2027-04-30');
    const [dec, next] = loanBudget([l], [], [], '2026-12-15');
    expect([dec.month, next.month]).toEqual(['2026-12', '2027-01']);
  });

  it('bez evidované splátky použije poslední pravidelnou platbu jako označený odhad', () => {
    const l = loan({ installment_amount: null, installment_day: null });
    const payments = [
      pay('2026-10-14', 1_100_000),
      pay('2026-11-14', 1_150_000),
      pay('2026-11-20', 500_000, 'extra'),
      pay('2026-11-10', 1_000_000, 'regular', 'jiny'),
    ];
    const [dec, jan] = loanBudget([l], payments, [], '2026-12-15');
    const line = dec.lines[0]!;
    expect(line).toMatchObject({
      expected: 1_150_000n,
      basis: 'last_payment',
      basisDate: '2026-11-14',
      due: null,
      status: 'waiting',
    });
    expect(jan.lines[0]!.basis).toBe('last_payment');
    expect(dec.currencies[0]).toMatchObject({ expected: 1_150_000n, estimated: 1, unknown: 0 });
  });

  it('bez splátky i platby je částka neznámá, ne nula', () => {
    const l = loan({ installment_amount: null, installment_day: null });
    const known = loan({ id: 'l2', installment_amount: 300_000 });
    const [dec] = loanBudget([l, known], [], [], '2026-12-15');
    expect(dec.lines.find((x) => x.loan.id === 'l1')!.expected).toBeNull();
    expect(dec.unknown).toBe(1);
    expect(dec.currencies).toEqual([
      {
        currency: 'CZK',
        expected: 300_000n,
        remaining: 300_000n,
        paid: 0n,
        extra: 0n,
        unknown: 1,
        unknownRemaining: 1,
        estimated: 0,
      },
    ]);
    expect(dec.czkRemaining.known).toBe(300_000n);
  });

  it('stav zaplaceno, čeká a po splatnosti; mimořádná úhrada není pravidelná splátka', () => {
    const paid = loan({ id: 'paid', installment_day: 10 });
    const overdue = loan({ id: 'over', installment_day: 10 });
    const today = loan({ id: 'today', installment_day: 15 });
    const later = loan({ id: 'later', installment_day: 20 });
    const payments = [
      pay('2026-12-10', 1_190_000, 'regular', 'paid'),
      pay('2026-12-11', 5_000_000, 'extra', 'over'),
      pay('2027-01-02', 1_200_000, 'regular', 'later'),
    ];
    const [dec, jan] = loanBudget([paid, overdue, today, later], payments, [], '2026-12-15');
    const st = (m: typeof dec) => Object.fromEntries(m.lines.map((l) => [l.loan.id, l.status]));
    expect(st(dec)).toEqual({ paid: 'paid', over: 'overdue', today: 'waiting', later: 'waiting' });
    expect(st(jan)).toEqual({ paid: 'waiting', over: 'waiting', today: 'waiting', later: 'paid' });
    const p = dec.lines.find((l) => l.loan.id === 'paid')!;
    expect([p.paid, p.paidCount]).toEqual([1_190_000n, 1]);
    const o = dec.lines.find((l) => l.loan.id === 'over')!;
    expect([o.extraCount, o.extra, o.paid]).toEqual([1, 5_000_000n, null]);
    expect(dec.currencies[0]).toMatchObject({
      expected: 4_800_000n,
      paid: 1_190_000n,
      remaining: 3_600_000n,
      extra: 5_000_000n,
    });
  });

  it('uzavřený úvěr, úvěr po splatnosti, pohledávka a úvěr od příštího měsíce', () => {
    const loans = [
      loan({ id: 'closed', closed_on: '2026-11-30' }),
      loan({ id: 'closing', closed_on: '2027-01-10' }),
      loan({ id: 'matured', maturity_on: '2026-11-15' }),
      loan({ id: 'matures', maturity_on: '2026-12-15' }),
      loan({ id: 'receivable', direction: 'receivable' }),
      loan({ id: 'starts', opened_on: '2027-01-05' }),
    ];
    const [dec, jan] = loanBudget(loans, [], [], '2026-12-15');
    expect(dec.lines.map((l) => l.loan.id)).toEqual(['closing', 'matures']);
    expect(jan.lines.map((l) => l.loan.id)).toEqual(['starts']);
    expect(openInMonth(loans[1]!, '2026-12')).toBe(true);
    expect(openInMonth(loans[1]!, '2027-01')).toBe(false);
  });

  it('měny se nesčítají; Kč jen kurzem ČNB nejvýš 10 dní starým, bez kurzu známý mezisoučet', () => {
    const loans = [
      loan({ id: 'czk' }),
      loan({ id: 'eur', currency: 'EUR', installment_amount: 50_000 }),
      loan({ id: 'usd', currency: 'USD', installment_amount: 10_000 }),
      loan({ id: 'jpy', currency: 'JPY', installment_amount: 10_000 }),
    ];
    const rates: FxRate[] = [
      { currency: 'EUR', rate_date: '2026-12-14', czk_per_unit: 25 },
      { currency: 'USD', rate_date: '2026-12-04', czk_per_unit: 22 },
      { currency: 'JPY', rate_date: '2026-12-14', czk_per_unit: 0.15 },
    ];
    const [dec] = loanBudget(loans, [], rates, '2026-12-15');
    expect(dec.currencies.map((t) => [t.currency, t.expected])).toEqual([
      ['CZK', 1_200_000n],
      ['EUR', 50_000n],
      ['JPY', 10_000n],
      ['USD', 10_000n],
    ]);
    // 500 EUR × 25 = 12 500 Kč; 10 000 JPY (bez haléřů) × 0,15 = 1 500 Kč; USD má kurz starší než 10 dní.
    expect(dec.czkExpected.known).toBe(1_200_000n + 1_250_000n + 150_000n);
    expect(dec.czkExpected.missingRates).toEqual(['USD']);
    expect(dec.czkExpected.rates.map((r) => r.currency)).toEqual(['EUR', 'JPY']);
    const [noRates] = loanBudget(loans, [], [], '2026-12-15');
    expect(noRates.czkExpected).toEqual({
      known: 1_200_000n,
      missingRates: ['EUR', 'JPY', 'USD'],
      rates: [],
    });
  });
});

describe('úrok uzavřeného úvěru', () => {
  const p = (amount: number, interest: number | null) => ({ amount, interest });
  it('doložený součet, odhad, neznámý', () => {
    expect(closedLoanInterest({ original_principal: 1000 }, [p(600, 50), p(600, 70)])).toEqual({
      kind: 'documented',
      amount: 120n,
      payments: 2,
    });
    expect(closedLoanInterest({ original_principal: 1000 }, [p(600, 50), p(600, null)])).toEqual({
      kind: 'estimate',
      amount: 200n,
      payments: 2,
    });
    expect(closedLoanInterest({ original_principal: null }, [p(600, null)])).toEqual({
      kind: 'unknown',
      reason: 'no_principal',
    });
    expect(closedLoanInterest({ original_principal: 1000 }, [p(600, null)])).toEqual({
      kind: 'unknown',
      reason: 'incomplete',
    });
    expect(closedLoanInterest({ original_principal: 1000 }, [])).toEqual({
      kind: 'unknown',
      reason: 'no_payments',
    });
  });
});
