import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { TenantScope } from '../src/tenancy';
import { proposeInvestment } from '../src/investments/domain';
import { decideApproved, getApprovedPreview } from '../src/mcp/approved-changes';
import {
  discountedAmount,
  discountedPercent,
  listCosts,
  listFeeRates,
  productCosts,
  rateSegments,
  selectRate,
  summarizeCosts,
  type CostRecord,
  type FeeRate,
} from '../src/investments/costs';
import { FAMILY_TOOLS } from '../src/mcp/server';
import { maskAccounts } from '../src/mcp/mask';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';

const scope = (
  role: 'owner' | 'guest' | 'member' = 'owner',
  tenant = 't1',
  modules: string[] | null = role === 'guest' ? ['investments'] : null,
) =>
  new TenantScope(env.DB, {
    tenantId: tenant,
    tenantName: 'Test',
    role,
    modules: modules as never,
  });
const propose = (operations: unknown[], s = scope()) =>
  proposeInvestment(s, 'owner', { reason: 'Syntetické náklady z výpisu', operations });
async function apply(operations: unknown[]) {
  const id = await propose(operations);
  await decideApproved(scope(), id, 'owner', 'apply');
  return id;
}
const count = (table: string) =>
  env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>('n');

const rate = (overrides: Partial<FeeRate> = {}): FeeRate => ({
  id: 'r1',
  feeType: 'management',
  valueState: 'known',
  percent: '1.5',
  amountMinor: null,
  currency: null,
  calculationBase: 'average_assets',
  frequency: 'yearly',
  chargeMethod: 'deducted_in_portfolio',
  discountPercent: null,
  validFrom: '2026-01-01',
  validTo: null,
  foundOn: '2026-02-01',
  sourceKind: 'price_list',
  isin: null,
  shareClass: null,
  verification: 'verified',
  reviewNote: null,
  ...overrides,
});
const record = (overrides: Partial<CostRecord> = {}): CostRecord => ({
  id: 'c1',
  origin: 'record',
  feeType: 'management',
  granularity: 'item',
  certainty: 'actual',
  amountMinor: 100,
  percent: null,
  currency: 'CZK',
  chargeMethod: 'deducted_in_portfolio',
  periodFrom: '2026-01-15',
  periodTo: '2026-01-15',
  sourceKind: 'statement',
  verification: 'verified',
  reviewNote: null,
  valuationId: null,
  flowId: null,
  ...overrides,
});

describe('investiční náklady – čisté funkce', () => {
  it('rozliší procentní a pevnou sazbu a přesně uplatní slevu', () => {
    const percent = selectRate([rate({ discountPercent: '20' })], 'management', '2026-03-01');
    expect(percent).toMatchObject({ state: 'known', basis: 'percent', effectivePercent: '1.2' });
    const fixed = selectRate(
      [
        rate({
          feeType: 'transaction',
          percent: null,
          amountMinor: 5000,
          currency: 'CZK',
          discountPercent: '10',
        }),
      ],
      'transaction',
      '2026-03-01',
    );
    expect(fixed).toMatchObject({ state: 'known', basis: 'fixed', effectiveAmountMinor: 4500 });
    expect(discountedPercent('0.35', '50')).toBe('0.175');
    expect(discountedAmount(333, '10')).toBeNull();
  });

  it('změna sazby uvnitř období vytvoří úseky a starší řádek zůstane beze změny', () => {
    const rates = [
      rate(),
      rate({ id: 'r2', percent: '1.2', validFrom: '2026-07-01', foundOn: '2026-07-01' }),
    ];
    const segments = rateSegments(rates, 'management', '2026-01-01', '2026-12-31');
    expect(segments.map((s) => [s.from, s.to])).toEqual([
      ['2026-01-01', '2026-06-30'],
      ['2026-07-01', '2026-12-31'],
    ]);
    expect(
      segments.map((s) => (s.selection.state === 'known' ? s.selection.rate.id : null)),
    ).toEqual(['r1', 'r2']);
    expect(rates[0]!.validTo).toBeNull();
    const closed = rateSegments(
      [rate({ validTo: '2026-03-31' })],
      'management',
      '2026-01-01',
      '2026-06-30',
    );
    expect(closed.map((s) => [s.from, s.to, s.selection.state])).toEqual([
      ['2026-01-01', '2026-03-31', 'known'],
      ['2026-04-01', '2026-06-30', 'none'],
    ]);
  });

  it('nulová sazba je známá nula, neznámá sazba ani chybějící sazba nulou nejsou', () => {
    expect(selectRate([rate({ percent: '0' })], 'management', '2026-05-01')).toMatchObject({
      state: 'known',
      effectivePercent: '0',
    });
    expect(
      selectRate([rate({ valueState: 'unknown', percent: null })], 'management', '2026-05-01'),
    ).toMatchObject({ state: 'unknown', effectivePercent: null, effectiveAmountMinor: null });
    expect(selectRate([], 'management', '2026-05-01')).toEqual({ state: 'none' });
    const s = summarizeCosts(
      [
        record({ id: 'zero', amountMinor: 0 }),
        record({ id: 'unk', certainty: 'unknown', amountMinor: null, feeType: 'entry' }),
      ],
      '2026-01-01',
      '2026-01-31',
    );
    expect(s.actual[0]).toMatchObject({ totalExTaxMinor: 0, countedRecords: 1 });
    expect(s.unknown.map((r) => r.id)).toEqual(['unk']);
    expect(s.coverage.hasUnknown).toBe(true);
  });

  it('výpis a smlouva mají přednost před KID a sazebníkem; rozpor stejné přednosti se nevybere', () => {
    const rates = [
      rate({ id: 'list', percent: '1.5' }),
      rate({ id: 'stmt', percent: '1.2', sourceKind: 'statement', validFrom: '2025-06-01' }),
    ];
    expect(selectRate(rates, 'management', '2026-03-01')).toMatchObject({
      state: 'known',
      rate: { id: 'stmt' },
      overridden: ['list'],
    });
    const unknownKid = [
      rate({ id: 'list' }),
      rate({ id: 'kid', sourceKind: 'kid', valueState: 'unknown', percent: null }),
    ];
    expect(selectRate(unknownKid, 'management', '2026-03-01')).toMatchObject({ state: 'unknown' });
    const clash = [rate({ id: 'a' }), rate({ id: 'b', percent: '1.4' })];
    expect(selectRate(clash, 'management', '2026-03-01')).toEqual({
      state: 'conflict',
      candidates: ['a', 'b'],
    });
    expect(selectRate([rate({ reviewNote: 'Nejasný řádek' })], 'management', '2026-03-01')).toEqual(
      { state: 'none' },
    );
  });

  it('stejná sazba s jiným základem, frekvencí či způsobem úhrady je rozpor', () => {
    for (const other of [
      { frequency: 'monthly' },
      { calculationBase: 'nav' },
      { chargeMethod: 'paid_outside' as const },
    ])
      expect(
        selectRate([rate({ id: 'a' }), rate({ id: 'b', ...other })], 'management', '2026-03-01'),
      ).toEqual({ state: 'conflict', candidates: ['a', 'b'] });
    expect(
      selectRate(
        [rate({ id: 'a' }), rate({ id: 'b', percent: '1.50' })],
        'management',
        '2026-03-01',
      ),
    ).toMatchObject({ state: 'known', rate: { id: 'a' } });
  });

  it('položky uvnitř souhrnu se nepřičítají a překryv bez vnoření je rozpor', () => {
    const summary = record({
      id: 'q1',
      feeType: 'total',
      granularity: 'summary',
      amountMinor: 1000,
      periodFrom: '2026-01-01',
      periodTo: '2026-03-31',
    });
    const s = summarizeCosts(
      [summary, record({ id: 'i1', amountMinor: 300 }), record({ id: 'i2', amountMinor: 200 })],
      '2026-01-01',
      '2026-03-31',
    );
    expect(s.actual[0]).toMatchObject({ totalExTaxMinor: 1000, countedRecords: 1 });
    expect(s.records.filter((r) => r.status === 'within_summary').map((r) => r.parentId)).toEqual([
      'q1',
      'q1',
    ]);
    expect(s.coverage).toMatchObject({ state: 'full', hasConflict: false });

    const annual = summarizeCosts(
      [
        record({ ...summary, id: 'year', periodTo: '2026-12-31', amountMinor: 4000 }),
        summary,
        record({ id: 'tax', feeType: 'tax', amountMinor: 50 }),
      ],
      '2026-01-01',
      '2026-12-31',
    );
    expect(annual.actual[0]).toMatchObject({ totalExTaxMinor: 4000, taxMinor: 50 });
    expect(annual.records.find((r) => r.id === 'q1')).toMatchObject({
      status: 'within_summary',
      parentId: 'year',
    });

    const overlap = summarizeCosts(
      [
        summary,
        record({
          ...summary,
          id: 'shifted',
          periodFrom: '2026-02-01',
          periodTo: '2026-04-30',
        }),
      ],
      '2026-01-01',
      '2026-06-30',
    );
    expect(overlap.actual).toEqual([]);
    expect(overlap.coverage.state).toBe('conflict');
    expect(overlap.conflicts.map((r) => r.id).sort()).toEqual(['q1', 'shifted']);

    const tooMuch = summarizeCosts(
      [summary, record({ id: 'big', amountMinor: 1500 })],
      '2026-01-01',
      '2026-03-31',
    );
    expect(tooMuch.records.find((r) => r.id === 'q1')!.detailExceedsSummary).toBe(true);
    expect(tooMuch.coverage.state).toBe('conflict');
    expect(tooMuch.actual[0]!.amountsComplete).toBe(false);
  });

  it('vnořený rozpis porovná se svým nejbližším souhrnem, ne s ročním', () => {
    const q = (n: number, from: string, to: string) =>
      record({
        id: `q${n}`,
        feeType: 'total',
        granularity: 'summary',
        amountMinor: 250,
        periodFrom: from,
        periodTo: to,
      });
    const s = summarizeCosts(
      [
        record({
          id: 'year',
          feeType: 'total',
          granularity: 'summary',
          amountMinor: 1000,
          periodFrom: '2026-01-01',
          periodTo: '2026-12-31',
        }),
        q(1, '2026-01-01', '2026-03-31'),
        q(2, '2026-04-01', '2026-06-30'),
        q(3, '2026-07-01', '2026-09-30'),
        q(4, '2026-10-01', '2026-12-31'),
        record({ id: 'fee', amountMinor: 100 }),
      ],
      '2026-01-01',
      '2026-12-31',
    );
    expect(s.actual[0]).toMatchObject({ totalExTaxMinor: 1000, amountsComplete: true });
    expect(s.records.find((r) => r.id === 'fee')!.parentId).toBe('q1');
    expect(s.records.find((r) => r.id === 'q2')!.parentId).toBe('year');
    expect(s.records.some((r) => r.detailExceedsSummary)).toBe(false);
    expect(s.coverage.state).toBe('full');
  });

  it('řetěz překryvů bez vnoření je celý rozpor a nic z něj se nezapočte', () => {
    const part = (id: string, from: string, to: string) =>
      record({
        id,
        feeType: 'management',
        granularity: 'summary',
        amountMinor: 100,
        periodFrom: from,
        periodTo: to,
      });
    const s = summarizeCosts(
      [
        part('a', '2026-01-01', '2026-01-20'),
        part('b', '2026-01-10', '2026-01-28'),
        part('c', '2026-01-25', '2026-02-10'),
        part('inner', '2026-01-02', '2026-01-05'),
      ],
      '2026-01-01',
      '2026-02-28',
    );
    expect(Object.fromEntries(s.records.map((r) => [r.id, r.status]))).toEqual({
      a: 'conflict',
      b: 'conflict',
      c: 'conflict',
      inner: 'counted',
    });
    expect(s.actual[0]).toMatchObject({ totalExTaxMinor: 100, amountsComplete: false });
    expect(s.coverage.state).toBe('conflict');
  });

  it('náklad zahrnutý v ceně fondu (NAV) se od hodnoty znovu neodečítá', () => {
    const s = summarizeCosts(
      [
        record({
          id: 'ter',
          feeType: 'ongoing',
          granularity: 'summary',
          chargeMethod: 'included_in_price',
          amountMinor: 500,
          periodFrom: '2026-01-01',
          periodTo: '2026-12-31',
        }),
        record({ id: 'trade', feeType: 'transaction', chargeMethod: 'paid_outside' }),
      ],
      '2026-01-01',
      '2026-12-31',
    );
    expect(s.actual[0]).toMatchObject({
      totalExTaxMinor: 600,
      includedInPriceMinor: 500,
      alreadyInValueMinor: 500,
      paidOutsideMinor: 100,
    });
  });

  it('stejné souhrny s odlišným uvedeným způsobem úhrady jsou rozpor, ne výběr podle ID', () => {
    const summary = (id: string, chargeMethod: CostRecord['chargeMethod']) =>
      record({
        id,
        granularity: 'summary',
        chargeMethod,
        amountMinor: 1000,
        periodFrom: '2026-01-01',
        periodTo: '2026-03-31',
      });
    for (const [a, b] of [
      ['a', 'b'],
      ['b', 'a'],
    ] as const) {
      const s = summarizeCosts(
        [summary(a, 'included_in_price'), summary(b, 'paid_outside')],
        '2026-01-01',
        '2026-03-31',
      );
      expect(s.coverage.state).toBe('conflict');
      expect(s.actual).toEqual([]);
    }
    const same = summarizeCosts(
      [summary('a', 'paid_outside'), summary('b', null)],
      '2026-01-01',
      '2026-03-31',
    );
    expect(same.coverage.state).toBe('full');
    expect(same.actual[0]).toMatchObject({ totalExTaxMinor: 1000 });
  });

  it('vnořený souhrn v jiné měně není uvnitř souhrnu, každá měna má vlastní součet', () => {
    const s = summarizeCosts(
      [
        record({
          id: 'rok',
          granularity: 'summary',
          currency: 'CZK',
          amountMinor: 100000,
          periodFrom: '2026-01-01',
          periodTo: '2026-12-31',
        }),
        record({
          id: 'q1',
          granularity: 'summary',
          currency: 'EUR',
          amountMinor: 10000,
          periodFrom: '2026-01-01',
          periodTo: '2026-03-31',
        }),
      ],
      '2026-01-01',
      '2026-12-31',
    );
    expect(s.records.find((r) => r.id === 'q1')).toMatchObject({
      status: 'counted',
      parentId: null,
    });
    expect(s.actual.map((a) => [a.currency, a.totalExTaxMinor]).sort()).toEqual([
      ['CZK', 100000],
      ['EUR', 10000],
    ]);
  });

  it('odhad nahradí doložený skutečný náklad, odhad zůstane v historii', () => {
    const estimate = record({
      id: 'est',
      certainty: 'estimate',
      feeType: 'ongoing',
      granularity: 'summary',
      amountMinor: 600,
      sourceKind: 'kid',
      periodFrom: '2026-01-01',
      periodTo: '2026-12-31',
    });
    const before = summarizeCosts([estimate], '2026-01-01', '2026-12-31');
    expect(before.estimates[0]!.totalExTaxMinor).toBe(600);
    expect(before.coverage.state).toBe('none');
    const after = summarizeCosts(
      [estimate, record({ ...estimate, id: 'act', certainty: 'actual', amountMinor: 550 })],
      '2026-01-01',
      '2026-12-31',
    );
    expect(after.actual[0]!.totalExTaxMinor).toBe(550);
    expect(after.estimates).toEqual([]);
    expect(after.records.find((r) => r.id === 'est')).toMatchObject({
      status: 'superseded_by_actual',
      parentId: 'act',
    });
    const otherType = summarizeCosts(
      [estimate, record({ id: 'entry', feeType: 'entry' })],
      '2026-01-01',
      '2026-12-31',
    );
    expect(otherType.estimates[0]!.totalExTaxMinor).toBe(600);
  });

  it('vyřazený záznam nepotlačí započtený: náhrada souhrnu snímku ani odhad', () => {
    const derived = record({
      id: 'valuation:v',
      origin: 'valuation',
      feeType: 'total',
      granularity: 'summary',
      amountMinor: 1200,
      periodFrom: '2026-01-01',
      periodTo: '2026-03-31',
      valuationId: 'v',
    });
    const linked = record({ ...derived, id: 'x', origin: 'record', reviewNote: 'Ověřit součet' });
    const s = summarizeCosts([derived, linked], '2026-01-01', '2026-03-31');
    expect(s.actual[0]!.totalExTaxMinor).toBe(1200);
    expect(s.coverage.actualCoverage).toBe('full');
    expect(s.records.find((r) => r.id === 'valuation:v')!.status).toBe('counted');
    expect(
      summarizeCosts(
        [derived, { ...linked, reviewNote: null }],
        '2026-01-01',
        '2026-03-31',
      ).records.find((r) => r.id === 'valuation:v')!.status,
    ).toBe('replaced_by_record');
    // Skutečné souhrny v rozporu nevstupují do součtů, proto nenahradí ani odhad.
    const part = (id: string, from: string, to: string) =>
      record({ id, feeType: 'ongoing', granularity: 'summary', periodFrom: from, periodTo: to });
    const e = summarizeCosts(
      [
        part('a', '2026-01-01', '2026-01-20'),
        part('b', '2026-01-10', '2026-01-31'),
        record({
          ...part('est', '2026-01-01', '2026-01-31'),
          certainty: 'estimate',
          amountMinor: 70,
        }),
      ],
      '2026-01-01',
      '2026-01-31',
    );
    expect(e.records.find((r) => r.id === 'est')!.status).toBe('counted');
    expect(e.estimates[0]!.totalExTaxMinor).toBe(70);
  });

  it('záznam jen zčásti v období se nepoměruje a záznam ke kontrole se nepočítá', () => {
    const s = summarizeCosts(
      [
        record({ id: 'cross', periodFrom: '2025-12-01', periodTo: '2026-01-31' }),
        record({ id: 'review', reviewNote: 'Nejasný druh poplatku' }),
      ],
      '2026-01-01',
      '2026-01-31',
    );
    expect(s.actual).toEqual([]);
    expect(s.records.map((r) => r.status).sort()).toEqual(['needs_review', 'partial_period']);
    expect(s.coverage.needsReview).toBe(true);
  });
});

const product = (id = 'A', accountId: string | null = 'broker') => ({
  kind: 'set_product',
  productId: id,
  name: `Fond ${id}`,
  platform: 'Testovací platforma',
  assetType: 'fund',
  personId: 'p1',
  currency: 'CZK',
  accountId,
});
const cost = (id: string, extra: Record<string, unknown> = {}) => ({
  kind: 'record_cost',
  costId: id,
  productId: 'A',
  feeType: 'transaction',
  granularity: 'item',
  certainty: 'actual',
  amountMinor: 300,
  currency: 'CZK',
  chargeMethod: 'deducted_in_portfolio',
  periodFrom: '2026-02-10',
  periodTo: '2026-02-10',
  foundOn: '2026-04-05',
  sourceKind: 'statement',
  sourceRef: 'Syntetický výpis Q1',
  sourceLocator: `strana 2, řádek ${id}`,
  sourceDate: '2026-04-01',
  verification: 'verified',
  verifiedOn: '2026-04-05',
  ...extra,
});
const feeRate = (id: string, extra: Record<string, unknown> = {}) => ({
  kind: 'set_fee_rate',
  rateId: id,
  productId: 'A',
  feeType: 'ongoing',
  valueState: 'known',
  percent: '0.25',
  calculationBase: 'average_assets',
  frequency: 'continuous',
  chargeMethod: 'included_in_price',
  validFrom: '2026-01-01',
  foundOn: '2026-01-10',
  sourceKind: 'kid',
  sourceRef: 'Syntetické KID',
  sourceLocator: 'strana 3',
  sourceDate: '2026-01-01',
  isin: 'XS0000000001',
  shareClass: 'A CZK',
  verification: 'unverified',
  ...extra,
});

describe('investiční náklady – D1 a MCP', () => {
  beforeEach(async () => {
    for (const table of [
      'investment_costs',
      'investment_fee_rates',
      'investment_flows',
      'investment_mapping_rules',
      'investment_plans',
      'valuation_holdings',
      'valuations',
      'investment_products',
      'audit_log',
      'transactions',
      'statements',
      'change_sets',
      'accounts',
      'persons',
      'memberships',
      'tenants',
      'sessions',
      'users',
    ])
      await env.DB.prepare(`DELETE FROM ${table}`).run();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,email) VALUES('owner','owner@example.com')"),
      env.DB.prepare(
        "INSERT INTO tenants(id,name) VALUES('t1','Syntetická rodina'),('t2','Jiná rodina')",
      ),
      env.DB.prepare(
        "INSERT INTO memberships(tenant_id,user_id,role) VALUES('t1','owner','owner')",
      ),
      env.DB.prepare(
        "INSERT INTO persons(id,tenant_id,name) VALUES('p1','t1','Osoba Testová'),('p2','t2','Cizí osoba')",
      ),
      env.DB.prepare(
        "INSERT INTO accounts(id,tenant_id,name,number,bank_code,kind,owner_person_id) VALUES('broker','t1','Investiční účet','000000-2222222222','9902','investment','p1'),('foreign-acc','t2','Cizí účet','000000-3333333333','9903','investment','p2')",
      ),
      env.DB.prepare(
        "INSERT INTO investment_products(id,tenant_id,name,platform,asset_type,person_id,currency,account_id) VALUES('X','t2','Cizí fond','Jinde','fund','p2','CZK','foreign-acc')",
      ),
      env.DB.prepare(
        "INSERT INTO statements(id,tenant_id,account_id,r2_key,sha256,source,format,period_from,period_to,status) VALUES('st1','t1','broker','k1','h1','upload','synthetic','2026-01-01','2026-03-31','imported')",
      ),
    ]);
    await apply([product()]);
    await env.DB.prepare(
      "INSERT INTO valuations(id,tenant_id,account_id,as_of,value,currency,cash,costs,source,statement_id) VALUES('val1','t1','broker','2026-03-31',500000,'CZK',NULL,1200,'statement','st1')",
    ).run();
  });

  it('souhrn valuations.costs patří k období výpisu a detail ho nezapočte podruhé', async () => {
    let s = await productCosts(scope(), { productId: 'A', from: '2026-01-01', to: '2026-03-31' });
    expect(s.actual).toMatchObject([{ currency: 'CZK', totalExTaxMinor: 1200 }]);
    expect(s.records[0]).toMatchObject({
      origin: 'valuation',
      periodFrom: '2026-01-01',
      periodTo: '2026-03-31',
      status: 'counted',
    });
    expect(s.coverage.state).toBe('full');

    await apply([
      cost('summary', {
        feeType: 'total',
        granularity: 'summary',
        amountMinor: 1200,
        periodFrom: '2026-01-01',
        periodTo: '2026-03-31',
        sourceLocator: 'strana 4, přehled nákladů',
        valuationId: 'val1',
      }),
      cost('1'),
      cost('2', {
        amountMinor: 400,
        feeType: 'management',
        periodTo: '2026-03-31',
        periodFrom: '2026-03-31',
      }),
    ]);
    s = await productCosts(scope(), { productId: 'A', from: '2026-01-01', to: '2026-03-31' });
    expect(s.actual).toMatchObject([{ totalExTaxMinor: 1200, alreadyInValueMinor: 1200 }]);
    const status = Object.fromEntries(s.records.map((r) => [r.id, r.status]));
    expect(status).toEqual({
      summary: 'counted',
      '1': 'within_summary',
      '2': 'within_summary',
      'valuation:val1': 'replaced_by_record',
    });
    // Druhý souhrn téhož snímku by se započetl dvakrát.
    await expect(
      propose([
        cost('summary2', {
          feeType: 'total',
          granularity: 'summary',
          amountMinor: 1200,
          periodFrom: '2026-01-01',
          periodTo: '2026-03-31',
          sourceLocator: 'strana 5',
          valuationId: 'val1',
        }),
      ]).then((id) => decideApproved(scope(), id, 'owner', 'apply')),
    ).rejects.toThrow();
  });

  it('užší souhrn nesmí nahradit celkový souhrn snímku; vazba jen pro total za období výpisu', async () => {
    const narrow = {
      feeType: 'management',
      granularity: 'summary',
      amountMinor: 300,
      periodFrom: '2026-01-01',
      periodTo: '2026-03-31',
      sourceLocator: 'strana 4, správa',
    };
    await expect(propose([cost('m', { ...narrow, valuationId: 'val1' })])).rejects.toThrow(
      'celkový souhrn',
    );
    await expect(
      propose([
        cost('t', {
          ...narrow,
          feeType: 'total',
          amountMinor: 1200,
          periodFrom: '2026-02-01',
          valuationId: 'val1',
        }),
      ]),
    ).rejects.toThrow('celkový souhrn');
    await expect(
      env.DB.prepare(
        "INSERT INTO investment_costs(tenant_id,id,product_id,fee_type,granularity,certainty,amount,currency,period_from,period_to,found_on,source_kind,source_ref,source_date,verification,valuation_id,source_key) VALUES('t1','raw','A','management','summary','actual',300,'CZK','2026-01-01','2026-03-31','2026-04-05','statement','x','2026-04-01','unverified','val1','raw')",
      ).run(),
    ).rejects.toThrow('valuation mismatch');
    await apply([cost('m', narrow)]);
    const s = await productCosts(scope(), { productId: 'A', from: '2026-01-01', to: '2026-03-31' });
    expect(s.actual[0]).toMatchObject({ totalExTaxMinor: 1200 });
    expect(Object.fromEntries(s.records.map((r) => [r.id, [r.status, r.parentId]]))).toEqual({
      m: ['within_summary', 'valuation:val1'],
      'valuation:val1': ['counted', null],
    });
    // Souhrn snímku ke kontrole souhrn z výpisu nenahradí.
    await apply([
      cost('review', {
        feeType: 'total',
        granularity: 'summary',
        amountMinor: 1200,
        periodFrom: '2026-01-01',
        periodTo: '2026-03-31',
        sourceLocator: 'strana 4, souhrn',
        valuationId: 'val1',
        reviewNote: 'Nejasné, zda souhrn obsahuje daně',
      }),
    ]);
    const reviewed = await productCosts(scope(), {
      productId: 'A',
      from: '2026-01-01',
      to: '2026-03-31',
    });
    expect(reviewed.actual[0]).toMatchObject({ totalExTaxMinor: 1200 });
    expect(reviewed.coverage.actualCoverage).toBe('full');
    expect(reviewed.records.find((r) => r.id === 'valuation:val1')!.status).toBe('counted');
    // Čistá funkce: vazba s užším rozsahem souhrn snímku nepotlačí.
    const derived = record({
      id: 'valuation:v',
      origin: 'valuation',
      feeType: 'total',
      granularity: 'summary',
      amountMinor: 1200,
      periodFrom: '2026-01-01',
      periodTo: '2026-03-31',
      valuationId: 'v',
    });
    const pure = summarizeCosts(
      [
        derived,
        record({ ...derived, id: 'x', origin: 'record', feeType: 'management', amountMinor: 300 }),
      ],
      '2026-01-01',
      '2026-03-31',
    );
    expect(pure.actual[0]!.totalExTaxMinor).toBe(1200);
  });

  it('opakované zpracování téhož výpisu nic nezduplikuje a oprava vyžaduje correction', async () => {
    await apply([cost('1'), cost('2', { sourceLocator: 'strana 2, řádek 7' })]);
    expect(await count('investment_costs')).toBe(2);
    await expect(
      propose([cost('1'), cost('2', { sourceLocator: 'strana 2, řádek 7' })]),
    ).rejects.toThrow('beze změny');
    await expect(
      propose([cost('jiné-id', { sourceLocator: 'strana 2, řádek 1' })]),
    ).rejects.toThrow('jiným ID');
    await expect(propose([cost('1', { amountMinor: 310 })])).rejects.toThrow('correction');
    await apply([cost('1', { amountMinor: 310, correction: true })]);
    const rows = await listCosts(scope(), { productId: 'A' });
    expect(rows.items.find((r) => r.id === '1')).toMatchObject({ amountMinor: 310 });
    expect(await count('investment_costs')).toBe(2);
    await expect(propose([cost('3', { sourceLocator: null })])).rejects.toThrow('sourceLocator');
    await expect(
      propose([cost('4', { certainty: 'unknown', sourceLocator: 'r 9' })]),
    ).rejects.toThrow('není nula');
    await apply([
      cost('5', { certainty: 'unknown', amountMinor: null, sourceLocator: 'r 10' }),
      cost('6', { reviewNote: 'Nejasné, zda jde o poplatek', sourceLocator: 'r 11' }),
    ]);
    const s = await productCosts(scope(), { productId: 'A', from: '2026-02-01', to: '2026-02-28' });
    expect(s.unknown.map((r) => r.id)).toEqual(['5']);
    expect(s.records.find((r) => r.id === '6')!.status).toBe('needs_review');
    expect(s.coverage).toMatchObject({ hasUnknown: true, needsReview: true });
  });

  it('sazba: KID vyžaduje ISIN, změna je nový řádek a minulost se nepřepisuje', async () => {
    await expect(propose([feeRate('k', { isin: null })])).rejects.toThrow('ISIN');
    await expect(propose([feeRate('k', { valueState: 'unknown' })])).rejects.toThrow('není nula');
    await apply([
      feeRate('k'),
      feeRate('pl', {
        feeType: 'management',
        sourceKind: 'price_list',
        percent: null,
        amountMinor: 5000,
        currency: 'CZK',
        chargeMethod: 'paid_outside',
        isin: null,
        shareClass: null,
        sourceRef: 'Syntetický sazebník',
      }),
    ]);
    await expect(propose([feeRate('k', { percent: '0.2' })])).rejects.toThrow('nový řádek');
    for (const change of [
      { frequency: 'monthly' },
      { chargeMethod: 'paid_outside' },
      { calculationBase: 'nav' },
      { currency: 'EUR' },
    ])
      await expect(propose([feeRate('k', change)])).rejects.toThrow('nový řádek');
    await apply([
      feeRate('k', { validTo: '2026-06-30' }),
      feeRate('k2', {
        percent: '0.2',
        validFrom: '2026-07-01',
        sourceLocator: 'strana 3, verze 2',
      }),
      feeRate('stmt', {
        feeType: 'management',
        sourceKind: 'statement',
        percent: null,
        amountMinor: 0,
        currency: 'CZK',
        isin: null,
        sourceRef: 'Syntetický výpis Q3',
        validFrom: '2026-09-01',
      }),
    ]);
    const s = await productCosts(scope(), { productId: 'A', from: '2026-01-01', to: '2026-12-31' });
    const ongoing = s.rates.find((r) => r.feeType === 'ongoing')!.segments;
    expect(ongoing.map((x) => [x.from, x.to, x.effectivePercent])).toEqual([
      ['2026-01-01', '2026-06-30', '0.25'],
      ['2026-07-01', '2026-12-31', '0.2'],
    ]);
    const management = s.rates.find((r) => r.feeType === 'management')!.segments;
    expect(management.map((x) => [x.from, x.sourceKind, x.amountMinor])).toEqual([
      ['2026-01-01', 'price_list', 5000],
      ['2026-09-01', 'statement', 0],
    ]);
    expect((await listFeeRates(scope(), { productId: 'A' })).items).toHaveLength(4);
  });

  it('jiná rodina, host a modul: cizí produkt odmítne, host jen čte', async () => {
    await expect(propose([cost('x', { productId: 'X' })])).rejects.toThrow();
    await expect(
      productCosts(scope('owner', 't2'), { productId: 'A', from: '2026-01-01', to: '2026-03-31' }),
    ).rejects.toThrow('nebyl nalezen');
    await expect(
      productCosts(scope(), { productId: 'X', from: '2026-01-01', to: '2026-03-31' }),
    ).rejects.toThrow('nebyl nalezen');
    await apply([cost('1')]);
    const guest = scope('guest');
    const s = await productCosts(guest, { productId: 'A', from: '2026-01-01', to: '2026-03-31' });
    expect(JSON.stringify(s)).not.toContain('broker');
    expect((await listCosts(guest, {})).items).toHaveLength(1);
    await expect(propose([cost('2', { sourceLocator: 'r 2' })], guest)).rejects.toThrow();
    await expect(propose([cost('2', { sourceLocator: 'r 2' })], scope('member'))).rejects.toThrow();
    await expect(
      productCosts(scope('guest', 't1', ['transactions']), {
        productId: 'A',
        from: '2026-01-01',
        to: '2026-03-31',
      }),
    ).rejects.toThrow();
    expect(FAMILY_TOOLS.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'summarize_investment_costs',
        'list_investment_costs',
        'list_investment_fee_rates',
      ]),
    );
    const masked = maskAccounts(
      await listCosts(scope(), { productId: 'A' }).then((r) => ({
        ...r,
        items: r.items.map((i) => ({ ...i, source_ref: 'Výpis k účtu 000000-2222222222/9902' })),
      })),
    );
    expect(JSON.stringify(masked)).not.toContain('2222222222');
  });

  it('nákladová položka toku musí sedět na jeho poplatek; audit, náhled a undo', async () => {
    await apply([
      {
        kind: 'record_flow',
        flowId: 'F',
        occurredAt: '2026-02-10',
        currency: 'CZK',
        amountMinor: 300,
        sourceRef: 'Syntetický výpis, poplatek',
        sourceDate: '2026-02-10',
        verification: 'verified',
        verifiedOn: '2026-02-11',
        evidenceState: 'complete',
        allocations: [{ productId: 'A', amountMinor: 300, kind: 'fee' }],
      },
    ]);
    await expect(
      propose([cost('f', { flowId: 'F', amountMinor: 299, chargeMethod: 'paid_outside' })]),
    ).rejects.toThrow('alokaci');
    const audits = await count('audit_log');
    const id = await apply([cost('f', { flowId: 'F', chargeMethod: 'paid_outside' })]);
    const preview = await getApprovedPreview(scope(), id, { limit: 5 });
    expect(preview.operations.items[0]).toMatchObject({ entity: 'investment_costs' });
    expect(await count('audit_log')).toBe(audits! + 1);
    const audit = await env.DB.prepare(
      "SELECT source,user_id FROM audit_log WHERE entity='investment_costs'",
    ).first<{ source: string; user_id: string }>();
    expect(audit).toEqual({ source: 'mcp', user_id: 'owner' });
    // Tok s navázaným nákladem nelze odstranit ani přepsat bez poplatku.
    await expect(
      propose([{ kind: 'remove_flow', flowId: 'F' }]).then((p) =>
        decideApproved(scope(), p, 'owner', 'apply'),
      ),
    ).rejects.toThrow();
    // Přepis toku: poplatek 200 + jistina 100 by nechal navázaný náklad 300 bez opory.
    const flowRow = (allocations: unknown[], currency = 'CZK') =>
      env.DB.prepare("UPDATE investment_flows SET allocations=?1, currency=?2 WHERE id='F'")
        .bind(JSON.stringify(allocations), currency)
        .run();
    await expect(
      flowRow([
        { productId: 'A', amountMinor: 200, kind: 'fee' },
        { productId: 'A', amountMinor: 100, kind: 'principal_deposit' },
      ]),
    ).rejects.toThrow('linked cost');
    await expect(
      flowRow([{ productId: 'A', amountMinor: 300, kind: 'fee' }], 'EUR'),
    ).rejects.toThrow('linked cost');
    await expect(
      flowRow([{ productId: 'A', amountMinor: 300, kind: 'fee', currency: 'EUR' }]),
    ).rejects.toThrow('linked cost');
    await flowRow([{ productId: 'A', amountMinor: 300, kind: 'fee', currency: 'CZK' }]);
    await expect(
      env.DB.prepare("UPDATE investment_costs SET amount=299 WHERE id='f'").run(),
    ).rejects.toThrow('flow mismatch');
    // Jedna alokace poplatku nesmí nést dva náklady různého druhu (součet by byl dvojnásobný).
    await expect(
      propose([
        cost('f2', {
          flowId: 'F',
          feeType: 'management',
          chargeMethod: 'paid_outside',
          sourceLocator: 'r 2',
        }),
      ]).then((p) => decideApproved(scope(), p, 'owner', 'apply')),
    ).rejects.toThrow();
    expect(await count('investment_costs')).toBe(1);
    await decideApproved(scope(), id, 'owner', 'revert');
    expect(await count('investment_costs')).toBe(0);
    await apply([cost('f', { flowId: 'F', chargeMethod: 'paid_outside' })]);
    await apply([{ kind: 'remove_cost', costId: 'f' }]);
    expect(await count('investment_costs')).toBe(0);
  });

  it('stránka produktu ukáže náklady s pokrytím', async () => {
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
    )
      .bind(await sha256Hex(token))
      .run();
    const res = await app.request(
      'https://app.test/t/t1/investice?produkt=A&od=2026-01-01&do=2026-03-31',
      { headers: { cookie: `__Host-session=${token}` } },
      env,
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Náklady produktu');
    expect(html).toContain('<input type="hidden" name="produkt" value="A">');
    await apply([
      {
        kind: 'set_fee_rate',
        rateId: 'fixed',
        productId: 'A',
        feeType: 'management',
        valueState: 'known',
        amountMinor: 5000,
        currency: 'CZK',
        frequency: 'monthly',
        calculationBase: 'per_item',
        discountPercent: '10',
        validFrom: '2026-01-01',
        foundOn: '2026-01-10',
        sourceKind: 'contract',
        sourceRef: 'Syntetická smlouva',
        sourceDate: '2026-01-01',
        verification: 'unverified',
      },
      {
        kind: 'set_fee_rate',
        rateId: 'odd',
        productId: 'A',
        feeType: 'transaction',
        valueState: 'known',
        amountMinor: 333,
        currency: 'CZK',
        discountPercent: '10',
        validFrom: '2026-01-01',
        foundOn: '2026-01-10',
        sourceKind: 'contract',
        sourceRef: 'Syntetická smlouva',
        sourceLocator: 'článek 2',
        sourceDate: '2026-01-01',
        verification: 'unverified',
      },
    ]);
    const again = (
      await (
        await app.request(
          'https://app.test/t/t1/investice?produkt=A&od=2026-01-01&do=2026-03-31',
          { headers: { cookie: `__Host-session=${token}` } },
          env,
        )
      ).text()
    ).replace(/\u00a0/g, ' ');
    expect(again).toContain('45,00 CZK');
    expect(again).toContain('po slevě 10 % z 50,00 CZK');
    expect(again).toContain('sleva 10 % z 3,33 CZK nevychází na celé haléře');
    expect(again).toContain('měsíčně, za položku');
    expect(again).toContain('frekvence neuvedena, základ neuveden');
    expect(html).toContain('Skutečné náklady pokrývají celé období');
  });
});
