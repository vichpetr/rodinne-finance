import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { TenantScope } from '../src/tenancy';
import { proposeInvestment } from '../src/investments/domain';
import { decideApproved } from '../src/mcp/approved-changes';
import { annuityScenario, investmentReturns, twr, xirr } from '../src/investments/returns';
import { FAMILY_TOOLS } from '../src/mcp/server';
import { maskAccounts } from '../src/mcp/mask';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';

/*
 * Referenční hodnoty XIRR byly spočteny nezávisle na implementaci: bisekcí v Pythonu nad Decimal
 * (přesnost 50 číslic, 200 kroků) pro NPV(r) = Σ cᵢ / (1+r)^(dnyᵢ/365), kde výsledné NPV vyšlo < 1e-40.
 * Případy se dvěma toky po 365 dnech jsou přímo (konec/začátek) − 1.
 */
const REF = {
  midDeposit: 0.2101170724, // −100000 (31. 12.), −50000 (+183 dní), +176000 (+365 dní)
  irregular: 0.123932072, // −1000 (2024-01-01), −500 (2024-07-15), +1700 (2025-03-31)
  withdrawal: 0.1107543335, // −100000, +20000 (+183 dní), +90000 (+365 dní)
  feeOutside: 0.0448134437, // −100000, −500 (+60 dní), +105000 (+365 dní)
};

describe('XIRR', () => {
  it('dva toky po 365 dnech dají přesně poměr hodnot, kladný i záporný', () => {
    expect(
      xirr([
        { date: '2025-01-01', amount: -100000 },
        { date: '2026-01-01', amount: 110000 },
      ]),
    ).toMatchObject({ status: 'ok', annualRate: 0.1, uniqueness: 'descartes' });
    const negative = xirr([
      { date: '2025-01-01', amount: -100000 },
      { date: '2026-01-01', amount: 90000 },
    ]);
    expect(negative.status).toBe('ok');
    expect(negative.annualRate).toBeCloseTo(-0.1, 9);
  });

  it('nepravidelná data odpovídají nezávislému výpočtu', () => {
    const r = xirr([
      { date: '2024-01-01', amount: -1000 },
      { date: '2024-07-15', amount: -500 },
      { date: '2025-03-31', amount: 1700 },
    ]);
    expect(r.status).toBe('ok');
    expect(r.annualRate).toBeCloseTo(REF.irregular, 8);
  });

  it('rozliší nedostatek dat, nulovou délku, nedefinovaný případ a nekonvergenci', () => {
    expect(xirr([{ date: '2025-01-01', amount: -100 }]).status).toBe('insufficient_data');
    expect(
      xirr([
        { date: '2025-01-01', amount: -100 },
        { date: '2025-01-01', amount: 110 },
      ]).status,
    ).toBe('zero_length');
    expect(
      xirr([
        { date: '2025-01-01', amount: -100 },
        { date: '2025-06-01', amount: -100 },
      ]).status,
    ).toBe('undefined');
    // 100násobek za 30 dní je ročně ~1e24, mimo prohledávaný interval (−0,9999; 10).
    expect(
      xirr([
        { date: '2025-01-01', amount: -100 },
        { date: '2025-01-31', amount: 10000 },
      ]),
    ).toMatchObject({ status: 'no_convergence', reason: 'no_root_in_interval' });
  });

  it('více kořenů nehádá', () => {
    // −100 + 230·v − 132·v² = 0 pro v = 1/1,1 a v = 1/1,2 (po 365 dnech): kořeny 10 % a 20 %.
    const r = xirr([
      { date: '2021-01-01', amount: -100 },
      { date: '2022-01-01', amount: 230 },
      { date: '2023-01-01', amount: -132 },
    ]);
    expect(r.status).toBe('ambiguous');
    if (r.status !== 'ambiguous') return;
    expect(r.roots).toHaveLength(2);
    expect(r.roots[0]).toBeCloseTo(0.1, 6);
    expect(r.roots[1]).toBeCloseTo(0.2, 6);
  });

  const yearly = (amounts: number[]) =>
    amounts.map((amount, i) => ({ date: `${2021 + i}-01-01`, amount }));
  it('kořeny mezi body sítě nepřehlédne jako jednoznačný výnos', () => {
    // Kořeny 10 %, 10,1 % a 20 % (ověřeno numpy.roots nad Σ cₖ·vᵏ); síť rozliší jen 20 %.
    const r = xirr(yearly([-1000000, 3401000, -3852300, 1453320]));
    expect(r.status === 'uniqueness_unproven' || r.status === 'ambiguous').toBe(true);
    expect(r.annualRate).toBeNull();
    // Jedna změna znaménka kumulativních součtů dopředu nestačí: kořeny −86,87 %, −29,64 %, +116,51 %.
    expect(xirr(yearly([-1, 3, -1.9, 0.2]))).toMatchObject({
      status: 'ambiguous',
      annualRate: null,
    });
  });

  it('jednoznačnost s výběrem a dalším vkladem dokáže kumulativními součty', () => {
    // Descartes dá 3 změny; kumulativní součty mají jednu změnu jen v jednom směru času.
    // Reference: numpy.roots nad Σ cₖ·vᵏ, r = 1/v − 1.
    const gain = xirr(yearly([-100, 20, -10, 95]));
    expect(gain).toMatchObject({ status: 'ok', uniqueness: 'cumulative_sign_changes' });
    expect(gain.annualRate).toBeCloseTo(0.0181737764, 8);
    const loss = xirr(yearly([-100, 20, -10, 80]));
    expect(loss).toMatchObject({ status: 'ok', uniqueness: 'cumulative_sign_changes' });
    expect(loss.annualRate).toBeCloseTo(-0.0385575537, 8);
  });

  it('je deterministický', () => {
    const flows = [
      { date: '2024-01-01', amount: -1000 },
      { date: '2024-07-15', amount: -500 },
      { date: '2025-03-31', amount: 1700 },
    ];
    expect(xirr(flows)).toEqual(xirr([...flows].reverse()));
  });
});

describe('TWR a renta', () => {
  const base = {
    start: { date: '2025-01-01', value: 1000 },
    end: { date: '2025-07-01', value: 1800 },
    principal: [{ date: '2025-04-01', amount: -500 }],
    income: [],
  };
  it('řetězí dílčí období jen s oceněním ke dni toku', () => {
    // (1600 − 500) / 1000 = 1,1; 1800 / 1600 = 1,125; 1,1 · 1,125 − 1 = 0,2375.
    expect(twr({ ...base, valueAt: (d) => (d === '2025-04-01' ? 1600 : null) })).toMatchObject({
      status: 'ok',
      cumulative: 0.2375,
      annualized: null,
      subperiods: 2,
    });
    expect(twr({ ...base, valueAt: () => null })).toEqual({
      status: 'unavailable',
      reason: 'missing_valuations',
      missingDates: ['2025-04-01'],
    });
    // Výplata mimo hodnotu patří do dílčího období: (1000 + 50) / 1000.
    expect(
      twr({
        start: { date: '2025-01-01', value: 1000 },
        end: { date: '2025-07-01', value: 1000 },
        principal: [],
        income: [{ date: '2025-03-01', amount: 50 }],
        valueAt: () => null,
      }),
    ).toMatchObject({ status: 'ok', cumulative: 0.05 });
  });

  it('renta je oddělený scénář zaokrouhlený dolů', () => {
    // 1 000 000,00 Kč × 4 % × (1 − 15 %) = 34 000,00 Kč ročně, 2 833,33 Kč měsíčně.
    expect(annuityScenario(100000000, 'CZK', '4', '15')).toMatchObject({
      kind: 'scenario',
      isReturn: false,
      yearlyMinor: 3400000,
      monthlyMinor: 283333,
    });
    expect(() => annuityScenario(100, 'CZK', '101')).toThrow();
  });
});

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
async function apply(operations: unknown[]) {
  const id = await proposeInvestment(scope(), 'owner', {
    reason: 'Syntetická evidence výnosu',
    operations,
  });
  await decideApproved(scope(), id, 'owner', 'apply');
}
const product = (id: string, currency = 'CZK', accountId: string | null = 'broker') => ({
  kind: 'set_product',
  productId: id,
  name: `Fond ${id}`,
  platform: 'Testovací platforma',
  assetType: 'fund',
  personId: 'p1',
  currency,
  accountId,
});
const snap = (productId: string, asOf: string, valueMinor: number, currency = 'CZK') => ({
  kind: 'record_snapshot',
  productId,
  asOf,
  currency,
  state: 'valid',
  valueMinor,
  sourceRef: `Syntetický výpis ${productId} ${asOf}`,
  sourceDate: asOf,
  origin: 'mcp',
  verification: 'verified',
  verifiedOn: asOf,
});
const flow = (
  id: string,
  date: string,
  amountMinor: number,
  allocations: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
) => ({
  kind: 'record_flow',
  flowId: id,
  occurredAt: date,
  currency: 'CZK',
  amountMinor,
  sourceRef: `Syntetický výpis, řádek ${id}`,
  sourceDate: date,
  verification: 'verified',
  verifiedOn: date,
  evidenceState: 'complete',
  allocations,
  ...extra,
});
const cost = (id: string, extra: Record<string, unknown>) => ({
  kind: 'record_cost',
  costId: id,
  productId: 'A',
  feeType: 'management',
  granularity: 'item',
  certainty: 'actual',
  amountMinor: 300,
  currency: 'CZK',
  periodFrom: '2025-06-30',
  periodTo: '2025-06-30',
  foundOn: '2026-01-05',
  sourceKind: 'statement',
  sourceRef: 'Syntetický výpis nákladů',
  sourceLocator: `řádek ${id}`,
  sourceDate: '2026-01-02',
  verification: 'verified',
  verifiedOn: '2026-01-05',
  ...extra,
});
const YEAR = { from: '2025-01-01', to: '2025-12-31' };
const returnsOf = (input: Record<string, unknown> = {}, s = scope()) =>
  investmentReturns(s, { ...YEAR, ...input });

describe('výnos za období – D1', () => {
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
      'fx_rates',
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
    ]);
  });

  it('bez vkladu: přírůstek, XIRR i TWR z počátečního ocenění před začátkem období', async () => {
    await apply([product('A'), snap('A', '2024-12-31', 100000), snap('A', '2025-12-31', 110000)]);
    const r = await returnsOf();
    expect(r.products[0]).toMatchObject({
      status: 'known',
      period: {
        valuationFrom: '2024-12-31',
        valuationTo: '2025-12-31',
        matchesRequestedFrom: false,
        matchesRequestedTo: true,
      },
      values: { startMinor: 100000, endMinor: 110000, valueChangeMinor: 10000 },
      afterFees: {
        gainMinor: 10000,
        xirr: { status: 'ok', annualRate: 0.1 },
        twr: { status: 'ok', cumulative: 0.1, annualized: 0.1 },
      },
    });
    expect(r.portfolio.byCurrency[0]).toMatchObject({
      currency: 'CZK',
      status: 'known',
      afterFees: { gainMinor: 10000 },
    });
    expect(r.portfolio.combinedCzk).toBeNull();
    expect(r.historyCoverageVerified).toBe(false);
  });

  it('vklad bez zhodnocení a vklad uprostřed období; TWR jen s oceněním ke dni vkladu', async () => {
    await apply([
      product('A'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 150000),
      flow('D', '2025-07-02', 50000, [
        { productId: 'A', kind: 'principal_deposit', amountMinor: 50000 },
      ]),
    ]);
    let a = (await returnsOf()).products[0]!;
    expect(a.afterFees.gainMinor).toBe(0);
    expect(a.afterFees.xirr).toMatchObject({ status: 'ok', annualRate: 0 });
    expect(a.afterFees.twr).toMatchObject({
      status: 'unavailable',
      reason: 'missing_valuations',
      missingDates: ['2025-07-02'],
    });
    expect(a.flows.ownContributionsMinor).toBe(50000);

    // Druhý produkt se zhodnocením: −100000, −50000 (+183 dní), +176000.
    await apply([
      product('B'),
      snap('B', '2024-12-31', 100000),
      snap('B', '2025-07-02', 160000),
      snap('B', '2025-12-31', 176000),
      flow('DB', '2025-07-02', 50000, [
        { productId: 'B', kind: 'principal_deposit', amountMinor: 50000 },
      ]),
    ]);
    const b = (await returnsOf({ productIds: ['B'] })).products[0]!;
    expect(b.afterFees.gainMinor).toBe(26000);
    expect(b.afterFees.xirr.annualRate).toBeCloseTo(REF.midDeposit, 8);
    // (160000 − 50000) / 100000 = 1,1; 176000 / 160000 = 1,1.
    expect(b.afterFees.twr).toMatchObject({ status: 'ok', cumulative: 0.21 });
    expect(b.sources.twrValuationIds).toHaveLength(3);
    a = (await returnsOf({ productIds: ['A'] })).products[0]!;
    expect(a.sources.recordedFlowCount).toBe(1);
  });

  it('výběr, příspěvek třetí strany a vyplacená vs reinvestovaná dividenda', async () => {
    await apply([
      product('W'),
      snap('W', '2024-12-31', 100000),
      snap('W', '2025-12-31', 90000),
      flow('WD', '2025-07-02', 20000, [
        { productId: 'W', kind: 'principal_withdrawal', amountMinor: 20000 },
      ]),
      product('T'),
      snap('T', '2024-12-31', 100000),
      snap('T', '2025-12-31', 115000),
      flow('TP', '2025-05-01', 10000, [
        { productId: 'T', kind: 'third_party', amountMinor: 10000 },
      ]),
      product('P'),
      snap('P', '2024-12-31', 100000),
      snap('P', '2025-12-31', 100000),
      flow('PD', '2025-06-01', 3000, [{ productId: 'P', kind: 'dividend', amountMinor: 3000 }]),
      product('R'),
      snap('R', '2024-12-31', 100000),
      snap('R', '2025-12-31', 103000),
      flow('RD', '2025-06-01', 3000, [{ productId: 'R', kind: 'reinvestment', amountMinor: 3000 }]),
    ]);
    const byId = Object.fromEntries((await returnsOf()).products.map((p) => [p.productId, p]));
    expect(byId.W!.afterFees.gainMinor).toBe(10000);
    expect(byId.W!.afterFees.xirr.annualRate).toBeCloseTo(REF.withdrawal, 8);
    expect(byId.T).toMatchObject({
      afterFees: { gainMinor: 5000 },
      flows: { thirdPartyContributionsMinor: 10000, ownContributionsMinor: 0 },
    });
    // Vyplacená dividenda je výnos mimo hodnotu, reinvestovaná je už v hodnotě.
    expect(byId.P).toMatchObject({ afterFees: { gainMinor: 3000 }, flows: { payoutsMinor: 3000 } });
    expect(byId.P!.afterFees.twr).toMatchObject({ status: 'ok', cumulative: 0.03 });
    expect(byId.R).toMatchObject({ afterFees: { gainMinor: 3000 }, flows: { payoutsMinor: 0 } });
  });

  it('interní přesun: na produktu tok, v agregátu výběru vyloučen; filtr mění hranici', async () => {
    await apply([
      product('A'),
      product('B'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 75000),
      snap('B', '2024-12-31', 50000),
      snap('B', '2025-12-31', 82000),
      flow('I', '2025-07-02', 30000, [
        { productId: 'A', counterProductId: 'B', kind: 'internal_transfer', amountMinor: 30000 },
      ]),
    ]);
    const both = await returnsOf({ productIds: ['A', 'B'] });
    const byId = Object.fromEntries(both.products.map((p) => [p.productId, p]));
    expect(byId.A).toMatchObject({
      afterFees: { gainMinor: 5000 },
      flows: { internalOutMinor: 30000 },
    });
    expect(byId.B).toMatchObject({
      afterFees: { gainMinor: 2000 },
      flows: { internalInMinor: 30000 },
    });
    expect(both.portfolio.byCurrency[0]).toMatchObject({
      status: 'known',
      valuationsSimultaneous: true,
      values: { startMinor: 150000, endMinor: 157000 },
      flows: { internalInMinor: 0, internalOutMinor: 0 },
      afterFees: { gainMinor: 7000 },
    });
    // Agregát bez interních toků nepotřebuje ocenění ke dni přesunu: 157000 / 150000 − 1.
    const portfolioTwr = both.portfolio.byCurrency[0]!.afterFees.twr;
    expect(portfolioTwr.status).toBe('ok');
    if (portfolioTwr.status === 'ok') expect(portfolioTwr.cumulative).toBeCloseTo(7 / 150, 9);
    const onlyA = await returnsOf({ productIds: ['A'] });
    expect(onlyA.portfolio.byCurrency[0]).toMatchObject({
      afterFees: { gainMinor: 5000 },
      flows: { internalOutMinor: 30000 },
    });
  });

  it('náklad uvnitř a mimo portfolio: po poplatcích z toků, před poplatky přičtené doložené', async () => {
    await apply([
      product('A'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 105000),
      flow('FEE', '2025-03-01', 500, [{ productId: 'A', kind: 'fee', amountMinor: 500 }]),
      cost('in', { chargeMethod: 'deducted_in_portfolio' }),
    ]);
    const a = (await returnsOf()).products[0]!;
    // Po: 105000 − 100000 − 500 (poplatek zaplacený mimo produkt); náklad stržený v portfoliu je v hodnotě.
    expect(a.afterFees.gainMinor).toBe(4500);
    expect(a.afterFees.xirr.annualRate).toBeCloseTo(REF.feeOutside, 8);
    // Před: poplatek mimo se nesníží (+500) a stržený v portfoliu se přičte (+300).
    expect(a.beforeFees).toMatchObject({ reconstruction: 'partial', gainMinor: 5300 });
    expect(a.beforeFees.reasons).toContain('cost_coverage_incomplete');
    expect(a.flows.costsOutsideMinor).toBe(500);

    // Náklad mimo portfolio bez toku se odečte; vedle nenavázaného poplatku v toku hrozí dvojí odečet.
    await apply([cost('out', { chargeMethod: 'paid_outside', feeType: 'transaction' })]);
    const doubled = (await returnsOf()).products[0]!;
    expect(doubled.status).toBe('incomplete');
    expect(doubled.reasons).toContain('cost_possibly_double_counted');
    await apply([
      product('B'),
      snap('B', '2024-12-31', 100000),
      snap('B', '2025-12-31', 105000),
      cost('outB', { productId: 'B', chargeMethod: 'paid_outside', amountMinor: 200 }),
    ]);
    const b = (await returnsOf({ productIds: ['B'] })).products[0]!;
    expect(b).toMatchObject({
      status: 'known',
      afterFees: { gainMinor: 4800 },
      beforeFees: { gainMinor: 5000 },
      flows: { costsOutsideMinor: 200 },
    });
  });

  it('způsob úhrady poplatku v toku určuje navázaný náklad, rozpor s bankou je neúplný', async () => {
    const linked = (id: string, flowId: string, chargeMethod: string, extra = {}) =>
      cost(id, {
        flowId,
        chargeMethod,
        amountMinor: 500,
        periodFrom: '2025-03-01',
        periodTo: '2025-03-01',
        ...extra,
      });
    await apply([
      product('A'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 105000),
      flow('FEE', '2025-03-01', 500, [{ productId: 'A', kind: 'fee', amountMinor: 500 }]),
      linked('lf', 'FEE', 'deducted_in_portfolio'),
    ]);
    // Historický tok bez banky, náklad výslovně stržený v portfoliu: poplatek je už v hodnotě.
    expect((await returnsOf()).products[0]).toMatchObject({
      status: 'known',
      afterFees: { gainMinor: 5000 },
      beforeFees: { gainMinor: 5500 },
      flows: { costsOutsideMinor: 0, feesAddedBackBeforeFeesMinor: 500 },
    });

    // Bankovní pohyb z účtu produktu, ale navázaný náklad tvrdí úhradu mimo: nehádá se.
    await env.DB.prepare(
      "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,counterparty_account) VALUES('fee-in','t1','broker','fee-in','2025-03-02',-500,'CZK','000000-4444444444/9904')",
    ).run();
    await apply([
      product('B'),
      snap('B', '2024-12-31', 100000),
      snap('B', '2025-12-31', 105000),
      flow('FB', '2025-03-02', 500, [{ productId: 'B', kind: 'fee', amountMinor: 500 }], {
        transactionId: 'fee-in',
      }),
      linked('lb', 'FB', 'paid_outside', {
        productId: 'B',
        periodFrom: '2025-03-02',
        periodTo: '2025-03-02',
      }),
    ]);
    expect((await returnsOf({ productIds: ['B'] })).products[0]).toMatchObject({
      status: 'incomplete',
      reasons: ['linked_cost_contradicts_bank'],
      afterFees: { gainMinor: null },
    });
  });

  it('náklad mimo portfolio jen v procentech znemožní výsledek po nákladech', async () => {
    const percentOnly: Record<string, unknown> = cost('pct', {
      chargeMethod: 'paid_outside',
      percent: '0.5',
      periodFrom: '2025-01-01',
      periodTo: '2025-12-31',
      granularity: 'summary',
    });
    delete percentOnly.amountMinor;
    await apply([
      product('A'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 110000),
      percentOnly,
    ]);
    const a = (await returnsOf()).products[0]!;
    expect(a).toMatchObject({
      status: 'incomplete',
      reasons: ['cost_outside_amount_unknown'],
      values: { valueChangeMinor: 10000 },
      afterFees: { gainMinor: null },
      beforeFees: { reconstruction: 'unavailable' },
    });
    expect(a.afterFees.xirr.status).not.toBe('ok');
    expect(a.afterFees.twr.status).not.toBe('ok');
    expect((await returnsOf()).portfolio.byCurrency[0]!.status).toBe('incomplete');
  });

  it('nedoložený TER je částečná rekonstrukce a odhad se do výsledku nepřimíchá', async () => {
    await apply([
      product('A'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 104000),
      {
        kind: 'set_fee_rate',
        rateId: 'ter',
        productId: 'A',
        feeType: 'ongoing',
        valueState: 'known',
        percent: '0.25',
        calculationBase: 'average_assets',
        frequency: 'continuous',
        chargeMethod: 'included_in_price',
        validFrom: '2024-01-01',
        foundOn: '2024-01-10',
        sourceKind: 'kid',
        sourceRef: 'Syntetické KID',
        sourceLocator: 'strana 3',
        sourceDate: '2024-01-01',
        isin: 'XS0000000001',
        verification: 'unverified',
      },
      cost('est', {
        certainty: 'estimate',
        feeType: 'ongoing',
        chargeMethod: 'included_in_price',
        amountMinor: 250,
        periodFrom: '2025-01-01',
        periodTo: '2025-12-31',
      }),
    ]);
    const a = (await returnsOf()).products[0]!;
    expect(a.beforeFees).toMatchObject({
      reconstruction: 'partial',
      gainMinor: 4000,
      feeTypesWithoutDocumentedCost: ['ongoing'],
    });
    expect(a.estimatedCostsNotIncluded).toMatchObject([{ currency: 'CZK', totalExTaxMinor: 250 }]);
  });

  it('dvě měny: agregát v Kč jen kurzem ČNB ke dni, bez kurzu nedostupný', async () => {
    await apply([
      product('A'),
      product('E', 'EUR'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 110000),
      snap('E', '2024-12-31', 10000, 'EUR'),
      snap('E', '2025-12-31', 10000, 'EUR'),
    ]);
    let r = await returnsOf();
    expect(r.portfolio.byCurrency.map((g) => [g.currency, g.afterFees.gainMinor])).toEqual([
      ['CZK', 10000],
      ['EUR', 0],
    ]);
    expect(r.portfolio.combinedCzk).toMatchObject({
      status: 'incomplete',
      reasons: ['missing_fx_rate'],
      afterFees: { gainMinor: null },
    });
    await env.DB.prepare(
      "INSERT INTO fx_rates(currency,rate_date,czk_per_unit) VALUES('EUR','2024-12-31',25),('EUR','2025-12-31',24)",
    ).run();
    r = await returnsOf();
    // Začátek 1000 Kč + 100 EUR × 25 = 3500 Kč; konec 1100 Kč + 100 EUR × 24 = 3500 Kč.
    expect(r.portfolio.combinedCzk).toMatchObject({
      status: 'known',
      convertedFrom: ['CZK', 'EUR'],
      values: { startMinor: 350000, endMinor: 350000 },
      afterFees: { gainMinor: 0 },
    });
    expect(r.portfolio.combinedCzk!.ratesUsed).toHaveLength(2);
    expect(r.products.find((p) => p.productId === 'E')!.currency).toBe('EUR');
  });

  it('nesoučasná ocenění, chybějící ocenění a neověřený tok', async () => {
    await apply([
      product('A'),
      product('B'),
      product('C'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 110000),
      snap('B', '2024-12-31', 100000),
      snap('B', '2025-12-30', 105000),
      snap('C', '2025-12-31', 50000),
    ]);
    let r = await returnsOf({ productIds: ['A', 'B'] });
    expect(r.portfolio.byCurrency[0]).toMatchObject({
      status: 'known',
      valuationsSimultaneous: false,
      valuationToRange: ['2025-12-30', '2025-12-31'],
      afterFees: {
        gainMinor: 15000,
        twr: { status: 'unavailable', reason: 'valuations_not_simultaneous' },
      },
    });
    expect(r.portfolio.byCurrency[0]!.afterFees.xirr.status).toBe('ok');
    r = await returnsOf();
    expect(r.products.find((p) => p.productId === 'C')).toMatchObject({
      status: 'incomplete',
      reasons: ['missing_start_valuation', 'missing_end_valuation'],
      afterFees: { gainMinor: null, xirr: { status: 'incomplete_data' } },
    });
    expect(r.portfolio.byCurrency[0]).toMatchObject({
      status: 'incomplete',
      incompleteProductIds: ['C'],
    });
    await apply([
      flow(
        'U',
        '2025-05-05',
        1000,
        [{ productId: 'A', kind: 'principal_deposit', amountMinor: 1000 }],
        { verification: 'unverified', verifiedOn: null },
      ),
    ]);
    const a = (await returnsOf({ productIds: ['A'] })).products[0]!;
    expect(a).toMatchObject({
      status: 'incomplete',
      reasons: ['unverified_or_incomplete_flows'],
      values: { valueChangeMinor: 10000, valueChangeIsReturn: false },
      afterFees: { gainMinor: null },
      beforeFees: { reconstruction: 'unavailable' },
      sources: { unverifiedOrIncompleteFlowCount: 1 },
    });
  });

  it('izolace rodin, oprávnění, MCP nástroj s maskováním a stránka', async () => {
    await apply([product('A'), snap('A', '2024-12-31', 100000), snap('A', '2025-12-31', 110000)]);
    await expect(returnsOf({ productIds: ['X'] })).rejects.toThrow();
    expect((await returnsOf({}, scope('owner', 't2'))).productIds).toEqual(['X']);
    await expect(returnsOf({}, scope('guest', 't1', ['transactions']))).rejects.toThrow();
    const guest = await returnsOf({}, scope('guest'));
    expect(guest.products[0]).toMatchObject({ afterFees: { gainMinor: 10000 } });
    const json = JSON.stringify(guest);
    for (const secret of ['broker', 'transactionId', 'account', '2222222222'])
      expect(json).not.toContain(secret);
    expect(
      (
        await returnsOf({
          annuityPercent: '4',
          annuityWithholdingPercent: '15',
        })
      ).annuityScenario,
    ).toMatchObject([
      { currency: 'CZK', valueMinor: 110000, yearlyMinor: 3740, monthlyMinor: 311 },
    ]);
    await expect(returnsOf({ from: '2010-01-01', to: '2025-12-31' })).rejects.toThrow('3700');

    const tool = FAMILY_TOOLS.find((t) => t.name === 'investment_returns')!;
    expect(tool).toMatchObject({ module: 'investments', access: 'read' });
    expect(
      (await tool.inputSchema['~standard'].validate({ from: '2025-01-01' })).issues,
    ).toBeTruthy();
    await apply([
      {
        ...product('A'),
        name: 'Fond 000000-2222222222/9902',
      },
    ]);
    const validated = await tool.inputSchema['~standard'].validate(YEAR);
    if (validated.issues) throw new Error('invalid input');
    const result = await tool.run(validated.value as never, {
      tenant: scope(),
      userId: 'owner',
      connectionId: 'c',
    });
    const masked = JSON.stringify(maskAccounts(result));
    expect(masked).not.toContain('2222222222');
    expect(masked).toContain('"gainMinor":10000');

    const token = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
    )
      .bind(await sha256Hex(token))
      .run();
    const html = (
      await (
        await app.request(
          'https://app.test/t/t1/investice?od=2025-01-01&do=2025-12-31&renta=4&srazka=15',
          { headers: { cookie: `__Host-session=${token}` } },
          env,
        )
      ).text()
    ).replace(/\u00a0/g, ' ');
    expect(html).toContain('Výnos za období');
    expect(html).toContain('10,00 % p.a.');
    expect(html).toContain('Scénář renty (není výnos ani předpověď)');
    expect(html).toContain('ročně 37,40 CZK');
  });
});
