import { describe, expect, it } from 'vitest';
import {
  optionalCategories,
  seriesExclusion,
  seriesGroup,
  seriesLine,
  totals,
  type CostLine,
  type SeriesInput,
} from '../src/recurrence/costs';

const base: SeriesInput = {
  id: 's',
  account_name: 'Běžný',
  currency: 'CZK',
  counterparty_name: 'Vzor',
  counterparty_account: '000000-1234567890/0100',
  counterparty_key: 'account:000000-1234567890/0100',
  vs: '42',
  recurrence: 'monthly',
  status: 'active',
  last_booked_at: '2026-11-20',
  typical_amount: -150000,
  amount_changed: 0,
  conflicts: 0,
  tx_type: 'expense',
  category_id: null,
  linked: 0,
};
const ctx = { isOwnAccount: () => false, subscriptions: [], contracts: [] };

describe('měsíční náklady z pravidelných řad', () => {
  it('v měsíci bere zaplacené platby, jinak další splatnost od poslední platby', () => {
    const paid = [{ series_id: 's', booked_at: '2026-12-03', amount: -160000 }];
    expect(seriesLine(base, paid, '2026-12', '2026-12-17')).toEqual({
      state: 'paid',
      amount: 160000,
      date: '2026-12-03',
    });
    expect(seriesLine(base, [], '2026-12', '2026-12-17')).toEqual({
      state: 'expected',
      amount: 150000,
      date: '2026-12-20',
    });
    expect(seriesLine(base, [], '2026-12', '2026-12-21')!.state).toBe('late');
    expect(seriesLine(base, [], '2026-11', '2026-12-17')).toBeNull();
    expect(seriesLine({ ...base, status: 'ended' }, [], '2027-01', '2026-12-17')).toBeNull();
  });

  it('čtvrtletní a roční platbu nerozpočítává: celá částka jen v měsíci splatnosti', () => {
    const q = { ...base, recurrence: 'quarterly' as const, last_booked_at: '2026-10-05' };
    expect(seriesLine(q, [], '2026-12', '2026-12-01')).toBeNull();
    expect(seriesLine(q, [], '2027-01', '2026-12-01')).toMatchObject({ amount: 150000 });
    const y = { ...base, recurrence: 'yearly' as const, last_booked_at: '2026-03-31' };
    expect(seriesLine(y, [], '2027-03', '2026-12-01')).toMatchObject({ date: '2027-03-31' });
    expect(seriesLine(y, [], '2027-02', '2026-12-01')).toBeNull();
  });

  it('vynechá kartu, vlastní účet, spárované úhrady a řady v evidenci předplatných či smluv', () => {
    expect(seriesExclusion({ ...base, counterparty_account: null }, ctx)).toBe('card');
    expect(seriesExclusion(base, { ...ctx, isOwnAccount: () => true })).toBe('own_account');
    expect(seriesExclusion({ ...base, tx_type: 'internal_transfer' }, ctx)).toBe('own_account');
    expect(seriesExclusion({ ...base, linked: 1 }, ctx)).toBe('linked');
    const same = { counterparty_key: base.counterparty_key, vs: null };
    expect(seriesExclusion(base, { ...ctx, subscriptions: [same] })).toBe('subscription');
    expect(seriesExclusion(base, { ...ctx, contracts: [{ ...same, vs: '42' }] })).toBe('contract');
    expect(seriesExclusion(base, { ...ctx, contracts: [{ ...same, vs: '7' }] })).toBeNull();
  });

  it('skupinu určí typ a kategorie včetně nadřazené, součty po měnách a neznámé zvlášť', () => {
    const optional = optionalCategories([
      { id: 'gifts', parent_id: null, optional_cost: 1 },
      { id: 'charity', parent_id: 'gifts', optional_cost: 0 },
      { id: 'loop', parent_id: 'loop', optional_cost: 0 },
    ]);
    expect([...optional].sort()).toEqual(['charity', 'gifts']);
    expect(seriesGroup({ ...base, category_id: 'charity' }, optional)).toBe('optional');
    expect(seriesGroup({ ...base, tx_type: 'investment', category_id: 'charity' }, optional)).toBe(
      'savings',
    );
    expect(seriesGroup(base, optional)).toBe('essential');
    const line = (amount: number | null, currency = 'CZK'): CostLine => ({
      source: 'contract',
      key: String(amount),
      group: 'essential',
      section: 'x',
      label: 'x',
      details: [],
      frequency: null,
      currency,
      amount,
      state: 'expected',
      date: null,
      warnings: [],
    });
    const t = totals([line(100), line(200), line(null), line(5, 'EUR')]).essential;
    expect(Object.fromEntries(t.amounts)).toEqual({ CZK: 300, EUR: 5 });
    expect(t.unknown).toBe(1);
  });
});
