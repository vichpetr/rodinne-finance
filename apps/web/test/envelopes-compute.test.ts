import { describe, expect, it } from 'vitest';
import {
  accountCoverage,
  ceilDiv,
  envelopeCoverage,
  goalPlan,
  isStale,
  monthlyTerms,
  reserveBasis,
  reserveTarget,
  reserveWindow,
  type BalanceEvidence,
  type ExpenseMonth,
} from '../src/envelopes/compute';
import { parseAmount } from '../src/envelopes/domain';
import { planText } from '../src/envelopes/text';

const TODAY = '2026-12-15';

describe('měsíční termíny a příspěvek', () => {
  it('zaokrouhluje nahoru na celé haléře a nikdy nedělí nulou', () => {
    expect(ceilDiv(100n, 3n)).toBe(34n);
    expect(ceilDiv(99n, 3n)).toBe(33n);
    expect(ceilDiv(0n, 3n)).toBe(0n);
    expect(ceilDiv(-5n, 3n)).toBe(0n);
    expect(() => ceilDiv(1n, 0n)).toThrow(RangeError);
  });

  it('termíny jsou 1. dny měsíců po dnešku až do cílového data včetně', () => {
    expect(monthlyTerms(TODAY, '2027-06-30')).toEqual({
      first: '2027-01-01',
      last: '2027-06-01',
      count: 6,
    });
    expect(monthlyTerms(TODAY, '2027-01-01')).toEqual({
      first: '2027-01-01',
      last: '2027-01-01',
      count: 1,
    });
    expect(monthlyTerms(TODAY, '2026-12-31')).toBeNull();
    expect(monthlyTerms(TODAY, TODAY)).toBeNull();
    expect(monthlyTerms('2027-01-01', '2027-01-01')).toBeNull();
    expect(monthlyTerms('2027-01-31', '2027-03-01')?.count).toBe(2);
  });

  it('potřebný příspěvek dosáhne cíle a nepodstřelí ho', () => {
    const plan = goalPlan(300_001, 0n, '2027-03-31', TODAY);
    expect(plan).toMatchObject({
      state: 'saving',
      terms: 3,
      contribution: 100_001n,
      overshoot: 2n,
    });
    if (plan.state !== 'saving') throw new Error('saving');
    expect(plan.contribution * BigInt(plan.terms)).toBeGreaterThanOrEqual(plan.remaining);
    expect(plan.overshoot).toBeLessThan(BigInt(plan.terms));
    expect(goalPlan(100_000, 40_000n, '2027-02-15', TODAY)).toMatchObject({
      state: 'saving',
      remaining: 60_000n,
      terms: 2,
      contribution: 30_000n,
      overshoot: 0n,
    });
  });

  it('cíl dnes, v minulosti, naplněný, nulový a bez data má definovaný výsledek', () => {
    expect(goalPlan(100_000, 0n, TODAY, TODAY)).toEqual({
      state: 'due',
      remaining: 100_000n,
      overdue: false,
    });
    expect(goalPlan(100_000, 10_000n, '2026-01-01', TODAY)).toEqual({
      state: 'due',
      remaining: 90_000n,
      overdue: true,
    });
    expect(goalPlan(100_000, 150_000n, '2027-06-01', TODAY)).toEqual({
      state: 'reached',
      remaining: 0n,
      surplus: 50_000n,
    });
    expect(goalPlan(0, 0n, '2027-06-01', TODAY)).toEqual({
      state: 'reached',
      remaining: 0n,
      surplus: 0n,
    });
    expect(goalPlan(null, 10n, '2027-06-01', TODAY)).toEqual({ state: 'no_target' });
    expect(goalPlan(100, 0n, null, TODAY)).toEqual({ state: 'no_date', remaining: 100n });
    for (const plan of [
      goalPlan(100_000, 0n, TODAY, TODAY),
      goalPlan(1, 0n, '2030-12-31', TODAY),
      goalPlan(5, 9n, '2027-01-01', TODAY),
    ])
      if (plan.state === 'saving') expect(plan.contribution).toBeGreaterThan(0n);
  });

  it('popis plánu uvádí počet termínů a jejich rozsah', () => {
    const text = planText(goalPlan(300_000, 0n, '2027-03-31', TODAY), 'CZK');
    expect(text).toContain('Potřebný příspěvek 1');
    expect(text).toContain('v 3 termínech');
    expect(text).toContain('01. 01. 2027 – 01. 03. 2027');
    expect(planText(goalPlan(1, 0n, '2026-01-01', TODAY), 'CZK')).toContain('minulo');
  });
});

describe('krytí doloženým zůstatkem', () => {
  const ev = (over: Partial<BalanceEvidence> = {}): BalanceEvidence => ({
    accountId: 'a',
    currency: 'CZK',
    balance: 100_000,
    asOf: '2026-11-30',
    verification: 'verified',
    later: 0,
    ...over,
  });

  it('jeden účet pro více obálek: součet přidělení proti zůstatku', () => {
    expect(accountCoverage(ev(), [40_000, 60_000], TODAY)).toMatchObject({
      state: 'covered',
      allocated: 100_000n,
      shortfall: 0n,
      free: 0n,
      stale: false,
    });
    expect(accountCoverage(ev({ balance: 70_000 }), [40_000, 60_000], TODAY)).toMatchObject({
      state: 'short',
      shortfall: 30_000n,
      free: 0n,
    });
  });

  it('chybějící a starý zůstatek přizná', () => {
    expect(
      accountCoverage(ev({ balance: null, asOf: null, verification: 'missing' }), [1], TODAY),
    ).toMatchObject({ state: 'unknown', stale: true, free: null });
    expect(isStale('2026-10-31', TODAY)).toBe(false);
    expect(isStale('2026-10-30', TODAY)).toBe(true);
    const old = accountCoverage(ev({ asOf: '2026-06-30' }), [1], TODAY);
    expect(old).toMatchObject({ state: 'covered', stale: true });
  });

  it('souhrn obálky: nejhorší stav vyhrává', () => {
    const ok = accountCoverage(ev(), [10], TODAY);
    const short = accountCoverage(ev({ balance: 5 }), [10], TODAY);
    const unknown = accountCoverage(ev({ balance: null, verification: 'missing' }), [10], TODAY);
    expect(envelopeCoverage([])).toEqual({ state: 'none', stale: false, unverified: false });
    expect(envelopeCoverage([ok]).state).toBe('covered');
    expect(envelopeCoverage([ok, unknown])).toMatchObject({ state: 'unknown', unverified: true });
    expect(envelopeCoverage([unknown, short]).state).toBe('short');
  });
});

describe('rezerva z výdajů', () => {
  const months = (from: number, n: number, over: Partial<ExpenseMonth> = {}): ExpenseMonth[] =>
    Array.from({ length: n }, (_, i) => {
      const index = from + i;
      const y = 2025 + Math.floor((index - 1) / 12);
      const m = ((index - 1) % 12) + 1;
      return {
        month: `${y}-${String(m).padStart(2, '0')}`,
        movements: 5,
        untyped: 0,
        expenseCzk: -1_000_001,
        missingFx: 0,
        ...over,
      };
    });

  it('okno je 12 posledních ukončených měsíců', () => {
    expect(reserveWindow(TODAY)).toEqual({ from: '2025-12', to: '2026-11' });
    expect(reserveWindow('2027-01-01')).toEqual({ from: '2026-01', to: '2026-12' });
  });

  it('z úplných dat počítá průměr × násobek nahoru na haléře', () => {
    const basis = reserveBasis(reserveWindow(TODAY), months(12, 12));
    expect(basis).toMatchObject({ complete: true, expenses: 12_000_012n, months: 12 });
    expect(reserveTarget(basis, 3)).toBe(3_000_003n);
    expect(
      reserveTarget(reserveBasis(reserveWindow(TODAY), months(12, 12, { expenseCzk: -100 })), 5),
    ).toBe(500n);
    expect(
      reserveTarget(reserveBasis(reserveWindow(TODAY), months(12, 12, { expenseCzk: -7 })), 4),
    ).toBe(28n);
    expect(
      reserveTarget(reserveBasis(reserveWindow(TODAY), months(12, 12, { expenseCzk: -1 })), 3),
    ).toBe(3n);
  });

  it('neúplná data (prázdný měsíc, chybějící kurz, bez typu, žádné výdaje) nic nedoporučí', () => {
    const w = reserveWindow(TODAY);
    const gap = reserveBasis(w, months(12, 11));
    expect(gap.complete).toBe(false);
    expect(gap.emptyMonths).toEqual(['2026-11']);
    expect(reserveTarget(gap, 3)).toBeNull();
    expect(reserveTarget(reserveBasis(w, months(12, 12, { missingFx: 1 })), 3)).toBeNull();
    expect(reserveTarget(reserveBasis(w, months(12, 12, { untyped: 2 })), 3)).toBeNull();
    expect(reserveTarget(reserveBasis(w, months(12, 12, { expenseCzk: 0 })), 3)).toBeNull();
  });
});

describe('částka z formuláře', () => {
  it('čte haléře přesně a přijme nulu', () => {
    expect(parseAmount('1 250,50')).toBe(125_050);
    expect(parseAmount('0')).toBe(0);
    expect(parseAmount('')).toBeNull();
    expect(parseAmount('12.3')).toBe(1230);
    expect(typeof parseAmount('1,234')).toBe('string');
    expect(typeof parseAmount('-5')).toBe('string');
  });
});
