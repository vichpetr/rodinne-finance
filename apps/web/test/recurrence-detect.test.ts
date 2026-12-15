import { describe, expect, it } from 'vitest';
import {
  analyseGroup,
  counterpartyKey,
  coveredYears,
  detectAccount,
  shiftMonths,
  type AccountMove,
} from '../src/recurrence/detect';

const A = '000000-1111111111/0100';
const B = '000000-2222222222/0300';
let seq = 0;
function move(date: string, amount: number, extra: Partial<AccountMove> = {}): AccountMove {
  return {
    id: `m${String(++seq).padStart(4, '0')}`,
    date,
    amount,
    currency: 'CZK',
    counterpartyAccount: A,
    counterpartyName: null,
    vs: null,
    exempt: false,
    ...extra,
  };
}
const TODAY = '2026-12-15';
function run(moves: AccountMove[], covered: number[] = []) {
  return detectAccount(moves, { today: TODAY, covered: new Set(covered) });
}
const decisionsOf = (moves: AccountMove[], covered: number[] = []) => {
  const { decisions } = run(moves, covered);
  return moves.map((m) => decisions.get(m.id) ?? null);
};
const months = (year: number, day: number, amount: number, count = 12, extra = {}) =>
  Array.from({ length: count }, (_, i) =>
    move(
      `${year}-${String(i + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      amount,
      extra,
    ),
  );

describe('kalendářní posun', () => {
  it('drží konce měsíců a přestupné roky', () => {
    expect(shiftMonths('2025-01-31', 1)).toBe('2025-02-28');
    expect(shiftMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(shiftMonths('2025-02-28', 1)).toBe('2025-03-31');
    expect(shiftMonths('2025-01-30', 1)).toBe('2025-02-28');
    expect(shiftMonths('2025-03-15', 3)).toBe('2025-06-15');
    expect(shiftMonths('2024-02-29', 12)).toBe('2025-02-28');
    expect(shiftMonths('2023-02-28', 12)).toBe('2024-02-29');
    expect(shiftMonths('2025-11-30', 2)).toBe('2026-01-31');
  });

  it('pokrytý je jen uzavřený rok s pohybem v každém měsíci', () => {
    const full = Array.from({ length: 12 }, (_, i) => `2024-${String(i + 1).padStart(2, '0')}-10`);
    const gap = full.filter((d) => !d.startsWith('2023-07')).map((d) => d.replace('2024', '2023'));
    const current = full.map((d) => d.replace('2024', '2026'));
    expect([...coveredYears([...full, ...gap.slice(0, 11), ...current], TODAY)]).toEqual([2024]);
  });
});

describe('identita protistrany', () => {
  it('používá protiúčet, jinak dostatečně konkrétní název', () => {
    const key = counterpartyKey(A, 'X');
    expect(key).toMatch(/^account:[^ ]+\/0100$/);
    expect(counterpartyKey(` ${A.replace('/', ' / ')} `, null)).toBe(key);
    expect(counterpartyKey(B, 'X')).not.toBe(key);
    expect(counterpartyKey('000000-0000000000/0000', 'Kavárna U Lípy')).toBe('name:kavarna u lipy');
    expect(counterpartyKey(null, 'Kavárna  u lípy!')).toBe('name:kavarna u lipy');
    expect(counterpartyKey(null, 'AB 12')).toBeNull();
    expect(counterpartyKey(null, '  ')).toBeNull();
  });
});

describe('detekce intervalu', () => {
  it('měsíční platby přes konce měsíců a únor v přestupném i nepřestupném roce', () => {
    const plain = ['2025-01-31', '2025-02-28', '2025-03-31', '2025-04-30'].map((d) =>
      move(d, -50000),
    );
    expect(decisionsOf(plain)).toEqual(['monthly', 'monthly', 'monthly', 'monthly']);
    const leap = ['2024-01-31', '2024-02-29', '2024-03-31'].map((d) => move(d, -50000));
    expect(decisionsOf(leap)).toEqual(['monthly', 'monthly', 'monthly']);
  });

  it('snese posun kvůli víkendu, ale ne odchylku nad toleranci', () => {
    const shifted = ['2025-03-03', '2025-04-01', '2025-05-02', '2025-06-02'].map((d) =>
      move(d, -1000),
    );
    expect(decisionsOf(shifted)).toEqual(['monthly', 'monthly', 'monthly', 'monthly']);
    const drifting = ['2025-03-01', '2025-04-08', '2025-05-16'].map((d) => move(d, -1000));
    expect(decisionsOf(drifting)).toEqual([null, null, null]);
  });

  it('čtvrtletní a roční řady s doloženými roky', () => {
    const quarterly = ['2025-01-15', '2025-04-15', '2025-07-16', '2025-10-14'].map((d) =>
      move(d, -300000),
    );
    expect(decisionsOf(quarterly)).toEqual(['quarterly', 'quarterly', 'quarterly', 'quarterly']);
    const yearly = [move('2023-05-10', -120000), move('2024-05-12', -121000)];
    expect(decisionsOf(yearly)).toEqual(['yearly', 'yearly']);
    expect(decisionsOf([move('2024-05-10', -120000)])).toEqual([null]);
  });

  it('dvě měsíční platby nic neprokazují, ani jednorázovost v pokrytém roce', () => {
    const two = [move('2024-03-05', -9900), move('2024-04-05', -9900)];
    expect(decisionsOf(two, [2024])).toEqual([null, null]);
    expect(run(two, [2024]).series).toEqual([]);
  });

  it('náhodné časté nákupy stejné částky nedělají měsíční řadu', () => {
    const weekly = Array.from({ length: 52 }, (_, i) =>
      move(new Date(Date.UTC(2024, 0, 2 + i * 7)).toISOString().slice(0, 10), -8900, {
        counterpartyAccount: null,
        counterpartyName: 'Kavárna Na Rohu',
      }),
    );
    const result = run(weekly, [2024]);
    expect(result.series).toEqual([]);
    expect(new Set(weekly.map((m) => result.decisions.get(m.id)))).toEqual(new Set(['irregular']));
  });

  it('časově pravidelné platby s velmi odlišnými částkami nechá neurčené', () => {
    const amounts = [-10000, -45000, -12000, -80000, -30000, -61000];
    const bills = amounts.map((a, i) => move(`2024-0${i + 1}-20`, a));
    expect(decisionsOf(bills, [2024])).toEqual(amounts.map(() => null));
  });

  it('jedna platba navíc řadu nerozbije a sama je jednorázová', () => {
    const rent = months(2024, 1, -1500000);
    const deposit = move('2024-03-10', -3000000);
    const all = [...rent, deposit];
    const result = run(all, [2024]);
    expect(rent.map((m) => result.decisions.get(m.id))).toEqual(rent.map(() => 'monthly'));
    expect(result.decisions.get(deposit.id)).toBe('one_off');
    expect(result.series).toHaveLength(1);
    expect(result.series[0]).toMatchObject({ interval: 'monthly', typicalAmount: -1500000 });
  });
});

describe('neslučuje různé skupiny', () => {
  it('protistrany, měny a směry se nesčítají, i když by spolu dávaly měsíční řadu', () => {
    const byParty = [
      '2025-01-10',
      '2025-02-10',
      '2025-03-10',
      '2025-04-10',
      '2025-05-10',
      '2025-06-10',
    ].map((d, i) => move(d, -20000, { counterpartyAccount: i % 2 ? B : A }));
    expect(run(byParty).series).toEqual([]);
    const byCurrency = byParty.map((m, i) => ({
      ...m,
      counterpartyAccount: A,
      currency: i % 2 ? 'EUR' : 'CZK',
    }));
    expect(run(byCurrency).series).toEqual([]);
    const byDirection = byParty.map((m, i) => ({
      ...m,
      counterpartyAccount: A,
      amount: i % 2 ? 20000 : -20000,
    }));
    expect(run(byDirection).series).toEqual([]);
  });

  it('bez identity protistrany pohyb neurčí', () => {
    const anonymous = months(2024, 5, -1000, 12, { counterpartyAccount: null });
    expect(decisionsOf(anonymous, [2024])).toEqual(anonymous.map(() => null));
  });

  it('stálé variabilní symboly oddělí dvě smlouvy u téže protistrany', () => {
    const flatA = months(2024, 15, -150000, 12, { vs: '1001' });
    const flatB = months(2024, 15, -90000, 12, { vs: '2002' });
    const result = run([...flatA, ...flatB]);
    expect(result.series.map((s) => [s.vs, s.interval, s.typicalAmount]).sort()).toEqual([
      ['1001', 'monthly', -150000],
      ['2002', 'monthly', -90000],
    ]);
  });
});

describe('změna částky', () => {
  it('upozorní na novou částku proti doložené pravidelné platbě', () => {
    const series = [...months(2026, 3, -19900, 6), move('2026-07-03', -24900)];
    const [s] = run(series).series;
    expect(s).toMatchObject({
      interval: 'monthly',
      typicalAmount: -19900,
      lastAmount: -24900,
      previousAmount: -19900,
      amountChangedAt: '2026-07-03',
      amountChanged: true,
      status: 'ended',
    });
  });

  it('po druhé platbě v nové výši je nová částka doložená a změna zůstane v historii', () => {
    const series = [
      ...months(2026, 3, -19900, 9),
      move('2026-10-03', -24900),
      move('2026-11-03', -24900),
      move('2026-12-03', -24900),
    ];
    const [s] = run(series).series;
    expect(s).toMatchObject({
      typicalAmount: -24900,
      previousAmount: -19900,
      amountChangedAt: '2026-10-03',
      amountChanged: false,
      status: 'active',
      nextExpectedAt: '2027-01-03',
      transactionIds: series.map((m) => m.id),
    });
  });

  it('drobné kolísání kurzu není změna částky', () => {
    const fx = [-25100, -25300, -24900, -25200].map((a, i) => move(`2026-0${i + 6}-12`, a));
    const [s] = run(fx).series;
    expect(s).toMatchObject({ amountChanged: false, previousAmount: null, typicalAmount: -25100 });
  });
});

describe('jednorázové a nahodilé platby', () => {
  it('méně než tři platby v pokrytém roce jsou jednorázové, výjimka je nahodilá', () => {
    const rare = [move('2024-03-02', -5000), move('2024-09-20', -7000)];
    expect(decisionsOf(rare, [2024])).toEqual(['one_off', 'one_off']);
    const exempt = rare.map((m) => ({ ...m, exempt: true }));
    expect(decisionsOf(exempt, [2024])).toEqual(['irregular', 'irregular']);
  });

  it('tři a více nepravidelných plateb za rok jsou nahodilé', () => {
    const often = ['2024-01-07', '2024-03-19', '2024-08-02'].map((d, i) =>
      move(d, -1000 * (i + 1)),
    );
    expect(decisionsOf(often, [2024])).toEqual(['irregular', 'irregular', 'irregular']);
  });

  it('nepokrytý nebo probíhající rok nic neprokazuje', () => {
    const rare = [move('2024-03-02', -5000), move('2026-03-02', -5000)];
    expect(decisionsOf(rare, [])).toEqual([null, null]);
    expect(decisionsOf(rare, [2024, 2026])).toEqual(['one_off', null]);
  });
});

describe('analýza skupiny', () => {
  it('pozná dvě prolínající se řady s různou částkou', () => {
    const a = months(2025, 1, 50000);
    const b = months(2025, 3, 150000);
    const merged = [...a, ...b].sort((x, y) => x.date.localeCompare(y.date));
    const result = analyseGroup(merged);
    expect(result.regular.map((r) => r.moves.length).sort()).toEqual([12, 12]);
  });
});

describe('dvě smlouvy ve stejný den', () => {
  it('pozná obě řady i když se pořadí podle ID střídá', () => {
    const moves: AccountMove[] = [];
    for (let m = 1; m <= 12; m++) {
      const date = `2024-${String(m).padStart(2, '0')}-10`;
      const [x, y] = m % 2 ? [-10000, -50000] : [-50000, -10000];
      moves.push(move(date, x), move(date, y));
    }
    expect(decisionsOf(moves, [2024]).every((d) => d === 'monthly')).toBe(true);
  });
});
