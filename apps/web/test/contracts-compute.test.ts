import { describe, expect, it } from 'vitest';
import {
  addMonths,
  amountAt,
  contractEvents,
  contractGaps,
  dueDates,
  matchesKeys,
  noticeDeadline,
  noticeText,
  periodBoundaries,
  reconcile,
  type Contract,
  type ContractAmount,
  type Tx,
} from '../src/contracts/compute';

const base: Contract = {
  id: 'c1',
  name: 'Pojištění domácnosti',
  kind: 'insurance',
  provider: 'Testovací pojišťovna',
  contract_identifier: 'POJ-0001',
  person_id: null,
  currency: 'CZK',
  payment_frequency: 'monthly',
  payment_anchor_on: '2026-01-31',
  payment_counterparty_account: '000000-1234567890/0100',
  payment_counterparty_name: null,
  payment_vs: '777',
  valid_from: '2025-03-01',
  valid_to: null,
  term_kind: 'renewing',
  period_months: 12,
  anniversary_on: null,
  notice_value: 6,
  notice_unit: 'weeks',
  source_ref: 'pojistná smlouva',
  document_id: null,
  note: null,
};
const contract = (patch: Partial<Contract> = {}): Contract => ({ ...base, ...patch });
const amount = (validFrom: string, value: number, id = validFrom): ContractAmount => ({
  id,
  contract_id: 'c1',
  valid_from: validFrom,
  amount: value,
  source_ref: 'smlouva',
  document_id: null,
});
const tx = (id: string, date: string, value: number, patch: Partial<Tx> = {}): Tx => ({
  id,
  account_id: 'a1',
  booked_at: date,
  amount: value,
  currency: 'CZK',
  counterparty_account: '000000-1234567890/0100',
  counterparty_name: 'Testovací pojišťovna',
  vs: '0000777',
  ...patch,
});

describe('kalendářní měsíce, konec měsíce a přestupný rok', () => {
  it('posun o měsíce zkrátí den na konec kratšího měsíce a nelepí se na konec měsíce', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonths('2026-02-28', 1)).toBe('2026-03-28');
    expect(addMonths('2026-03-31', -1)).toBe('2026-02-28');
    expect(addMonths('2028-02-29', 12)).toBe('2029-02-28');
    expect(addMonths('2028-02-29', 48)).toBe('2032-02-29');
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15');
    expect(addMonths('2026-01-15', -13)).toBe('2024-12-15');
  });

  it('splatnosti se počítají vždy od první, takže 31. se po únoru vrací', () => {
    expect(dueDates(contract(), '2026-01-01', '2026-04-30')).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
    ]);
  });

  it('výročí 29. 2. připadne v nepřestupném roce na 28. 2. a v přestupném zpět na 29. 2.', () => {
    const c = contract({ valid_from: '2024-02-29', anniversary_on: null });
    expect(periodBoundaries(c, '2024-01-01', '2028-12-31')).toEqual([
      '2025-02-28',
      '2026-02-28',
      '2027-02-28',
      '2028-02-29',
    ]);
  });

  it('rozvrh končí hranicí platnosti dřív, než zpracuje další splatnost', () => {
    expect(dueDates(contract({ valid_to: '2026-03-30' }), '2026-01-01', '2026-12-31')).toEqual([
      '2026-01-31',
      '2026-02-28',
    ]);
    expect(
      periodBoundaries(contract({ valid_to: '2027-03-01' }), '2025-01-01', '2030-12-31'),
    ).toEqual(['2026-03-01', '2027-03-01']);
  });

  it('jednorázová platba má jen jednu splatnost; neznámá frekvence je neznámý rozvrh, ne prázdný', () => {
    expect(
      dueDates(contract({ payment_frequency: 'one_off' }), '2026-01-01', '2026-12-31'),
    ).toEqual(['2026-01-31']);
    expect(dueDates(contract({ payment_frequency: null }), '2026-01-01', '2026-12-31')).toBeNull();
    expect(dueDates(contract({ payment_anchor_on: null }), '2026-01-01', '2026-12-31')).toBeNull();
  });

  it('frekvence čtvrtletní, pololetní a roční', () => {
    const c = (f: Contract['payment_frequency']) =>
      contract({ payment_frequency: f, payment_anchor_on: '2025-08-31' });
    expect(dueDates(c('quarterly'), '2025-01-01', '2026-06-30')).toEqual([
      '2025-08-31',
      '2025-11-30',
      '2026-02-28',
      '2026-05-31',
    ]);
    expect(dueDates(c('semiannual'), '2025-01-01', '2026-12-31')).toEqual([
      '2025-08-31',
      '2026-02-28',
      '2026-08-31',
    ]);
    expect(dueDates(c('yearly'), '2025-01-01', '2027-12-31')).toEqual([
      '2025-08-31',
      '2026-08-31',
      '2027-08-31',
    ]);
  });
});

describe('výpovědní lhůta', () => {
  it('rozlišuje dny, týdny a kalendářní měsíce bez převodu měsíc = 30 dní', () => {
    expect(noticeDeadline('2026-03-01', 30, 'days')).toBe('2026-01-30');
    expect(noticeDeadline('2026-03-01', 1, 'months')).toBe('2026-02-01');
    expect(noticeDeadline('2026-03-31', 1, 'months')).toBe('2026-02-28');
    expect(noticeDeadline('2028-03-31', 1, 'months')).toBe('2028-02-29');
    expect(noticeDeadline('2026-03-01', 6, 'weeks')).toBe('2026-01-18');
    expect(noticeText(6, 'weeks')).toBe('6 týdnů');
    expect(noticeText(2, 'months')).toBe('2 kalendářní měsíce');
    expect(noticeText(1, 'days')).toBe('1 den');
  });
});

describe('termíny smlouvy', () => {
  it('dopočtené výročí a odhad výpovědi mají podklad a období', () => {
    const events = contractEvents(contract(), [], '2026-01-01', '2026-03-31');
    expect(events.map((e) => [e.kind, e.date, e.basis])).toEqual([
      ['notice_deadline', '2026-01-18', 'estimate'],
      ['anniversary', '2026-03-01', 'computed'],
    ]);
    expect(events[0]!.termEnd).toBe('2026-03-01');
    expect(events[0]!.explanation).toContain('6 týdnů');
    expect(events[0]!.sourceRef).toBe('pojistná smlouva');
  });

  it('odhad výpovědi pro konec období za hranicí přehledu se ukáže, pokud termín do přehledu spadá', () => {
    const events = contractEvents(contract(), [], '2026-01-01', '2026-01-31');
    expect(events.map((e) => [e.kind, e.date])).toEqual([['notice_deadline', '2026-01-18']]);
  });

  it('odhad výpovědi se najde i u výročí za koncem měsíce (31. 3. minus měsíc = 28. 2.)', () => {
    const c = contract({
      valid_from: '2025-03-31',
      anniversary_on: '2025-03-31',
      notice_value: 1,
      notice_unit: 'months',
    });
    expect(noticeDeadline('2026-03-31', 1, 'months')).toBe('2026-02-28');
    const events = contractEvents(c, [], '2026-02-01', '2026-02-28');
    expect(events.map((e) => [e.kind, e.date, e.termEnd])).toEqual([
      ['notice_deadline', '2026-02-28', '2026-03-31'],
    ]);
    const leap = contractEvents(c, [], '2028-02-01', '2028-02-29');
    expect(leap.map((e) => [e.kind, e.date, e.termEnd])).toEqual([
      ['notice_deadline', '2028-02-29', '2028-03-31'],
    ]);
    const leapAnniversary = contract({
      valid_from: '2024-02-29',
      anniversary_on: '2024-02-29',
      notice_value: 2,
      notice_unit: 'months',
    });
    expect(
      contractEvents(leapAnniversary, [], '2027-12-01', '2027-12-31').map((e) => [
        e.date,
        e.termEnd,
      ]),
    ).toEqual([['2027-12-29', '2028-02-29']]);
    expect(
      contractEvents(c, [], '2026-02-01', '2026-02-27').filter((e) => e.kind === 'notice_deadline'),
    ).toEqual([]);
  });

  it('potvrzený termín ze smlouvy má přednost před dopočteným výročím a odhadem', () => {
    const events = contractEvents(
      contract(),
      [
        {
          id: 'd1',
          contract_id: 'c1',
          term_end_on: '2026-02-28',
          notice_deadline_on: '2026-01-10',
          source_ref: 'dopis pojišťovny',
          document_id: null,
        },
      ],
      '2026-01-01',
      '2026-03-31',
    );
    expect(events.map((e) => [e.kind, e.date, e.basis])).toEqual([
      ['notice_deadline', '2026-01-10', 'confirmed'],
      ['term_end', '2026-02-28', 'confirmed'],
    ]);
  });

  it('potvrzený konec bez termínu výpovědi dostane odhad od potvrzeného konce', () => {
    const events = contractEvents(
      contract({ notice_value: 1, notice_unit: 'months' }),
      [
        {
          id: 'd1',
          contract_id: 'c1',
          term_end_on: '2026-03-31',
          notice_deadline_on: null,
          source_ref: 'potvrzení',
          document_id: null,
        },
      ],
      '2026-01-01',
      '2026-04-30',
    );
    expect(events.map((e) => [e.kind, e.date, e.basis])).toEqual([
      ['notice_deadline', '2026-02-28', 'estimate'],
      ['term_end', '2026-03-31', 'confirmed'],
    ]);
  });

  it('smlouva na dobu určitou končí datem smlouvy; bez druhu trvání se nic neodhaduje', () => {
    const fixed = contract({ term_kind: 'fixed', valid_to: '2026-06-30', period_months: null });
    expect(contractEvents(fixed, [], '2026-01-01', '2026-12-31').map((e) => e.kind)).toEqual([
      'end',
    ]);
    const unknown = contract({ term_kind: null, period_months: null });
    expect(contractEvents(unknown, [], '2026-01-01', '2026-12-31')).toEqual([]);
    expect(contractGaps(unknown, [])).toEqual(
      expect.arrayContaining(['term_kind_unknown', 'amount_unknown']),
    );
  });

  it('neúplné podklady jsou výslovně vyjmenované', () => {
    expect(
      contractGaps(
        contract({
          notice_value: null,
          notice_unit: null,
          period_months: null,
          payment_anchor_on: null,
          payment_counterparty_account: null,
          payment_vs: null,
        }),
        [amount('2025-01-01', 100)],
      ),
    ).toEqual(['period_unknown', 'notice_unknown', 'payment_anchor_unknown', 'match_keys_missing']);
  });
});

describe('částky a párování úhrad', () => {
  it('částka platí od data do další změny; před první je neznámá', () => {
    const list = [amount('2026-01-01', 1000), amount('2026-03-01', 1200)];
    expect(amountAt(list, '2025-12-31')).toBeNull();
    expect(amountAt(list, '2026-02-28')!.amount).toBe(1000);
    expect(amountAt(list, '2026-03-01')!.amount).toBe(1200);
  });

  it('klíče párování musí sedět všechny; VS bez úvodních nul', () => {
    expect(matchesKeys(contract(), tx('t', '2026-01-31', -1000))).toBe(true);
    expect(matchesKeys(contract(), tx('t', '2026-01-31', -1000, { vs: '778' }))).toBe(false);
    expect(
      matchesKeys(
        contract(),
        tx('t', '2026-01-31', -1000, { counterparty_account: '000000-1234567891/0100' }),
      ),
    ).toBe(false);
    expect(
      matchesKeys(
        contract({ payment_counterparty_account: null, payment_vs: null }),
        tx('t', '2026-01-31', -1000),
      ),
    ).toBe(false);
  });

  it('jednoznačná, odlišná, chybějící, zaplacená a budoucí splatnost', () => {
    const [r] = reconcile(
      [contract()],
      [amount('2025-01-01', 1000)],
      [
        {
          id: 'p1',
          contract_id: 'c1',
          due_on: '2026-03-31',
          transaction_id: 'paid',
          account_id: 'a1',
          paid_on: '2026-03-30',
          amount: 1100,
        },
      ],
      [tx('jan', '2026-02-02', -1000), tx('feb', '2026-02-27', -950)],
      '2026-01-01',
      '2026-05-31',
      '2026-05-15',
    );
    expect(r!.periods.map((p) => [p.dueOn, p.state])).toEqual([
      ['2026-01-31', 'unique'],
      ['2026-02-28', 'different'],
      ['2026-03-31', 'paid_different'],
      ['2026-04-30', 'missing'],
      ['2026-05-31', 'pending'],
    ]);
    expect(r!.periods[2]!.differenceMinor).toBe(100);
  });

  it('pohyb sedící dvěma smlouvám je nejednoznačný; neznámá částka se neověřuje jako nula', () => {
    const second = contract({ id: 'c2' });
    const rows = reconcile(
      [contract(), second],
      [amount('2025-01-01', 1000), { ...amount('2025-01-01', 1000, 'x'), contract_id: 'c2' }],
      [],
      [tx('both', '2026-01-31', -1000)],
      '2026-01-01',
      '2026-01-31',
      '2026-03-01',
    );
    expect(rows.map((r) => r.periods[0]!.state)).toEqual(['ambiguous', 'ambiguous']);
    const [unknown] = reconcile(
      [contract()],
      [],
      [],
      [tx('t', '2026-01-31', -1000)],
      '2026-01-01',
      '2026-01-31',
      '2026-03-01',
    );
    expect(unknown!.periods[0]).toMatchObject({ state: 'unverifiable', expectedMinor: null });
  });

  it('konkurenční splatnost mimo požadované období dělá pohyb nejednoznačným', () => {
    const late = contract({ id: 'c2', payment_anchor_on: '2026-02-03' });
    const run = (from: string, to: string) =>
      reconcile(
        [contract(), late],
        [amount('2025-01-01', 1000), { ...amount('2025-01-01', 1000, 'x'), contract_id: 'c2' }],
        [],
        [tx('edge', '2026-01-31', -1000)],
        from,
        to,
        '2026-03-01',
      );
    const january = run('2026-01-01', '2026-01-31');
    expect(january.map((r) => r.periods.map((p) => [p.dueOn, p.state]))).toEqual([
      [['2026-01-31', 'ambiguous']],
      [],
    ]);
    const [, february] = run('2026-02-01', '2026-02-28');
    expect(february!.periods.map((p) => [p.dueOn, p.state])).toEqual([['2026-02-03', 'ambiguous']]);
    const single = reconcile(
      [contract()],
      [amount('2025-01-01', 1000)],
      [],
      [tx('edge', '2026-01-31', -1000)],
      '2026-01-01',
      '2026-01-31',
      '2026-03-01',
    );
    expect(single[0]!.periods.map((p) => [p.dueOn, p.state])).toEqual([['2026-01-31', 'unique']]);
  });

  it('bez klíčů párování je minulá splatnost neověřitelná, ne chybějící', () => {
    const [r] = reconcile(
      [contract({ payment_counterparty_account: null, payment_vs: null })],
      [amount('2025-01-01', 1000)],
      [],
      [tx('t', '2026-01-31', -1000)],
      '2026-01-01',
      '2026-01-31',
      '2026-03-01',
    );
    expect(r!.periods[0]!.state).toBe('no_keys');
  });

  it('jiná měna ani příchozí pohyb nejsou kandidát', () => {
    const [r] = reconcile(
      [contract()],
      [amount('2025-01-01', 1000)],
      [],
      [tx('eur', '2026-01-31', -1000, { currency: 'EUR' }), tx('in', '2026-01-31', 1000)],
      '2026-01-01',
      '2026-01-31',
      '2026-03-01',
    );
    expect(r!.periods[0]!.state).toBe('missing');
  });
});
