import { describe, expect, it } from 'vitest';
import {
  addDays,
  duePeriods,
  gaps,
  missingPeriods,
  periodLabel,
  periodOf,
} from '../src/review/coverage';

const monthly = { frequency: 'monthly' as const, tracking_from: '2025-01-01', grace_days: 10 };

describe('kalendářní období', () => {
  it('určí měsíc, čtvrtletí i rok včetně přestupného února a konce roku', () => {
    expect(periodOf('2024-02-15', 'monthly')).toEqual({ from: '2024-02-01', to: '2024-02-29' });
    expect(periodOf('2025-02-15', 'monthly')).toEqual({ from: '2025-02-01', to: '2025-02-28' });
    expect(periodOf('2025-12-31', 'monthly')).toEqual({ from: '2025-12-01', to: '2025-12-31' });
    expect(periodOf('2025-11-03', 'quarterly')).toEqual({ from: '2025-10-01', to: '2025-12-31' });
    expect(periodOf('2025-04-01', 'quarterly')).toEqual({ from: '2025-04-01', to: '2025-06-30' });
    expect(periodOf('2025-07-09', 'yearly')).toEqual({ from: '2025-01-01', to: '2025-12-31' });
    expect(addDays('2025-12-31', 1)).toBe('2026-01-01');
    expect(periodLabel({ from: '2025-10-01', to: '2025-12-31' }, 'quarterly')).toBe(
      '4. čtvrtletí 2025',
    );
  });
});

describe('mezery v pokrytí', () => {
  it('sjednotí překrývající se výpisy a nesčítá dny', () => {
    const march = { from: '2025-03-01', to: '2025-03-31' };
    // Dva výpisy pokrývají 1.–20. dvakrát (40 dní celkem), 21.–31. ale chybí.
    expect(
      gaps(march, [
        { from: '2025-03-01', to: '2025-03-20' },
        { from: '2025-03-01', to: '2025-03-20' },
      ]),
    ).toEqual([{ from: '2025-03-21', to: '2025-03-31' }]);
    expect(
      gaps(march, [
        { from: '2025-02-20', to: '2025-03-10' },
        { from: '2025-03-05', to: '2025-03-31' },
      ]),
    ).toEqual([]);
    expect(
      gaps(march, [
        { from: '2025-03-05', to: '2025-03-10' },
        { from: '2025-03-15', to: '2025-04-10' },
      ]),
    ).toEqual([
      { from: '2025-03-01', to: '2025-03-04' },
      { from: '2025-03-11', to: '2025-03-14' },
    ]);
    // Navazující výpisy přes hranici roku.
    expect(
      gaps({ from: '2025-12-01', to: '2026-01-31' }, [
        { from: '2025-12-01', to: '2025-12-31' },
        { from: '2026-01-01', to: '2026-01-31' },
      ]),
    ).toEqual([]);
    expect(gaps(march, [])).toEqual([march]);
  });
});

describe('splatná období', () => {
  it('nehlásí neukončený měsíc ani měsíc ve lhůtě', () => {
    const at = (today: string) =>
      duePeriods(monthly, today).periods.map((p) => p.period.from.slice(0, 7));
    expect(at('2025-03-11')).toEqual(['2025-01', '2025-02']);
    // 10. března: únor končí 28. 2., lhůta 10 dní uplyne až 10. 3. včetně.
    expect(at('2025-03-10')).toEqual(['2025-01']);
    expect(at('2025-01-31')).toEqual([]);
  });

  it('začíná začátkem sledování a končí zrušením účtu', () => {
    const r = duePeriods(
      { frequency: 'monthly', tracking_from: '2025-01-15', grace_days: 0 },
      '2025-06-01',
      '2025-03-10',
    );
    expect(r.periods.map((p) => p.required)).toEqual([
      { from: '2025-01-15', to: '2025-01-31' },
      { from: '2025-02-01', to: '2025-02-28' },
      { from: '2025-03-01', to: '2025-03-10' },
    ]);
  });

  it('čtvrtletní a roční období přes hranici roku', () => {
    const q = duePeriods(
      { frequency: 'quarterly', tracking_from: '2024-11-01', grace_days: 15 },
      '2025-04-16',
    );
    expect(q.periods.map((p) => p.required)).toEqual([
      { from: '2024-11-01', to: '2024-12-31' },
      { from: '2025-01-01', to: '2025-03-31' },
    ]);
    const y = duePeriods(
      { frequency: 'yearly', tracking_from: '2024-01-01', grace_days: 30 },
      '2025-01-30',
    );
    expect(y.periods).toEqual([]);
    expect(
      duePeriods({ frequency: 'yearly', tracking_from: '2024-01-01', grace_days: 30 }, '2025-01-31')
        .periods,
    ).toHaveLength(1);
  });

  it('chybějící období hlásí jen nepokryté části po začátku sledování', () => {
    const r = missingPeriods(
      { frequency: 'monthly', tracking_from: '2025-02-01', grace_days: 5 },
      [
        { from: '2024-01-01', to: '2024-12-31' },
        { from: '2025-02-01', to: '2025-02-28' },
        { from: '2025-04-01', to: '2025-04-15' },
      ],
      '2025-05-20',
    );
    expect(r.missing.map((m) => [m.period.from, m.gaps])).toEqual([
      ['2025-03-01', [{ from: '2025-03-01', to: '2025-03-31' }]],
      ['2025-04-01', [{ from: '2025-04-16', to: '2025-04-30' }]],
    ]);
  });
});
